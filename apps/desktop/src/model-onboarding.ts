import { isCustomModelProviderId, pickPreferredChatModel, type RuntimeSnapshot } from "@pi-gui/session-driver/runtime-types";
import { selectableRuntimeModels } from "./composer-commands";

export type ModelOnboardingSettingsSection = "models" | "providers";

export interface ModelOnboardingNotice {
  readonly title: string;
  readonly description: string;
  readonly actionLabel: string;
  readonly actionSection: ModelOnboardingSettingsSection;
  readonly refreshProviderId?: string;
}

export interface ModelOnboardingState {
  readonly hasSelectableModels: boolean;
  readonly requiresModelSelection: boolean;
  readonly unselectedModelLabel: string;
  readonly emptyModelTitle: string;
  readonly emptyModelDescription: string;
  readonly notice?: ModelOnboardingNotice;
}

interface ModelSelectionInput {
  readonly provider: string | undefined;
  readonly modelId: string | undefined;
}

export function deriveModelOnboardingState(
  runtime: RuntimeSnapshot | undefined,
  currentSelection: ModelSelectionInput,
): ModelOnboardingState {
  const selectableModels = selectableRuntimeModels(runtime);
  const selectableSet = new Set(selectableModels.map((model) => `${model.providerId}:${model.modelId}`));
  const hasSelectableModels = selectableModels.length > 0;
  const connectedProviderCount = runtime?.providers.filter((provider) => provider.hasAuth).length ?? 0;
  const settingsDefault = {
    provider: runtime?.settings.defaultProvider,
    modelId: runtime?.settings.defaultModelId,
  };
  const hasDefaultModel = Boolean(settingsDefault.provider && settingsDefault.modelId);
  const defaultModelUsable = isUsableSelection(settingsDefault, selectableSet);
  const hasCurrentSelection = Boolean(currentSelection.provider && currentSelection.modelId);
  const currentSelectionUsable = isUsableSelection(currentSelection, selectableSet);

  const { provider, modelId } = hasCurrentSelection ? currentSelection : settingsDefault;
  // A model disabled in Settings already has a recovery path there.
  const refreshNotice = provider && modelId && isCustomModelProviderId(provider) &&
    !runtime?.models.some((model) => model.providerId === provider && model.modelId === modelId && model.available)
    ? createModelRefreshNotice(provider, modelId)
    : undefined;

  if (!hasSelectableModels) {
    return {
      hasSelectableModels: false,
      requiresModelSelection: true,
      unselectedModelLabel: "No models available",
      emptyModelTitle: "No models available",
      emptyModelDescription:
        connectedProviderCount > 0
          ? "Open Settings > Default Model to enable models."
          : "Open Settings > Model Providers to connect a provider and make models available.",
      notice: refreshNotice ?? (connectedProviderCount > 0
        ? {
            title: "No models available",
            description: "All available models are currently disabled. Open Settings > Default Model to enable models.",
            actionLabel: "Open Settings > Default Model",
            actionSection: "models",
          }
        : {
            title: "No models available",
            description: "Connect a provider in Settings > Model Providers before choosing a model or setting a default.",
            actionLabel: "Open Settings > Model Providers",
            actionSection: "providers",
          }),
    };
  }

  if (hasCurrentSelection && !currentSelectionUsable) {
    return {
      hasSelectableModels: true,
      requiresModelSelection: true,
      unselectedModelLabel: "Pick a model",
      emptyModelTitle: "No models available",
      emptyModelDescription: "Pick a model.",
      notice: refreshNotice ?? {
        title: "Selected model unavailable",
        description: hasDefaultModel
          ? "The model selected for this thread is no longer available. Choose another model, then open Settings > Default Model to update the default."
          : "The model selected for this thread is no longer available. Choose another model, then open Settings > Default Model to choose the app default.",
        actionLabel: "Open Settings > Default Model",
        actionSection: "models",
      },
    };
  }

  if (!hasDefaultModel) {
    return {
      hasSelectableModels: true,
      requiresModelSelection: !currentSelectionUsable,
      unselectedModelLabel: "Pick a model",
      emptyModelTitle: "No default model set",
      emptyModelDescription: "Pick a model.",
      notice: currentSelectionUsable
        ? undefined
        : {
            title: "No default model set",
            description: "Set a default model in Settings > Default Model.",
            actionLabel: "Open Settings > Default Model",
            actionSection: "models",
          },
    };
  }

  if (!defaultModelUsable && !currentSelectionUsable) {
    const defaultLabel = `${settingsDefault.provider}:${settingsDefault.modelId}`;
    return {
      hasSelectableModels: true,
      requiresModelSelection: !currentSelectionUsable,
      unselectedModelLabel: "Pick a model",
      emptyModelTitle: "Default model unavailable",
      emptyModelDescription: "Pick a model.",
      notice: refreshNotice ?? {
        title: "Default model unavailable",
        description: `Your saved default (${defaultLabel}) is no longer available. Choose a model for this thread, then open Settings > Default Model to update it.`,
        actionLabel: "Open Settings > Default Model",
        actionSection: "models",
      },
    };
  }

  return {
    hasSelectableModels: true,
    requiresModelSelection: false,
    unselectedModelLabel: "Pick a model",
    emptyModelTitle: "No models available",
    emptyModelDescription: "Pick a model.",
  };
}

export function createModelRefreshNotice(provider: string, modelId: string): ModelOnboardingNotice {
  return {
    title: "composer.modelUnavailable",
    description: modelId,
    actionLabel: "composer.refreshModelList",
    actionSection: "providers",
    refreshProviderId: provider,
  };
}

function isUsableSelection(
  selection: ModelSelectionInput,
  selectableSet: ReadonlySet<string>,
): boolean {
  return Boolean(selection.provider && selection.modelId && selectableSet.has(`${selection.provider}:${selection.modelId}`));
}

// Rank only models already exposed in the enabled, authenticated picker.
export function resolveChatModel(
  runtime: RuntimeSnapshot | undefined,
  requested: ModelSelectionInput,
): ModelSelectionInput {
  const models = selectableRuntimeModels(runtime);
  const find = (provider: string | undefined, modelId: string | undefined) =>
    models.find((model) => model.providerId === provider && model.modelId === modelId);
  const choice = find(requested.provider, requested.modelId)
    ?? find(runtime?.settings.defaultProvider, runtime?.settings.defaultModelId)
    ?? pickPreferredChatModel(models);
  if (choice) return { provider: choice.providerId, modelId: choice.modelId };
  return requested;
}
