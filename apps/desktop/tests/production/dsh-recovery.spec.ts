import { mkdir, readFile, readdir, realpath, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { zstdCompressSync } from "node:zlib";
import { expect, test, type FrameLocator } from "@playwright/test";

import { DSH_CORE_BUNDLES } from "../../electron/dsh-recovery";
import { ensureHarnessProfile } from "../../electron/dsh-web-service";
import { desktopShortcut, launchDesktop, launchDesktopByExecutable, makeUserDataDir } from "../helpers/electron-app";

async function dismissStartupNotices(frame: FrameLocator) {
  const preview = frame.getByRole("dialog", { name: "Preview Notice" });
  await preview.waitFor({ state: "visible", timeout: 5_000 }).catch(() => undefined);
  if (await preview.isVisible()) {
    await preview.getByRole("button", { name: "Continue" }).click();
    await expect(preview).toBeHidden();
  }
  const signIn = frame.getByRole("dialog", { name: "Get started" });
  if (await signIn.isVisible()) await signIn.getByRole("button", { name: "Close", exact: true }).click();
}

async function openFixtureSession(frame: FrameLocator, sessionId: string) {
  await expect(frame.getByRole("button", { name: "New session", exact: true }).first()).toBeVisible({ timeout: 45_000 });
  await dismissStartupNotices(frame);
  const row = frame.locator(`[data-row-key="session:${sessionId}"]`);
  for (const name of ["Recovery workspace", "Ungrouped"]) {
    if (await row.isVisible()) break;
    const group = frame.getByRole("treeitem", { name, exact: true });
    if (await group.isVisible() && await group.getAttribute("aria-expanded") === "false") await group.click();
  }
  await expect(row).toBeVisible({ timeout: 15_000 });
  // The selected row can initially show "Untitled" until DSH replays the log.
  await row.press("Enter");
  await expect(row).toHaveAttribute("aria-selected", "true");
}

test("managed DSH recovers with an existing session and an isolated bundle", async () => {
  const cachedRuntime = process.env.PI_APP_DSH_RECOVERY_RUNTIME;
  test.skip(!cachedRuntime, "Set PI_APP_DSH_RECOVERY_RUNTIME to a cached managed runtime directory.");
  test.setTimeout(180_000);

  const root = await realpath(await makeUserDataDir("taosi-dsh-recovery-"));
  const runtime = join(root, "harness");
  await mkdir(runtime);
  for (const entry of await readdir(cachedRuntime!)) {
    if (entry.startsWith("node-v") || entry.startsWith("dsh-")) {
      await symlink(join(cachedRuntime!, entry), join(runtime, entry), "junction");
    }
  }
  const dshHome = join(root, "dsh");
  const profile = await ensureHarnessProfile(dshHome);
  const title = "Recovery fixture session";
  const text = "This conversation existed before the startup fault.";
  const workspace = join(root, "fixture-workspace");
  const sessionId = "session-11111111-2222-4333-8444-555555555555";
  const projectKey = `--${workspace.replace(/^\/+/, "").replace(/[/\\:]+/g, "-")}--`;
  const session = join(dshHome, "sessions", projectKey, sessionId);
  const sessionLog = join(session, "session.v4.jsonl.zstd");
  await Promise.all([mkdir(workspace), mkdir(session, { recursive: true }), mkdir(join(dshHome, "storages"))]);
  const now = Date.now();
  const rows = [
    { type: "session", version: 4, id: sessionId, createdAt: now, cwd: workspace, isSeeded: false, delegationDepth: 0 },
    { type: "turn/start", seq: 0, time: now, data: { turn: 1 } },
    {
      type: "user/message", seq: 1, time: now, surfaceOp: "append",
      data: { id: "recovery-message", role: "user", source: { kind: "user" }, content: [{ type: "text", text }] },
    },
    { type: "turn/end", seq: 2, time: now, data: { turn: 1, reason: { kind: "completed" } } },
    { type: "session/title", seq: 3, time: now, data: { title, messageSeqs: [], source: { kind: "user" } } },
  ];
  const originalLog = Buffer.concat(rows.map((row) => zstdCompressSync(JSON.stringify(row) + "\n")));
  const date = new Date(now).toISOString();
  const workspaceId = "11111111-2222-4333-8444-555555555555";
  await Promise.all([
    writeFile(sessionLog, originalLog),
    writeFile(join(dshHome, "storages", "workspace.json"), JSON.stringify({
      unit: { name: "workspace", version: 2 },
      global: { initialized: true, workspaceIds: [workspaceId], defaultWorkspaceId: workspaceId, archivedSessionIds: [], pinnedSessionIds: [] },
      tables: { workspaces: { [workspaceId]: {
        path: workspace, title: "Recovery workspace", sessionIds: [sessionId], createdAt: date, updatedAt: date,
      } } },
    })),
  ]);
  const bundle = "taosi-recovery-fixture";
  const manifestPath = join(profile, "package.json");
  const moduleDir = join(profile, "node_modules", bundle);
  const bundleManifest = {
    name: bundle, version: "1.0.0", main: "index.cjs",
    dsh: { bundle: { patch: "cordis.patch.yml" } },
  };
  await mkdir(moduleDir, { recursive: true });
  await Promise.all([
    writeFile(join(moduleDir, "package.json"), JSON.stringify(bundleManifest)),
    writeFile(join(moduleDir, "index.cjs"), "exports.apply = () => { throw new Error('Recovery fixture failed'); };\n"),
    writeFile(join(moduleDir, "cordis.patch.yml"), `- id: web-runtime
  disabled: !!js "(() => { throw new Error('Recovery fixture failed'); })()"
- insert:
    - id: recovery-fixture
      name: ${bundle}
`),
  ]);

  const options = {
    scrubProviderEnv: true, testMode: "background" as const,
    envOverrides: { PI_APP_DSH_WEB_URL: "", DSH_TELEMETRY_DISABLED: "1" },
  };
  const launch = () => process.env.PI_APP_DSH_SMOKE_EXECUTABLE
    ? launchDesktopByExecutable(process.env.PI_APP_DSH_SMOKE_EXECUTABLE, root, options)
    : launchDesktop(root, options);
  const first = await launch();
  try {
    const window = await first.firstWindow();
    await window.getByTestId("open-deepseek-harness").click();
    const frame = window.frameLocator('[data-testid="dsh-web-frame"]');
    await openFixtureSession(frame, sessionId);
    await expect(frame.getByText(text, { exact: true })).toBeVisible();

    await window.getByTestId("dsh-web-port").click();
    await window.keyboard.press(desktopShortcut(","));
    await window.getByRole("navigation", { name: "Settings sections" }).getByRole("button", { name: "DeepSeek Harness" }).click();
    const checkbox = window.getByRole("checkbox", { name: "Automatic safe mode" });
    await expect(checkbox).toBeEnabled();
    await expect(checkbox).not.toBeChecked();
    await checkbox.click();
    await expect(checkbox).toBeChecked();
    await window.getByRole("combobox", { name: "Service startup timeout" }).selectOption("180");
    await expect.poll(async () => JSON.parse(await readFile(join(runtime, "recovery.json"), "utf8"))).toEqual({
      automaticSafeMode: true, startupTimeoutSeconds: 180,
    });
  } finally { await first.close(); }

  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  manifest.dependencies[bundle] = "1.0.0";
  manifest.dsh.profile.bundles.push(bundle);
  await writeFile(manifestPath, JSON.stringify(manifest));

  const reopened = await launch();
  try {
    const window = await reopened.firstWindow();
    await window.getByTestId("open-deepseek-harness").click();
    const returnToStandard = window.getByRole("button", { name: "Return to standard mode" });
    await expect(returnToStandard).toBeEnabled({ timeout: 80_000 });
    const frame = window.frameLocator('[data-testid="dsh-web-frame"]');
    await openFixtureSession(frame, sessionId);
    await expect(frame.getByText(text, { exact: true })).toBeVisible();

    await window.getByText("Manage bundles", { exact: true }).click();
    const bundleToggle = window.getByRole("checkbox", { name: new RegExp(bundle) });
    await expect(bundleToggle).toBeChecked();
    await expect(window.getByText("Reported in startup diagnostics", { exact: true })).toBeVisible();
    await bundleToggle.click();
    await expect(bundleToggle).not.toBeChecked();
    await returnToStandard.click();

    await expect(window.getByRole("button", { name: "Open safe mode" })).toBeEnabled({ timeout: 45_000 });
    await openFixtureSession(frame, sessionId);
    await expect(frame.getByText(text, { exact: true })).toBeVisible();
    const recovered = JSON.parse(await readFile(manifestPath, "utf8"));
    expect(recovered.dsh.profile.bundles).toEqual(DSH_CORE_BUNDLES);
    expect(recovered.dependencies[bundle]).toBe("1.0.0");
    // DSH may append its own session events while opening a stored conversation.
    const recoveredLog = await readFile(sessionLog);
    expect(recoveredLog.subarray(0, originalLog.length).equals(originalLog)).toBe(true);
  } finally { await reopened.close(); }
});
