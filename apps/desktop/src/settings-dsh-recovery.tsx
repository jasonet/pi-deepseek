import { useEffect, useState } from "react";

import { useT } from "./i18n";
import { DSH_STARTUP_TIMEOUTS, type DshRecoverySettings, type PiDesktopApi } from "./ipc";
import { SettingsGroup, SettingsRow } from "./settings-utils";

export function SettingsDshRecovery({ api }: { readonly api: PiDesktopApi }) {
  const t = useT();
  const [settings, setSettings] = useState<DshRecoverySettings | null>();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string>();

  useEffect(() => {
    let active = true;
    void api.getDshRecoverySettings().then(
      (value) => { if (active) setSettings(value); },
      (cause) => { if (active) setError(String(cause)); },
    );
    return () => { active = false; };
  }, [api]);

  async function save(next: DshRecoverySettings) {
    setPending(true);
    setError(undefined);
    try {
      setSettings(await api.setDshRecoverySettings(next));
    } catch (cause) {
      setError(String(cause));
    } finally {
      setPending(false);
    }
  }

  if (settings === null) return null;
  return (
    <SettingsGroup title={t("dsh.recovery.title")} description={t("dsh.recovery.settingsDescription")}>
      {settings ? (
        <>
          <SettingsRow title={t("dsh.recovery.auto")} description={t("dsh.recovery.autoDescription")}>
            <label className="settings-toggle settings-toggle--inline">
              <input aria-label={t("dsh.recovery.auto")} type="checkbox" checked={settings.automaticSafeMode}
                disabled={pending}
                onChange={(event) => void save({ ...settings, automaticSafeMode: event.currentTarget.checked })} />
              <span>{t(settings.automaticSafeMode ? "settings.dsh.on" : "settings.dsh.off")}</span>
            </label>
          </SettingsRow>
          <SettingsRow title={t("dsh.recovery.timeout")}>
            <select className="settings-select" aria-label={t("dsh.recovery.timeout")} disabled={pending}
              value={settings.startupTimeoutSeconds}
              onChange={(event) => {
                const timeout = DSH_STARTUP_TIMEOUTS.find((seconds) => String(seconds) === event.currentTarget.value);
                if (timeout !== undefined) void save({ ...settings, startupTimeoutSeconds: timeout });
              }}>
              {DSH_STARTUP_TIMEOUTS.map((seconds) => <option key={seconds} value={seconds}>{t("dsh.recovery.seconds", { seconds: String(seconds) })}</option>)}
            </select>
          </SettingsRow>
        </>
      ) : null}
      {error ? <p className="settings-help" role="alert">{error}</p> : null}
    </SettingsGroup>
  );
}
