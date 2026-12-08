import { basename } from "node:path";
import { expect, test } from "@playwright/test";
import {
  assertExists,
  getDesktopState,
  launchDesktop,
  makeUserDataDir,
  makeWorkspace,
  waitForWorkspaceByPath,
} from "../helpers/electron-app";

test("supports workspace rename and remove from the sidebar menu", async () => {
  test.setTimeout(60_000);
  const userDataDir = await makeUserDataDir();
  const workspaceA = await makeWorkspace("workspace-menu-a");
  const workspaceB = await makeWorkspace("workspace-menu-b");
  const harness = await launchDesktop(userDataDir, {
    initialWorkspaces: [workspaceA, workspaceB],
    testMode: "background",
  });

  try {
    const window = await harness.firstWindow();
    await waitForWorkspaceByPath(window, workspaceA);
    await waitForWorkspaceByPath(window, workspaceB);

    const state = await getDesktopState(window);
    const workspace = state.workspaces.find((entry) => entry.path === workspaceA);
    assertExists(workspace, "Expected first workspace");

    await window.getByRole("button", { name: `Workspace actions for ${basename(workspaceA)}` }).click();
    const workspaceMenu = window.locator(".workspace-menu").last();
    await expect(workspaceMenu.getByRole("button", { name: /Open folder|Reveal in Finder/i })).toBeVisible();
    await expect(workspaceMenu.getByRole("button", { name: /Edit/i })).toBeVisible();
    await expect(workspaceMenu.getByRole("button", { name: /Delete|Remove/i })).toBeVisible();

    await workspaceMenu.getByRole("button", { name: /Edit/i }).click();
    const renameInput = window.getByLabel(`Rename ${basename(workspaceA)}`);
    await renameInput.fill("Renamed workspace");
    await window.getByRole("button", { name: "Save" }).click();

    await expect.poll(async () => {
      const latest = await getDesktopState(window);
      return latest.workspaces.find((entry) => entry.id === workspace.id)?.name;
    }).toBe("Renamed workspace");

    window.once("dialog", (dialog) => {
      void dialog.accept();
    });
    await window.getByRole("button", { name: "Workspace actions for Renamed workspace" }).click();
    await window.getByRole("button", { name: /Delete|Remove/i }).click();

    await expect.poll(async () => {
      const latest = await getDesktopState(window);
      return latest.workspaces.some((entry) => entry.id === workspace.id);
    }).toBe(false);
  } finally {
    await harness.close();
  }
});


test("project menu creates Pi sessions and limits the project split to two active sessions", async () => {
  const workspacePath = await makeWorkspace("project-sessions-menu");
  const harness = await launchDesktop(await makeUserDataDir(), {
    initialWorkspaces: [workspacePath], testMode: "background",
  });
  try {
    const window = await harness.firstWindow();
    const workspace = await waitForWorkspaceByPath(window, workspacePath);
    await expect(window.getByRole("button", { name: "Projects / Sessions", exact: true })).toBeVisible();
    await expect(window.getByRole("button", { name: "New project", exact: true })).toBeVisible();

    const menuButton = window.getByRole("button", { name: `Workspace actions for ${basename(workspacePath)}` });
    const create = async (count: number) => {
      await menuButton.click();
      await window.locator(".workspace-menu").getByRole("button", { name: "New session", exact: true }).click();
      await expect.poll(async () => (await getDesktopState(window)).workspaces.find((entry) => entry.id === workspace.id)
        ?.sessions.map((entry) => entry.backendId)).toEqual(Array(count).fill("pi"));
      return (await getDesktopState(window)).selectedSessionId;
    };
    const firstSessionId = await create(1);
    await expect(window.getByTestId("composer")).toBeVisible();
    await expect(window.locator(".dual-pane")).toHaveCount(0);
    await create(2);
    await expect(window.locator(".dual-pane__col")).toHaveCount(2);
    await window.locator(".dual-pane__col").nth(1).getByTestId("composer").fill("Draft for the first session");
    const thirdSessionId = await create(3);
    expect(thirdSessionId).not.toBe(firstSessionId);
    await expect(window.locator(".dual-pane")).toHaveCount(0);
    await expect(window.getByTestId("composer")).toHaveValue("");
    await window.locator(`[data-session-id="${firstSessionId}"] .session-row__select`).click();
    await expect.poll(async () => (await getDesktopState(window)).selectedSessionId).toBe(firstSessionId);
    await expect(window.locator(".dual-pane")).toHaveCount(0);
    await expect(window.getByTestId("composer")).toHaveValue("Draft for the first session");
  } finally { await harness.close(); }
});
