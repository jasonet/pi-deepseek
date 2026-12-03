import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { stringify } from "yaml";

import { DSH_STARTUP_TIMEOUTS, type DshRecoverySettings, type DshRecoveryStatus } from "../src/ipc";
import { withDshFileLock, writePrivateFile } from "./dsh-file-lock";

export const DSH_HARNESS_PROFILE = "taosi-harness";
export const DSH_SAFE_PROFILE = "taosi-safe-mode";
export const DSH_CORE_BUNDLES = ["@deepseek-ai/dsh-base", "@deepseek-ai/dsh-web-app"] as const;

const DEFAULT_SETTINGS: DshRecoverySettings = { automaticSafeMode: false, startupTimeoutSeconds: 90 };
const PACKAGE_NAME = /^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;

type RecoveryBundle = DshRecoveryStatus["bundles"][number];
interface ProfileManifest {
  readonly dsh: { readonly profile: { bundles: string[] } };
  taosiRecoveryDisabledBundles?: Record<string, number>;
}

async function readJson(path: string): Promise<unknown> {
  const source = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  return source === undefined ? undefined : JSON.parse(source);
}

function parseSettings(value: unknown): DshRecoverySettings {
  const input = value as Partial<DshRecoverySettings> | null;
  if (typeof input?.automaticSafeMode !== "boolean" || input.startupTimeoutSeconds === undefined
    || !DSH_STARTUP_TIMEOUTS.includes(input.startupTimeoutSeconds)) {
    throw new Error("Invalid Harness recovery settings.");
  }
  return { automaticSafeMode: input.automaticSafeMode, startupTimeoutSeconds: input.startupTimeoutSeconds };
}

export async function readDshRecoverySettings(runtimeRoot: string): Promise<DshRecoverySettings> {
  const saved = await readJson(join(runtimeRoot, "recovery.json")).catch((error) => {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  });
  try {
    return parseSettings(saved);
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export async function saveDshRecoverySettings(runtimeRoot: string, input: unknown): Promise<DshRecoverySettings> {
  const settings = parseSettings(input);
  const path = join(runtimeRoot, "recovery.json");
  await withDshFileLock(path, () => writePrivateFile(path, stringifyJson(settings)));
  return settings;
}

export async function prepareDshSafeHome(runtimeRoot: string, dshHome: string): Promise<string> {
  const homeKey = createHash("sha256").update(dshHome).digest("hex").slice(0, 24);
  const safeHome = join(runtimeRoot, "safe-mode", homeKey);
  const profile = join(safeHome, "profiles", DSH_SAFE_PROFILE);
  const patch = stringify([
    { id: "session-persistence-jsonl", config: { root: join(dshHome, "sessions") } },
    { id: "storage-json", config: { root: join(dshHome, "storages") } },
    { id: "attachment-local", config: { dshHome } },
    { id: "schedule", disabled: true },
  ]);
  // DSH reads the home patch on top of every profile. Give safe mode its own
  // configuration root and route only the durable conversation stores back.
  await Promise.all([
    writePrivateFile(join(safeHome, "cordis.patch.yml"), "[]\n"),
    writePrivateFile(join(profile, "cordis.patch.yml"), patch),
    writePrivateFile(join(profile, "package.json"), stringifyJson({
      name: "dsh-profile-taosi-safe-mode", private: true, dependencies: {},
      dsh: { profile: { bundles: DSH_CORE_BUNDLES } },
    })),
  ]);
  return safeHome;
}

function manifestPath(dshHome: string): string {
  return join(dshHome, "profiles", DSH_HARNESS_PROFILE, "package.json");
}

async function readManifest(path: string): Promise<ProfileManifest | undefined> {
  const value = await readJson(path) as ProfileManifest | undefined;
  if (value === undefined) return undefined;
  const bundles = value?.dsh?.profile?.bundles;
  const disabled = value?.taosiRecoveryDisabledBundles;
  if (!Array.isArray(bundles) || bundles.some((bundle) => typeof bundle !== "string")
    || (disabled !== undefined && (!disabled || typeof disabled !== "object" || Array.isArray(disabled)
      || Object.values(disabled).some((index) => !Number.isSafeInteger(index) || index < 0)))) {
    throw new Error("Invalid Harness profile manifest.");
  }
  return value;
}

function canToggleBundle(name: string): boolean {
  return PACKAGE_NAME.test(name) && !(DSH_CORE_BUNDLES as readonly string[]).includes(name)
    // Its preference and model routing patch are owned by the free-model settings.
    && name !== "dsh-our-free-model";
}

export async function listDshRecoveryBundles(dshHome: string, suspected: ReadonlySet<string>): Promise<RecoveryBundle[]> {
  const manifest = await readManifest(manifestPath(dshHome));
  const active = new Set(manifest?.dsh.profile.bundles ?? []);
  return [...new Set([...active, ...Object.keys(manifest?.taosiRecoveryDisabledBundles ?? {})])]
    .filter(canToggleBundle)
    .map((name) => ({ name, enabled: active.has(name), suspected: suspected.has(name) }));
}

export async function setDshRecoveryBundleEnabled(dshHome: string, name: string, enabled: boolean): Promise<void> {
  if (typeof name !== "string" || !canToggleBundle(name) || typeof enabled !== "boolean") {
    throw new Error("Invalid Harness recovery bundle.");
  }
  const path = manifestPath(dshHome);
  await withDshFileLock(path, async () => {
    const manifest = await readManifest(path);
    if (!manifest) throw new Error("Harness profile does not exist.");
    const { bundles } = manifest.dsh.profile;
    const disabled = manifest.taosiRecoveryDisabledBundles ?? {};
    const index = bundles.indexOf(name);
    const disabledSlots = Object.values(disabled).sort((a, b) => a - b);
    if (enabled) {
      if (!Object.hasOwn(disabled, name)) return;
      const slot = disabled[name]!;
      const enabledIndex = slot - disabledSlots.filter((other) => other < slot).length;
      if (index < 0) bundles.splice(enabledIndex, 0, name);
      delete disabled[name];
    } else {
      if (index < 0) return;
      // Preserve the full patch-layer order when multiple bundles are disabled.
      let slot = index;
      for (const disabledSlot of disabledSlots) {
        if (disabledSlot > slot) break;
        slot++;
      }
      manifest.taosiRecoveryDisabledBundles = { ...disabled, [name]: slot };
      manifest.dsh.profile.bundles = bundles.filter((bundle) => bundle !== name);
    }
    if (enabled) manifest.taosiRecoveryDisabledBundles = disabled;
    await writePrivateFile(path, stringifyJson(manifest));
  });
}

export function dshRecoveryDiagnosticPackage(line: string): string | undefined {
  const name = /^dsh: skipping profile bundle "([^"]+)":/.exec(line)?.[1]
    ?? /^\s+Package: (\S+)\s*$/.exec(line)?.[1]
    ?? /^\s+\S+ \(([^)]+)\):/.exec(line)?.[1];
  return name && PACKAGE_NAME.test(name) ? name : undefined;
}

function stringifyJson(value: unknown): string {
  return JSON.stringify(value, null, 2) + "\n";
}
