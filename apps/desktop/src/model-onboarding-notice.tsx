import { createPortal } from "react-dom";
import { lazy, Suspense, useState } from "react";
import { useT } from "./i18n";
import type { ModelOnboardingNotice } from "./model-onboarding";

const SettingsCustomProviders = lazy(() => import("./settings-custom-providers")
  .then((module) => ({ default: module.SettingsCustomProviders })));

interface ModelOnboardingNoticeBannerProps {
  readonly notice: ModelOnboardingNotice | undefined;
  readonly workspaceId?: string;
  readonly onOpenSettings: (section: ModelOnboardingNotice["actionSection"]) => void;
}

export function ModelOnboardingNoticeBanner({ notice, workspaceId, onOpenSettings }: ModelOnboardingNoticeBannerProps) {
  if (!notice) return null;
  if (notice.refreshProviderId && workspaceId) {
    return <ProviderRefreshNotice key={`${workspaceId}:${notice.refreshProviderId}:${notice.description}`}
      workspaceId={workspaceId} modelId={notice.description} providerId={notice.refreshProviderId}
      onOpenProviders={() => onOpenSettings("providers")} />;
  }

  return (
    <div className="model-onboarding-notice" data-testid="model-onboarding-notice">
      <div className="model-onboarding-notice__body">
        <span className="model-onboarding-notice__title">{notice.title}</span>
        <span className="model-onboarding-notice__description">{notice.description}</span>
      </div>
      <button className="model-onboarding-notice__action" type="button" onClick={() => onOpenSettings(notice.actionSection)}>
        {notice.actionLabel}
      </button>
    </div>
  );
}

function ProviderRefreshNotice({ workspaceId, providerId, modelId, onOpenProviders }: {
  readonly workspaceId: string;
  readonly providerId: string;
  readonly modelId: string;
  readonly onOpenProviders: () => void;
}) {
  const t = useT();
  const [dismissed, setDismissed] = useState(false);
  const [open, setOpen] = useState(false);
  if (dismissed) return null;
  return (
    <div className="model-onboarding-notice" data-testid="model-onboarding-notice">
      <div className="model-onboarding-notice__body" role="status">
        <span className="model-onboarding-notice__title">{t("composer.modelUnavailable")}</span>
        <span className="model-onboarding-notice__description">{t("composer.refreshModelDescription", { model: modelId })}</span>
      </div>
      <button className="model-onboarding-notice__action" type="button" onClick={() => setOpen(true)}>
        {t("composer.refreshModelList")}
      </button>
      <button className="model-onboarding-notice__action" type="button" onClick={() => setDismissed(true)}>
        {t("composer.dismissModelNotice")}
      </button>
      {open ? createPortal(
        <Suspense fallback={<span className="sr-only" role="status">{t("composer.refreshingModels")}</span>}>
          <SettingsCustomProviders workspaceId={workspaceId}
            recovery={{ providerId, onOpenProviders, onClose: (saved) => {
              setOpen(false);
              if (saved) setDismissed(true);
            } }} />
        </Suspense>,
        document.body,
      ) : null}
    </div>
  );
}
