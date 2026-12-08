import { useCallback, useEffect, useMemo, useState } from "react";
import type {
  RuntimeCustomModelProviderRecord,
  RuntimeCustomModelRecord,
  RuntimeCustomModelThinkingFormat,
  SaveRuntimeCustomModelProviderInput,
} from "@pi-gui/session-driver/runtime-types";
import { PlusIcon } from "./icons";
import { translate, useLocale, useT } from "./i18n";
import { SettingsGroup } from "./settings-utils";

interface SettingsCustomProvidersProps {
  readonly workspaceId?: string;
  readonly recovery?: { readonly providerId: string; readonly onClose: (saved: boolean) => void; readonly onOpenProviders: () => void };
}

interface ProviderDraft {
  readonly editing: boolean;
  readonly id: string;
  readonly name: string;
  readonly baseUrl: string;
  readonly apiKey: string;
  readonly thinkingFormat: RuntimeCustomModelThinkingFormat;
  readonly models: readonly RuntimeCustomModelRecord[];
  readonly selectedModelIds: ReadonlySet<string>;
}

const MASKED_KEY_PLACEHOLDER = "••••••••••••";

const EMPTY_DRAFT: ProviderDraft = {
  editing: false,
  id: "custom-local-openai",
  name: "Local OpenAI",
  baseUrl: "http://localhost:8080/v1",
  apiKey: "",
  thinkingFormat: "auto",
  models: [],
  selectedModelIds: new Set(),
};

export function SettingsCustomProviders({ workspaceId, recovery }: SettingsCustomProvidersProps) {
  const t = useT();
  const { locale } = useLocale();
  const [providers, setProviders] = useState<readonly RuntimeCustomModelProviderRecord[]>([]);
  const [draft, setDraft] = useState<ProviderDraft | null>(null);
  const [loading, setLoading] = useState(true);
  const [pending, setPending] = useState(false);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [manualModelId, setManualModelId] = useState("");

  const loadProviders = useCallback(async () => {
    const api = window.piApp;
    if (!api) return;
    setLoading(true);
    try {
      setProviders(await api.listCustomModelProviders());
    } finally {
      setLoading(false);
    }
  }, []);

  const recoveryProviderId = recovery?.providerId;
  useEffect(() => {
    if (!recoveryProviderId) {
      void loadProviders();
      return;
    }
    const api = window.piApp;
    if (!api) return;
    let active = true;
    setPending(true);
    void (async () => {
      const provider = (await api.listCustomModelProviders()).find((entry) => entry.id === recoveryProviderId);
      if (!active) return;
      if (!provider) {
        setError(translate(locale, "composer.modelProviderRemoved"));
        return;
      }
      const savedDraft = draftFromProvider(provider);
      setDraft(savedDraft);
      const result = await discoverModels(api, savedDraft, true);
      if (!active) return;
      if (result.ok) {
        setDraft({ ...savedDraft, ...result.patch });
        setStatus(translate(locale, "composer.modelsRefreshed"));
      } else {
        setError(result.message);
      }
    })().catch((cause) => { if (active) setError(String(cause)); })
      .finally(() => { if (active) setPending(false); });
    return () => { active = false; };
  }, [loadProviders, recoveryProviderId, locale]);

  const selectedModels = useMemo(
    () => draft?.models.filter((model) => draft.selectedModelIds.has(model.id)) ?? [],
    [draft],
  );

  const openCreate = () => {
    setDraft({ ...EMPTY_DRAFT, selectedModelIds: new Set() });
    resetFeedback();
  };

  const openEdit = (provider: RuntimeCustomModelProviderRecord) => {
    setDraft(draftFromProvider(provider));
    resetFeedback();
  };

  const updateDraft = (patch: Partial<ProviderDraft>) => {
    setDraft((current) => current ? { ...current, ...patch } : current);
  };

  const updateName = (name: string) => {
    setDraft((current) => {
      if (!current) return current;
      const id = current.editing ? current.id : customProviderIdFromName(name);
      return { ...current, name, id };
    });
  };

  const testConnection = async () => {
    if (!draft || !window.piApp) return;
    setPending(true);
    resetFeedback();
    try {
      const result = await discoverModels(window.piApp, draft, Boolean(recovery));
      if (!result.ok) {
        setError(result.message);
        return;
      }
      updateDraft(result.patch);
      setStatus(recovery ? t("composer.modelsRefreshed") : result.message);
    } catch (cause) {
      setError(String(cause));
    } finally {
      setPending(false);
    }
  };

  const toggleAllModels = (select: boolean) => {
    if (!draft) return;
    updateDraft({
      selectedModelIds: select ? new Set(draft.models.map((m) => m.id)) : new Set(),
    });
  };

  const addManualModel = () => {
    if (!draft) return;
    const id = manualModelId.trim();
    if (!id) return;
    const existing = draft.models.find((model) => model.id === id);
    const model = existing ?? {
      id,
      name: id,
      reasoning: false,
      supportsImages: false,
      contextWindow: 128_000,
      maxTokens: 16_384,
    };
    updateDraft({
      models: existing ? draft.models : [...draft.models, model],
      selectedModelIds: new Set([...draft.selectedModelIds, id]),
    });
    setManualModelId("");
  };

  const toggleModel = (modelId: string, selected: boolean) => {
    if (!draft) return;
    const next = new Set(draft.selectedModelIds);
    if (selected) next.add(modelId);
    else next.delete(modelId);
    updateDraft({ selectedModelIds: next });
  };

  const toggleModelCapability = (
    modelId: string,
    field: "reasoning" | "supportsImages",
    enabled: boolean,
  ) => {
    if (!draft) return;
    updateDraft({
      models: draft.models.map((model) => model.id === modelId ? { ...model, [field]: enabled } : model),
    });
  };

  const saveProvider = async () => {
    if (!draft || !workspaceId || !window.piApp) return;
    setPending(true);
    resetFeedback();
    const effectiveApiKey = draft.apiKey.trim() === MASKED_KEY_PLACEHOLDER ? undefined : draft.apiKey.trim();
    const input: SaveRuntimeCustomModelProviderInput = {
      id: draft.id,
      name: draft.name,
      baseUrl: draft.baseUrl,
      ...(effectiveApiKey ? { apiKey: effectiveApiKey } : {}),
      thinkingFormat: draft.thinkingFormat,
      ...(recovery ? { modelsOnly: true } : {}),
      models: selectedModels,
    };
    try {
      const nextState = await window.piApp.saveCustomModelProvider(workspaceId, input);
      if (nextState.lastError) {
        setError(nextState.lastError);
        return;
      }
      if (recovery) recovery.onClose(true);
      else {
        await loadProviders();
        setDraft(null);
      }
    } catch (cause) {
      setError(String(cause));
    } finally {
      setPending(false);
    }
  };

  const removeProvider = async (provider: RuntimeCustomModelProviderRecord) => {
    if (!workspaceId || !window.piApp) return;
    const confirmed = window.confirm(t("settings.providers.customRemoveConfirm", { provider: provider.name }));
    if (!confirmed) return;
    const nextState = await window.piApp.removeCustomModelProvider(workspaceId, provider.id);
    if (nextState.lastError) {
      setError(nextState.lastError);
      return;
    }
    await loadProviders();
  };

  const resetFeedback = () => {
    setStatus("");
    setError("");
  };

  return (
    <>
      {recovery ? null : <SettingsGroup
        title={t("settings.providers.custom")}
        description={t("settings.providers.customDesc")}
      >
        {loading ? (
          <div className="settings-row"><span className="settings-hint">{t("common.loading")}</span></div>
        ) : providers.length > 0 ? providers.map((provider) => (
          <div className="settings-row" key={provider.id} data-testid={`custom-provider-${provider.id}`}>
            <div className="settings-row__label">
              <div className="settings-row__title">{provider.name}</div>
              <div className="settings-row__description">
                {provider.baseUrl} · {provider.models.length} {t("settings.providers.customModels")}
              </div>
            </div>
            <div className="settings-row__control custom-provider__row-actions">
              <button className="button button--secondary" type="button" onClick={() => openEdit(provider)}>
                {t("common.edit")}
              </button>
              <button className="button button--secondary" type="button" onClick={() => void removeProvider(provider)}>
                {t("common.delete")}
              </button>
            </div>
          </div>
        )) : (
          <div className="settings-row">
            <span className="settings-row__description">{t("settings.providers.customEmpty")}</span>
          </div>
        )}
        <div className="settings-row">
          <div className="settings-row__label">
            <div className="settings-row__title">{t("settings.providers.customAdd")}</div>
            <div className="settings-row__description">{t("settings.providers.customAddDesc")}</div>
          </div>
          <div className="settings-row__control">
            <button className="button custom-provider__add" type="button" disabled={!workspaceId} onClick={openCreate}>
              <PlusIcon />
              <span>{t("settings.providers.customAddButton")}</span>
            </button>
          </div>
        </div>
      </SettingsGroup>}

      {recovery && !draft ? (
        <div className="extension-dialog-backdrop">
          <div className="extension-dialog" role="dialog" aria-modal="true" aria-label={t("composer.refreshModelList")}>
            {error ? <p role="alert">{error}</p> : <p role="status">{t("composer.refreshingModels")}</p>}
            <div className="extension-dialog__actions">
              {error ? <button className="button" type="button" onClick={recovery.onOpenProviders}>
                {t("composer.openProviders")}
              </button> : null}
              <button className="button button--secondary" type="button" autoFocus onClick={() => recovery.onClose(false)}>
                {t("common.cancel")}
              </button>
            </div>
          </div>
        </div>
      ) : null}

      {draft ? (
        <div className="extension-dialog-backdrop">
          <div className="extension-dialog custom-provider-dialog" data-testid="custom-provider-dialog"
            role="dialog" aria-modal="true" onKeyDown={(event) => {
              if (event.key === "Escape" && !pending && recovery) {
                event.preventDefault();
                recovery.onClose(false);
              }
            }} aria-label={recovery ? t("composer.refreshModelList") : t(draft.editing ? "settings.providers.customEditTitle" : "settings.providers.customCreateTitle")}>
            <div className="extension-dialog__title">
              {draft.editing ? t("settings.providers.customEditTitle") : t("settings.providers.customCreateTitle")}
            </div>
            {recovery ? <p className="extension-dialog__body">{draft.name} · {draft.baseUrl}</p> : (
            <div className="custom-provider-dialog__fields">
              <label className="custom-provider-dialog__field">
                <span>{t("settings.providers.customName")}</span>
                <input
                  autoFocus
                  className="settings-search"
                  value={draft.name}
                  onChange={(event) => updateName(event.target.value)}
                />
              </label>
              <label className="custom-provider-dialog__field">
                <span>{t("settings.providers.customId")}</span>
                <input
                  className="settings-search"
                  disabled={draft.editing}
                  value={draft.id}
                  onChange={(event) => updateDraft({ id: event.target.value.toLowerCase() })}
                />
              </label>
              <label className="custom-provider-dialog__field custom-provider-dialog__field--wide">
                <span>{t("settings.providers.customBaseUrl")}</span>
                <input
                  className="settings-search"
                  placeholder="http://localhost:8080/v1"
                  value={draft.baseUrl}
                  onChange={(event) => updateDraft({ baseUrl: event.target.value })}
                />
              </label>
              <label className="custom-provider-dialog__field custom-provider-dialog__field--wide">
                <span>{t("settings.providers.customApiKey")}</span>
                <input
                  className="settings-search"
                  placeholder={draft.editing ? t("settings.providers.customApiKeyKeep") : t("settings.providers.customApiKeyOptional")}
                  type="password"
                  value={draft.apiKey}
                  onFocus={() => {
                    if (draft.apiKey === MASKED_KEY_PLACEHOLDER) {
                      updateDraft({ apiKey: "" });
                    }
                  }}
                  onChange={(event) => updateDraft({ apiKey: event.target.value })}
                />
              </label>
              <label className="custom-provider-dialog__field custom-provider-dialog__field--wide">
                <span>{t("settings.providers.customThinkingFormat")}</span>
                <select
                  className="settings-select"
                  value={draft.thinkingFormat}
                  onChange={(event) => updateDraft({
                    thinkingFormat: event.target.value as RuntimeCustomModelThinkingFormat,
                  })}
                >
                  <option value="auto">{t("settings.providers.customThinkingAuto")}</option>
                  <option value="qwen-chat-template">{t("settings.providers.customThinkingQwenTemplate")}</option>
                  <option value="deepseek">DeepSeek</option>
                  <option value="qwen">Qwen</option>
                  <option value="openai">OpenAI</option>
                  <option value="openrouter">OpenRouter</option>
                  <option value="zai">Z.ai</option>
                </select>
              </label>
            </div>
            )}

            <div className="custom-provider-dialog__probe-row">
              <button className="button button--secondary" disabled={pending || !draft.baseUrl.trim()} type="button" onClick={() => void testConnection()}>
                {recovery
                  ? t(pending ? "composer.refreshingModels" : "composer.refreshModelList")
                  : t(pending ? "settings.providers.customTesting" : "settings.providers.customTest")}
              </button>
              {status ? <span className="custom-provider-dialog__status custom-provider-dialog__status--ok">{status}</span> : null}
            </div>

            <div className="custom-provider-dialog__models">
              <div className="custom-provider-dialog__models-header">
                <div style={{ display: "flex", alignItems: "center", gap: "8px" }}>
                  <strong>{t("settings.providers.customDiscovered")}</strong>
                  {draft.models.length > 0 ? (
                    <button
                      type="button" disabled={pending}
                      className="button button--ghost"
                      style={{ padding: "2px 6px", fontSize: "11px", height: "auto" }}
                      onClick={() => toggleAllModels(selectedModels.length < draft.models.length)}
                    >
                      {selectedModels.length === draft.models.length ? t("settings.models.deselectAll") : t("settings.models.selectAll")}
                    </button>
                  ) : null}
                </div>
                <span>{selectedModels.length}/{draft.models.length}</span>
              </div>
              <div className="custom-provider-dialog__models-list">
                {draft.models.length > 0 ? draft.models.map((model) => (
                  <div className="custom-provider-dialog__model" key={model.id}>
                    <label className="settings-toggle settings-toggle--row">
                      <input
                        checked={draft.selectedModelIds.has(model.id)}
                        type="checkbox" disabled={pending}
                        onChange={(event) => toggleModel(model.id, event.target.checked)}
                      />
                      <span><strong>{model.name}</strong><span className="settings-list__meta"> · {model.id}</span></span>
                    </label>
                    <div className="custom-provider-dialog__capabilities">
                      <label><input checked={model.reasoning} type="checkbox" disabled={pending} onChange={(event) => toggleModelCapability(model.id, "reasoning", event.target.checked)} /> {t("settings.providers.customReasoning")}</label>
                      <label><input checked={model.supportsImages} type="checkbox" disabled={pending} onChange={(event) => toggleModelCapability(model.id, "supportsImages", event.target.checked)} /> {t("settings.providers.customImages")}</label>
                    </div>
                  </div>
                )) : <p className="extension-dialog__body">{t("settings.providers.customNoModels")}</p>}
              </div>
              {recovery ? null : <div className="custom-provider-dialog__manual-model">
                <input
                  aria-label={t("settings.providers.customManualModel")}
                  className="settings-search"
                  placeholder={t("settings.providers.customManualModel")}
                  value={manualModelId}
                  onChange={(event) => setManualModelId(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      addManualModel();
                    }
                  }}
                />
                <button className="button button--secondary" disabled={!manualModelId.trim()} type="button" onClick={addManualModel}>
                  {t("settings.providers.customAddModel")}
                </button>
              </div>}
            </div>

            {error ? <p className="extension-dialog__body settings-warning">{error}</p> : null}
            <div className="extension-dialog__actions">
              <button className="button button--secondary" disabled={pending} type="button" autoFocus={Boolean(recovery)}
                onClick={() => recovery ? recovery.onClose(false) : setDraft(null)}>
                {t("common.cancel")}
              </button>
              <button
                className="button"
                disabled={pending || (Boolean(recovery) && !status) || !draft.name.trim() || !draft.baseUrl.trim() || selectedModels.length === 0}
                type="button"
                onClick={() => void saveProvider()}
              >
                {t("common.save")}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </>
  );
}

function draftFromProvider(provider: RuntimeCustomModelProviderRecord): ProviderDraft {
  return {
    editing: true,
    id: provider.id,
    name: provider.name,
    baseUrl: provider.baseUrl,
    apiKey: provider.hasApiKey ? MASKED_KEY_PLACEHOLDER : "",
    thinkingFormat: provider.thinkingFormat,
    models: provider.models,
    selectedModelIds: new Set(provider.models.map((model) => model.id)),
  };
}

async function discoverModels(api: NonNullable<Window["piApp"]>, draft: ProviderDraft, modelListOnly: boolean) {
  const apiKey = draft.apiKey.trim();
  const result = await api.probeCustomModelProvider({
    baseUrl: draft.baseUrl,
    ...(apiKey && apiKey !== MASKED_KEY_PLACEHOLDER ? { apiKey } : {}),
    ...(draft.editing ? { providerId: draft.id } : {}),
    ...(modelListOnly ? { modelListOnly: true } : {}),
  });
  if (!result.ok) return result;
  const existingModels = new Map(draft.models.map((model) => [model.id, model]));
  const models = result.models.map((model) => {
    const existing = existingModels.get(model.id);
    return {
      ...model,
      reasoning: existing?.reasoning ?? false,
      supportsImages: existing?.supportsImages ?? model.supportsImages,
    };
  });
  return {
    ok: true as const,
    message: result.message,
    patch: {
      models,
      thinkingFormat: modelListOnly ? draft.thinkingFormat : result.thinkingFormat,
      selectedModelIds: new Set(models.map((model) => model.id)),
    },
  };
}

function customProviderIdFromName(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return `custom-${slug || "provider"}`;
}
