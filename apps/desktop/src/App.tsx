import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type Dispatch, type DragEvent, type KeyboardEvent, type SetStateAction } from "react";
import type { AgentBackendId, SessionTreeSnapshot } from "@pi-gui/session-driver/types";
import type { RuntimeSnapshot } from "@pi-gui/session-driver/runtime-types";
import {
  DEFAULT_NEW_THREAD_BACKEND,
  GLOBAL_SETTINGS_WORKSPACE_ID,
  getSelectedSession,
  getSelectedWorkspace,
  type AppView,
  type ComposerAttachment,
  type ComposerImageAttachment,
  type ConnectPhoneProvider,
  type DesktopAppState,
  type NewThreadEnvironment,
  type SaveImChannelInput,
  type SelectedTranscriptRecord,
  type StartThreadInput,
  type WorktreeRecord,
  type WorkspaceRecord,
} from "./desktop-state";
import { formatRelativeTime } from "./string-utils";
import { ComposerPanel } from "./composer-panel";
import { buildModelOptions, type ComposerModelOption } from "./composer-commands";
import { parseTreeComposerCommand } from "./composer-commands";
import {
  desktopCommands,
  getDesktopCommandFromShortcut,
  getDesktopShortcutLabel,
  type DesktopNotificationPermissionStatus,
  type DesktopSystemPermissionsState,
  type DesktopUpdateStatus,
  type PiDesktopCommand,
} from "./ipc";
import { deriveModelOnboardingState } from "./model-onboarding";
import { NewThreadView } from "./new-thread-view";
import { buildThreadGroups, getVisibleThreadNavigationEntries } from "./thread-groups";
import { computeDualPanePartner } from "./dual-pane-rotation";
import { Sidebar } from "./sidebar";
import { Topbar } from "./topbar";
import { LocaleProvider, translate } from "./i18n";
import { ConversationTimeline, VIRTUALIZATION_THRESHOLD } from "./conversation-timeline";
import { useSlashMenu } from "./hooks/use-slash-menu";
import { useMentionMenu } from "./hooks/use-mention-menu";
import { useThreadSearch } from "./hooks/use-thread-search";
import { useWorkspaceMenu } from "./hooks/use-workspace-menu";
import { buildExtensionDockModel, ExtensionDialog, hasExtensionDockContent } from "./extension-session-ui";
import { getEffectiveModelRuntime } from "./model-settings";
import { resolveRepoWorkspaceId } from "./workspace-roots";
import {
  extractImageFilesFromClipboardData,
  extractFilesFromDataTransfer,
  readComposerAttachmentsFromFiles,
} from "./composer-attachments";

// Lazy-loaded heavy views — only loaded when the user navigates to them.
// Keeps the initial thread-view bundle lean (~1/3 of the original size).
const SettingsView = lazy(() => import("./settings-view").then((m) => ({ default: m.SettingsView })));
const SkillsView = lazy(() => import("./skills-view").then((m) => ({ default: m.SkillsView })));
const ExtensionsView = lazy(() => import("./extensions-view").then((m) => ({ default: m.ExtensionsView })));
const ConnectPhoneView = lazy(() => import("./connect-phone-view").then((m) => ({ default: m.ConnectPhoneView })));
const DeepSeekHarnessView = lazy(() => import("./deepseek-harness-view").then((m) => ({ default: m.DeepSeekHarnessView
  })),
);
const DiffPanel = lazy(() => import("./diff-panel").then((m) => ({ default: m.DiffPanel })));
const FilePreviewModal = lazy(() => import("./file-preview-modal").then((m) => ({ default: m.FilePreviewModal })));
const TerminalPanel = lazy(() => import("./terminal-panel").then((m) => ({ default: m.TerminalPanel })));
const TreeModal = lazy(() => import("./tree-modal").then((m) => ({ default: m.TreeModal })));
import { SecondarySurface } from "./secondary-surface";
import { HarnessEngineSwitch } from "./harness-engine-switch";
import { CloseIcon } from "./icons";
import type { CodeRunContext } from "./message-markdown";
import type { SettingsSection } from "./settings-view";
import type { DiffPanelFileRequest } from "./diff-panel";
import { UpdateStatusBanner } from "./update-status-banner";
import {
  isFxRuntimeProvider,
  toFxRuntimeProvider,
  type FxAuthStatus,
} from "./fx-auth";

function ViewFallback() {
  return <div className="pi-loading-placeholder" />;
}

const GLOBAL_SETTINGS_WORKSPACE: WorkspaceRecord = {
  id: GLOBAL_SETTINGS_WORKSPACE_ID,
  name: "App settings",
  path: "",
  lastOpenedAt: "",
  kind: "primary",
  sessions: [],
};

const NOOP_FN = () => {};

function useDesktopAppState() {
  const [snapshot, setSnapshot] = useState<DesktopAppState | null>(null);
  const [selectedTranscript, setSelectedTranscript] = useState<SelectedTranscriptRecord | null>(null);

  useEffect(() => {
    let active = true;
    const api = window.piApp;
    if (!api) {
      return undefined;
    }

    void Promise.all([api.getState(), api.getSelectedTranscript()]).then(([state, transcript]) => {
      if (!active) {
        return;
      }
      setSnapshot(state);
      setSelectedTranscript(transcript);
    });

    const unsubscribeState = api.onStateChanged((state) => {
      if (active) {
        setSnapshot(state);
      }
    });
    const unsubscribeTranscript = api.onSelectedTranscriptChanged((payload) => {
      if (active) {
        setSelectedTranscript(payload);
      }
    });

    return () => {
      active = false;
      unsubscribeState();
      unsubscribeTranscript();
    };
  }, []);

  return [snapshot, setSnapshot, selectedTranscript] as const;
}

function updateSnapshot(
  api: NonNullable<typeof window.piApp>,
  setSnapshot: Dispatch<SetStateAction<DesktopAppState | null>>,
  action: () => Promise<DesktopAppState>,
) {
  return action().then((state) => {
    setSnapshot(state);
    return state;
  });
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isEventInsideTerminal(event: globalThis.KeyboardEvent): boolean {
  const target = event.target;
  return target instanceof Element && Boolean(target.closest("[data-pi-terminal]"));
}

function canTogglePrimarySidebar(view: AppView | undefined): boolean {
  return view === "threads" || view === "new-thread" || view === "deepseek-harness" || view === "deepseek-bot" || view === "dsh-trading";
}

function useRunningLabel(startedAt: string | undefined) {
  const [label, setLabel] = useState(() => formatRunningLabel(startedAt));

  useEffect(() => {
    setLabel(formatRunningLabel(startedAt));
    if (!startedAt) {
      return undefined;
    }

    const interval = window.setInterval(() => {
      setLabel(formatRunningLabel(startedAt));
    }, 1000);

    return () => {
      window.clearInterval(interval);
    };
  }, [startedAt]);

  return label;
}

function formatRunningLabel(startedAt: string | undefined): string {
  if (!startedAt) {
    return "Working…";
  }

  const diffMs = Math.max(0, Date.now() - Date.parse(startedAt));
  const seconds = Math.max(1, Math.floor(diffMs / 1000));
  if (seconds < 60) {
    return `Working for ${seconds}s`;
  }

  const minutes = Math.floor(seconds / 60);
  const remaining = seconds % 60;
  return remaining === 0 ? `Working for ${minutes}m` : `Working for ${minutes}m ${remaining}s`;
}

export default function App() {
  const [snapshot, setSnapshot, selectedTranscript] = useDesktopAppState();
  const [composerDraft, setComposerDraft] = useState("");
  const [settingsSection, setSettingsSection] = useState<SettingsSection>("providers");
  const [settingsWorkspaceId, setSettingsWorkspaceId] = useState("");
  const [skillsWorkspaceId, setSkillsWorkspaceId] = useState("");
  const [extensionsWorkspaceId, setExtensionsWorkspaceId] = useState("");
  const [pendingNewThreadWorkspaceId, setPendingNewThreadWorkspaceId] = useState("");
  const [newThreadRootWorkspaceId, setNewThreadRootWorkspaceId] = useState("");
  const [newThreadEnvironment, setNewThreadEnvironment] = useState<NewThreadEnvironment>("local");
  const [newThreadBackend, setNewThreadBackend] = useState<AgentBackendId>(DEFAULT_NEW_THREAD_BACKEND);
  const [newThreadPrompt, setNewThreadPrompt] = useState("");
  const [newThreadAttachments, setNewThreadAttachments] = useState<readonly ComposerAttachment[]>([]);
  const [newThreadProvider, setNewThreadProvider] = useState<string | undefined>();
  const [newThreadModelId, setNewThreadModelId] = useState<string | undefined>();
  const [newThreadFxProvider, setNewThreadFxProvider] = useState<string | undefined>();
  const [newThreadFxModelId, setNewThreadFxModelId] = useState<string | undefined>();
  const [newThreadFxStatus, setNewThreadFxStatus] = useState<FxAuthStatus>();
  const [newThreadThinkingLevel, setNewThreadThinkingLevel] = useState<string | undefined>();
  const [newThreadComposerError, setNewThreadComposerError] = useState<string | undefined>();
  const [themeMode, setThemeMode] = useState<"system" | "light" | "dark">("system");
  const [notificationPermissionStatus, setNotificationPermissionStatus] =
    useState<DesktopNotificationPermissionStatus>("unknown");
  const [notificationPermissionPending, setNotificationPermissionPending] = useState(false);
  const [systemPermissionsStatus, setSystemPermissionsStatus] =
    useState<DesktopSystemPermissionsState>({
      accessibility: "unknown",
      screenRecording: "unknown",
    });
  const [systemPermissionsPending, setSystemPermissionsPending] = useState(false);
  const [updateStatus, setUpdateStatus] = useState<DesktopUpdateStatus>({
    phase: "idle",
    currentVersion: "",
  });
  const [dismissedUpdateKey, setDismissedUpdateKey] = useState("");
  const [dockExpandedBySession, setDockExpandedBySession] = useState<Record<string, boolean>>({});
  const [treeModalState, setTreeModalState] = useState<{
    readonly open: boolean;
    readonly loading: boolean;
    readonly submitting: boolean;
    readonly tree?: SessionTreeSnapshot;
    readonly error?: string;
  }>({
    open: false,
    loading: false,
    submitting: false,
  });
  const composerRef = useRef<HTMLTextAreaElement | null>(null);
  const newThreadComposerRef = useRef<HTMLTextAreaElement | null>(null);
  // Guards against a second new-thread submit firing while the first startThread
  // round-trip is still in flight (which otherwise creates a duplicate session).
  const startingThreadRef = useRef(false);
  const timelinePaneRef = useRef<HTMLDivElement | null>(null);
  const lastTranscriptMarkerRef = useRef("");
  const pinnedToBottomRef = useRef(true);
  const previousTimelinePaneSizeRef = useRef<{ width: number; height: number; } | null>(null);
  const lastTimelineScrollTopBySessionRef = useRef(new Map<string, number>());
  const lastTimelinePinnedBySessionRef = useRef(new Map<string, boolean>());
  const preserveBottomOnNextPaneResizeRef = useRef(false);
  const exactBottomRestoreSessionKeyRef = useRef<string | null>(null);
  const deferredPinnedBottomAlignmentRef = useRef(false);
  const pendingPinnedBottomBehaviorRef = useRef<ScrollBehavior>("auto");
  const previousActiveViewRef = useRef<AppView | null>(null);
  const hydratedComposerSessionKeyRef = useRef("");
  const handledComposerSyncNonceRef = useRef(0);
  const [showJumpToLatest, setShowJumpToLatest] = useState(false);
  const [showDiffPanel, setShowDiffPanel] = useState(false);
  const [filePreviewModal, setFilePreviewModal] = useState<{
    readonly workspaceId: string;
    readonly path: string;
    readonly line?: number;
  } | null>(null);
  const [openTerminalSessionKey, setOpenTerminalSessionKey] = useState("");
  const [takeoverTerminalSessionKey, setTakeoverTerminalSessionKey] = useState("");
  const [terminalHeight, setTerminalHeight] = useState(340);
  const [diffFileRequest, setDiffFileRequest] = useState<DiffPanelFileRequest | null>(null);
  const [timelinePaneMountVersion, setTimelinePaneMountVersion] = useState(0);
  const [disableTimelineVirtualization, setDisableTimelineVirtualization] = useState(true);
  const threadSearch = useThreadSearch(timelinePaneRef);
  const api = window.piApp;
  const sidebarToggleStateRef = useRef<{
    readonly api: typeof window.piApp;
    readonly activeView: AppView | undefined;
    readonly sidebarCollapsed: boolean;
  }>({
    api,
    activeView: undefined,
    sidebarCollapsed: false,
  });
  sidebarToggleStateRef.current = {
    api,
    activeView: snapshot?.activeView,
    sidebarCollapsed: snapshot?.sidebarCollapsed ?? false,
  };

  useEffect(() => {
    const piApi = window.piApp;
    if (!piApi) return;

    void piApi.getResolvedTheme().then((theme) => {
      document.documentElement.classList.toggle("dark", theme === "dark");
    });

    void piApi.getThemeMode().then((mode) => {
      setThemeMode(mode);
    });

    const unsub = piApi.onThemeChanged((theme) => {
      document.documentElement.classList.toggle("dark", theme === "dark");
    });

    return unsub;
  }, []);

  useEffect(() => {
    const piApi = window.piApp;
    if (!piApi?.getUpdateStatus || !piApi.onUpdateStatusChanged) return undefined;
    let active = true;
    void piApi.getUpdateStatus().then((status) => {
      if (active) setUpdateStatus(status);
    });
    const unsubscribe = piApi.onUpdateStatusChanged((status) => {
      if (active) setUpdateStatus(status);
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  useEffect(() => {
    if (snapshot) {
      document.documentElement.classList.toggle("enable-transparency", snapshot.enableTransparency);
    }
  }, [snapshot?.enableTransparency]);

  useEffect(() => {
    const piApi = window.piApp;
    if (!piApi?.onNotificationPermissionStatusChanged) {
      return;
    }

    return piApi.onNotificationPermissionStatusChanged((status) => {
      setNotificationPermissionStatus(status);
    });
  }, []);

  useEffect(() => {
    const piApi = window.piApp;
    if (!piApi?.onSystemPermissionsStatusChanged) {
      return;
    }

    return piApi.onSystemPermissionsStatusChanged((status) => {
      setSystemPermissionsStatus(status);
    });
  }, []);

  const refreshNotificationPermissionStatus = useCallback(() => {
    if (!api?.getNotificationPermissionStatus) {
      return Promise.resolve("unknown" as DesktopNotificationPermissionStatus);
    }

    return api.getNotificationPermissionStatus().then((status) => {
      setNotificationPermissionStatus(status);
      return status;
    });
  }, [api]);

  const refreshSystemPermissionsStatus = useCallback(() => {
    if (!api?.getSystemPermissionsStatus) {
      return Promise.resolve({ accessibility: "unknown", screenRecording: "unknown" } as DesktopSystemPermissionsState);
    }

    return api.getSystemPermissionsStatus().then((status) => {
      setSystemPermissionsStatus(status);
      return status;
    });
  }, [api]);

  useEffect(() => {
    if (snapshot?.activeView !== "settings") {
      return undefined;
    }

    void refreshSystemPermissionsStatus();
    if (settingsSection === "notifications") {
      void refreshNotificationPermissionStatus();
    }
    return undefined;
  }, [refreshNotificationPermissionStatus, refreshSystemPermissionsStatus, settingsSection, snapshot?.activeView]);

  const selectedWorkspace = snapshot ? (getSelectedWorkspace(snapshot) ?? snapshot.workspaces[0]) : undefined;
  const selectedSession = snapshot
    ? (getSelectedSession(snapshot) ?? selectedWorkspace?.sessions.find((session) => !session.archivedAt) ?? selectedWorkspace?.sessions[0])
    : undefined;

  // This split is only for a pair of sessions sharing a workspace.
  const [secondarySessionId, setSecondarySessionId] = useState<string | undefined>(undefined);
  const [secondaryWorkspaceId, setSecondaryWorkspaceId] = useState<string | undefined>(undefined);
  // Global toggle (⌘D) to hide/show the auto-paired second column.
  const [dualPaneEnabled, setDualPaneEnabled] = useState(true);
  const [activePaneIndex, setActivePaneIndex] = useState(0);
  const [splitRatio, setSplitRatio] = useState(0.5);
  const [panesSwapped, setPanesSwapped] = useState(false);
  const secondaryWorkspace = secondaryWorkspaceId && snapshot
    ? snapshot.workspaces.find((w) => w.id === secondaryWorkspaceId)
    : undefined;
  const secondarySession = secondarySessionId && secondaryWorkspace
    ? secondaryWorkspace.sessions.find((s) => s.id === secondarySessionId && !s.archivedAt)
    : undefined;
  const projectId = selectedWorkspace?.rootWorkspaceId ?? selectedWorkspace?.id;
  const activeProjectSessions = snapshot?.workspaces
    .filter((workspace) => workspace.id === projectId || workspace.rootWorkspaceId === projectId)
    .flatMap((workspace) => workspace.sessions)
    .filter((session) => !session.archivedAt && (snapshot.fxAvailable || session.backendId !== "fx"));
  const partner = dualPaneEnabled && selectedWorkspace && activeProjectSessions?.length === 2
    ? computeDualPanePartner(selectedSession, selectedWorkspace.sessions, { fxAvailable: snapshot?.fxAvailable })
    : undefined;
  const isInDualPane = Boolean(partner && secondarySession?.id === partner.id && secondaryWorkspaceId === selectedWorkspace?.id);
  const previousDualPaneLayoutRef = useRef(isInDualPane);
  const selectedSessionKey = selectedWorkspace && selectedSession ? `${selectedWorkspace.id}:${selectedSession.id}` : "";
  const secondarySessionKey = secondaryWorkspace && secondarySession ? `${secondaryWorkspace.id}:${secondarySession.id}` : "";

  const [secondaryDrafts, setSecondaryDrafts] = useState<Record<string, string>>({});
  const secondaryDraft = secondaryDrafts[secondarySessionKey] ?? "";
  const setSecondaryDraft: Dispatch<SetStateAction<string>> = (update) => {
    if (!secondarySessionKey) return;
    setSecondaryDrafts((current) => {
      const draft = typeof update === "function" ? update(current[secondarySessionKey] ?? "") : update;
      if (draft) return { ...current, [secondarySessionKey]: draft };
      const next = { ...current };
      delete next[secondarySessionKey];
      return next;
    });
  };
  const [paneModelSelections, setPaneModelSelections] = useState<
    Record<
      string, { readonly provider?: string; readonly modelId?: string; readonly thinkingLevel?: string;
      }
    >
  >({});
  const secondaryComposerRef = useRef<HTMLTextAreaElement>(null);
  const secondaryTimelinePaneRef = useRef<HTMLDivElement | null>(null);
  const secondaryThreadSearch = useThreadSearch(secondaryTimelinePaneRef);
  // The secondary pane renders a *read-only* transcript fetched by id. Reading a
  // non-selected session never mutates state, so this is conflict-free even while
  // the primary pane streams.
  const [secondaryTranscript, setSecondaryTranscript] = useState<SelectedTranscriptRecord | null>(null);
  const secondaryTranscriptMarkerRef = useRef("");

  const clearSecondary = useCallback(() => {
    setSecondarySessionId(undefined);
    setSecondaryWorkspaceId(undefined);
    setActivePaneIndex(0);
  }, []);

  useEffect(() => {
    if (!partner || !selectedWorkspace) {
      if (secondarySessionId) clearSecondary();
      return;
    }
    if (secondarySessionId !== partner.id || secondaryWorkspaceId !== selectedWorkspace.id) {
      setSecondaryWorkspaceId(selectedWorkspace.id);
      setSecondarySessionId(partner.id);
      setActivePaneIndex(0);
    }
  }, [partner, selectedWorkspace, secondarySessionId, secondaryWorkspaceId, clearSecondary]);

  // Every selected pair starts in its canonical order: Pi left and fx right.
  // Switching the controls only changes visual placement, never session state.
  useEffect(() => {
    setPanesSwapped(false);
  }, [selectedSession?.id, secondarySession?.id]);

  // Single-flight polling while streaming; idle revisions still invalidate the
  // transcript, but individual streaming tokens must not launch new requests.
  useEffect(() => {
    if (!api || !secondarySessionId || !secondaryWorkspaceId) {
      secondaryTranscriptMarkerRef.current = "";
      setSecondaryTranscript(null);
      return;
    }
    let cancelled = false;
    let pollTimer: ReturnType<typeof setTimeout> | undefined;

    const fetchSecondaryTranscript = () => {
      void api
        .getTranscriptFor({ workspaceId: secondaryWorkspaceId, sessionId: secondarySessionId })
        .then((record) => {
          if (cancelled) return;
          setSecondaryTranscript(record);
        })
        .catch(() => {
          if (cancelled) return;
          secondaryTranscriptMarkerRef.current = "";
          setSecondaryTranscript(null);
        })
        .finally(() => {
          if (!cancelled && secondarySession?.status === "running") {
            pollTimer = setTimeout(fetchSecondaryTranscript, 600);
          }
        });
    };

    fetchSecondaryTranscript();

    return () => {
      cancelled = true;
      if (pollTimer) clearTimeout(pollTimer);
    };
  }, [
    api,
    secondaryWorkspaceId,
    secondarySessionId,
    secondarySession?.status,
    secondarySession?.status === "running" ? undefined : secondarySession?.transcriptRevision,
  ]);

  // Stick the secondary (right) pane to the latest message, mirroring the primary
  // pane. Stays pinned to the bottom as new text streams in unless the user
  // scrolls up; a freshly opened secondary session starts pinned.
  const secondaryPinnedRef = useRef(true);
  useEffect(() => {
    secondaryPinnedRef.current = true;
  }, [secondarySessionId]);
  const handleSecondaryTimelineScroll = useCallback(() => {
    const pane = secondaryTimelinePaneRef.current;
    if (pane) secondaryPinnedRef.current = isNearBottom(pane);
  }, []);
  useEffect(() => {
    if (!secondaryPinnedRef.current) return;
    const pane = secondaryTimelinePaneRef.current;
    if (!pane) return;
    let frame: number | undefined;
    const align = (remaining: number) => {
      pane.scrollTop = pane.scrollHeight;
      if (remaining <= 0) return;
      frame = window.requestAnimationFrame(() => align(remaining - 1));
    };
    align(3);
    return () => {
      if (frame !== undefined) window.cancelAnimationFrame(frame);
    };
  }, [secondaryTranscript, secondarySessionId]);

  // Draggable divider. The handlers are registered once per dual-pane mount
  // (keyed on isInDualPane so they attach when the divider appears and detach
  // when it leaves). Crucially they do NOT depend on `splitRatio` — reading the
  // live ratio from a ref instead — otherwise every drag-driven setSplitRatio
  // would tear down and re-create the listeners, resetting the `dragging` flag
  // and freezing the drag after a single move.
  const dividerRef = useRef<HTMLDivElement>(null);
  const splitRatioRef = useRef(splitRatio);
  useEffect(() => { splitRatioRef.current = splitRatio; }, [splitRatio]);
  useEffect(() => {
    const el = dividerRef.current; if (!el) return;
    let dragging = false, sx = 0, sr = 0.5;
    const down = (e: MouseEvent) => { dragging = true; sx = e.clientX; sr = splitRatioRef.current; e.preventDefault(); };
    const move = (e: MouseEvent) => {
      if (!dragging) return;
      const p = el.parentElement; if (!p) return;
      const dividerStyle = window.getComputedStyle(el);
      const dividerWidth =
        el.getBoundingClientRect().width +
        Number.parseFloat(dividerStyle.marginLeft) +
        Number.parseFloat(dividerStyle.marginRight);
      const w = p.getBoundingClientRect().width - dividerWidth;
      setSplitRatio(Math.min(0.8, Math.max(0.2, sr + (e.clientX - sx) / w)));
    };
    const up = () => { dragging = false; };
    const reset = () => setSplitRatio(0.5);
    el.addEventListener('mousedown', down);
    el.addEventListener('dblclick', reset);
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
    return () => {
      el.removeEventListener('mousedown', down);
      el.removeEventListener('dblclick', reset);
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
    };
  }, [isInDualPane]);

  const {
    activeWorktrees,
    linkedWorktreeByWorkspaceId,
    rootWorkspace,
    rootWorkspaceOptions,
    visibleWorkspaces,
  } = useMemo(() => {
    if (!snapshot) {
      return {
        activeWorktrees: [] as readonly WorktreeRecord[],
        linkedWorktreeByWorkspaceId: new Map<string, WorktreeRecord>(),
        rootWorkspace: undefined as WorkspaceRecord | undefined,
        rootWorkspaceOptions: [] as readonly WorkspaceRecord[],
        visibleWorkspaces: [] as readonly WorkspaceRecord[],
      };
    }

    const workspacesById = new Map(snapshot.workspaces.map((workspace) => [workspace.id, workspace] as const));
    const primaryWorkspaces = snapshot.workspaces.filter((workspace) => workspace.kind === "primary");
    const orphanWorkspaces = snapshot.workspaces.filter(
      (workspace) => workspace.kind === "worktree" && !workspacesById.has(workspace.rootWorkspaceId ?? ""),
    );
    const nextVisibleWorkspaces =
      primaryWorkspaces.length > 0 ? [...primaryWorkspaces, ...orphanWorkspaces] : snapshot.workspaces;
    const nextLinkedWorktreeByWorkspaceId = new Map(
      Object.values(snapshot.worktreesByWorkspace)
        .flat()
        .filter((worktree) => Boolean(worktree.linkedWorkspaceId))
        .map((worktree) => [worktree.linkedWorkspaceId as string, worktree] as const),
    );
    const nextRootWorkspaceId = resolveRepoWorkspaceId(snapshot.workspaces, selectedWorkspace?.id);
    const nextRootWorkspace =
      (nextRootWorkspaceId ? snapshot.workspaces.find((workspace) => workspace.id === nextRootWorkspaceId) : undefined)
      ?? selectedWorkspace;
    const nextRootWorkspaceOptions = [
        ...new Set(
          snapshot.workspaces.map(
            (workspace) => resolveRepoWorkspaceId(snapshot.workspaces, workspace.id) ?? workspace.id,
          ),
        ),
      ]
      .map((workspaceId) => snapshot.workspaces.find((workspace) => workspace.id === workspaceId))
      .filter((workspace): workspace is WorkspaceRecord => Boolean(workspace));

    return {
      activeWorktrees: nextRootWorkspace ? (snapshot.worktreesByWorkspace[nextRootWorkspace.id] ?? []) : [],
      linkedWorktreeByWorkspaceId: nextLinkedWorktreeByWorkspaceId,
      rootWorkspace: nextRootWorkspace,
      rootWorkspaceOptions: nextRootWorkspaceOptions,
      visibleWorkspaces: nextVisibleWorkspaces,
    };
  }, [selectedWorkspace, snapshot]);
  const selectedRuntime = selectedWorkspace ? snapshot?.runtimeByWorkspace[selectedWorkspace.id] : undefined;
  const selectedModelRuntime = snapshot ? getEffectiveModelRuntime(snapshot, selectedWorkspace) : undefined;
  const secondaryModelRuntime = snapshot ? getEffectiveModelRuntime(snapshot, secondaryWorkspace) : undefined;
  const selectedWorktree = selectedWorkspace ? linkedWorktreeByWorkspaceId.get(selectedWorkspace.id) : undefined;
  const secondaryWorktree = secondaryWorkspace ? linkedWorktreeByWorkspaceId.get(secondaryWorkspace.id) : undefined;
  const secondaryRootWorkspace = secondaryWorkspace && snapshot
    ? snapshot.workspaces.find(
        (w) => w.id === (resolveRepoWorkspaceId(snapshot.workspaces, secondaryWorkspace.id) ?? secondaryWorkspace.id),
      )
    : undefined;
  // Both paired sessions running at once is the moment the write-conflict caution
  // is relevant: the two sessions share one project directory, so concurrent
  // writes to the same files can race. Reads are always safe.
  const bothPanesRunning =
    isInDualPane &&
    selectedSession?.status === "running" &&
    secondarySession?.status === "running";
  const settingsWorkspace =
    (settingsWorkspaceId
      ? rootWorkspaceOptions.find((workspace) => workspace.id === settingsWorkspaceId)
      : undefined) ?? rootWorkspaceOptions[0] ?? GLOBAL_SETTINGS_WORKSPACE;
  const skillsWorkspace = skillsWorkspaceId
    ? rootWorkspaceOptions.find((workspace) => workspace.id === skillsWorkspaceId)
    : undefined;
  const extensionsWorkspace = extensionsWorkspaceId
    ? rootWorkspaceOptions.find((workspace) => workspace.id === extensionsWorkspaceId)
    : undefined;
  const settingsRuntime = settingsWorkspace ? snapshot?.runtimeByWorkspace[settingsWorkspace.id] : undefined;
  const settingsModelRuntime = snapshot ? getEffectiveModelRuntime(snapshot, settingsWorkspace) : undefined;
  const skillsRuntime = skillsWorkspace ? snapshot?.runtimeByWorkspace[skillsWorkspace.id] : undefined;
  const extensionsRuntime = extensionsWorkspace ? snapshot?.runtimeByWorkspace[extensionsWorkspace.id] : undefined;
  const extensionsCommandCompatibility = extensionsWorkspace
    ? (snapshot?.extensionCommandCompatibilityByWorkspace[extensionsWorkspace.id] ?? [])
    : [];
  const newThreadWorkspace =
    rootWorkspaceOptions.find((entry) => entry.id === newThreadRootWorkspaceId) ?? rootWorkspaceOptions[0];
  const newThreadRuntime = snapshot ? getEffectiveModelRuntime(snapshot, newThreadWorkspace) : undefined;
  const newThreadPiModelOptions = useMemo(() => buildModelOptions(newThreadRuntime), [newThreadRuntime]);
  const localNewThreadModel = useMemo(() => {
    const customModels = newThreadPiModelOptions.filter((model) => model.providerId.startsWith("custom-"));
    if (customModels.length === 0) return undefined;
    const gemini38 = customModels.find(
      (m) =>
        m.modelId.toLowerCase().includes("gemini-3.8") ||
        m.modelId.toLowerCase().includes("gemini 3.8") ||
        m.label.toLowerCase().includes("gemini-3.8") ||
        m.label.toLowerCase().includes("gemini 3.8"),
    );
    if (gemini38) return gemini38;
    const anyGemini = customModels.find(
      (m) => m.modelId.toLowerCase().includes("gemini") || m.label.toLowerCase().includes("gemini"),
    );
    return anyGemini ?? customModels[0];
  }, [newThreadPiModelOptions]);
  const newThreadDefaultEnabled = newThreadPiModelOptions.some(
    (m) => m.providerId === newThreadRuntime?.settings.defaultProvider && m.modelId === newThreadRuntime?.settings.defaultModelId,
  );
  const selectedDefaultEnabled = buildModelOptions(selectedModelRuntime).some(
    (m) => m.providerId === selectedModelRuntime?.settings.defaultProvider && m.modelId === selectedModelRuntime?.settings.defaultModelId,
  );
  const secondaryDefaultEnabled = buildModelOptions(secondaryModelRuntime).some(
    (m) => m.providerId === secondaryModelRuntime?.settings.defaultProvider && m.modelId === secondaryModelRuntime?.settings.defaultModelId,
  );
  const selectedPaneModelSelection = selectedSessionKey ? paneModelSelections[selectedSessionKey] : undefined;
  const secondaryPaneModelSelection = secondarySessionKey ? paneModelSelections[secondarySessionKey] : undefined;
  const resolvedSessionProvider =
    selectedPaneModelSelection?.provider ??
    selectedSession?.config?.provider ??
    (selectedDefaultEnabled ? selectedModelRuntime?.settings.defaultProvider : undefined);
  const resolvedSessionModelId =
    selectedPaneModelSelection?.modelId ??
    selectedSession?.config?.modelId ??
    (selectedDefaultEnabled ? selectedModelRuntime?.settings.defaultModelId : undefined);
  const resolvedSessionThinkingLevel =
    selectedPaneModelSelection?.thinkingLevel ??
    selectedSession?.config?.thinkingLevel ?? selectedModelRuntime?.settings.defaultThinkingLevel;
  const resolvedSecondaryProvider =
    secondaryPaneModelSelection?.provider ??
    secondarySession?.config?.provider ??
    (secondaryDefaultEnabled ? secondaryModelRuntime?.settings.defaultProvider : undefined);
  const resolvedSecondaryModelId =
    secondaryPaneModelSelection?.modelId ??
    secondarySession?.config?.modelId ??
    (secondaryDefaultEnabled ? secondaryModelRuntime?.settings.defaultModelId : undefined);
  const resolvedSecondaryThinkingLevel =
    secondaryPaneModelSelection?.thinkingLevel ??
    secondarySession?.config?.thinkingLevel ?? secondaryModelRuntime?.settings.defaultThinkingLevel;
  const activeFxSessionProvider = newThreadFxStatus?.activeProvider
    ? toFxRuntimeProvider(newThreadFxStatus.activeProvider)
    : undefined;
  const resolvedNewThreadProvider = newThreadBackend === "fx"
    ? newThreadFxProvider ?? activeFxSessionProvider ?? snapshot?.fxDefaultModel?.provider
    : newThreadProvider ?? localNewThreadModel?.providerId ?? (newThreadDefaultEnabled ? newThreadRuntime?.settings.defaultProvider : undefined);
  const resolvedNewThreadModelId = newThreadBackend === "fx"
    ? newThreadFxModelId ?? newThreadFxStatus?.model ?? snapshot?.fxDefaultModel?.modelId
    : newThreadModelId ?? localNewThreadModel?.modelId ?? (newThreadDefaultEnabled ? newThreadRuntime?.settings.defaultModelId : undefined);
  const isGeminiCustomModel = Boolean(
    localNewThreadModel &&
      (localNewThreadModel.modelId.toLowerCase().includes("gemini") ||
        localNewThreadModel.label.toLowerCase().includes("gemini")),
  );
  const resolvedNewThreadThinkingLevel = newThreadBackend === "fx"
    ? undefined
    : newThreadThinkingLevel ??
      (isGeminiCustomModel && !newThreadRuntime?.settings.defaultThinkingLevel
        ? "xhigh"
        : newThreadRuntime?.settings.defaultThinkingLevel ?? (isGeminiCustomModel ? "xhigh" : undefined));
  const selectedSessionModelOnboarding = deriveModelOnboardingState(selectedModelRuntime, {
    provider: resolvedSessionProvider,
    modelId: resolvedSessionModelId,
  });
  const secondarySessionModelOnboarding = deriveModelOnboardingState(secondaryModelRuntime, {
    provider: resolvedSecondaryProvider,
    modelId: resolvedSecondaryModelId,
  });
  const newThreadModelOnboarding = newThreadBackend === "fx"
    ? {
        hasSelectableModels: Boolean(resolvedNewThreadModelId),
        requiresModelSelection: false,
        unselectedModelLabel: "fx default",
        emptyModelTitle: "fx default",
        emptyModelDescription: "fx will use its configured default model.",
      }
    : deriveModelOnboardingState(newThreadRuntime, {
        provider: resolvedNewThreadProvider,
        modelId: resolvedNewThreadModelId,
      });
  const newThreadFxModelOptions = useMemo<readonly ComposerModelOption[]>(() => {
    if (newThreadBackend !== "fx") return [];
    const provider = newThreadFxStatus?.activeProvider
      ? toFxRuntimeProvider(newThreadFxStatus.activeProvider)
      : snapshot?.fxDefaultModel?.provider;
    const fxOptions = provider
      ? (newThreadFxStatus?.models ?? []).map((modelId) => ({
          value: modelId,
          label: `fx · ${modelId}`,
          description: `${provider} · fx native model`,
          providerId: provider,
          modelId,
        }))
      : [];
    return fxOptions;
  }, [newThreadBackend, newThreadFxStatus, snapshot?.fxDefaultModel?.provider]);
  useEffect(() => {
    if (!api || newThreadBackend !== "fx" || !newThreadWorkspace?.id) return;
    let active = true;
    void api.getFxAuthStatus(newThreadWorkspace.id)
      .then((status) => {
        if (active) setNewThreadFxStatus(status);
      })
      .catch((error) => {
        if (active) {
          setNewThreadComposerError(errorMessage(error));
        }
      });
    return () => {
      active = false;
    };
  }, [api, newThreadBackend, newThreadWorkspace?.id]);
  const [attachmentsClearedOnSubmit, setAttachmentsClearedOnSubmit] = useState(false);
  const composerAttachments = attachmentsClearedOnSubmit ? [] : (snapshot?.composerAttachments ?? []);
  const queuedComposerMessages = snapshot?.queuedComposerMessages ?? [];
  const editingQueuedMessageId = snapshot?.editingQueuedMessageId;
  const runningLabel = useRunningLabel(
    selectedSession?.status === "running" ? selectedSession.runningSince : undefined,
  );
  const isTerminalVisibleForSelectedThread = Boolean(selectedSessionKey) && openTerminalSessionKey === selectedSessionKey;
  const isTerminalTakeoverForSelectedThread = Boolean(selectedSessionKey) && takeoverTerminalSessionKey === selectedSessionKey;
  const activeTranscript =
    selectedTranscript &&
    selectedWorkspace &&
    selectedSession &&
    selectedTranscript.workspaceId === selectedWorkspace.id &&
    selectedTranscript.sessionId === selectedSession.id
      ? selectedTranscript.transcript
      : [];
  const isTranscriptLoading = Boolean(selectedSession) && activeTranscript.length === 0 &&
    (!selectedTranscript ||
    selectedTranscript.workspaceId !== selectedWorkspace?.id ||
    selectedTranscript.sessionId !== selectedSession?.id);
  const secondaryTranscriptMessages =
    secondaryTranscript &&
    secondaryTranscript.workspaceId === secondaryWorkspaceId &&
    secondaryTranscript.sessionId === secondarySessionId
      ? secondaryTranscript.transcript
      : [];
  const isSecondaryTranscriptLoading =
    Boolean(secondarySession) && secondaryTranscriptMessages.length === 0 &&
    (!secondaryTranscript ||
      secondaryTranscript.workspaceId !== secondaryWorkspaceId ||
      secondaryTranscript.sessionId !== secondarySessionId);
  const selectedSessionCommands = selectedSession ? (snapshot?.sessionCommandsBySession[selectedSessionKey] ?? []) : [];
  const selectedExtensionUi = selectedSession ? snapshot?.sessionExtensionUiBySession[selectedSessionKey] : undefined;
  const secondaryExtensionUi = secondarySession
    ? snapshot?.sessionExtensionUiBySession[secondarySessionKey]
    : undefined;
  const selectedWorkspaceCommandCompatibility = selectedWorkspace
    ? (snapshot?.extensionCommandCompatibilityByWorkspace[selectedWorkspace.id] ?? [])
    : [];
  useEffect(() => {
    if (snapshot && snapshot.workspaces.length === 0) {
      setOpenTerminalSessionKey("");
      setTakeoverTerminalSessionKey("");
    }
  }, [snapshot]);
  useEffect(() => {
    setOpenTerminalSessionKey("");
    setTakeoverTerminalSessionKey("");
  }, [selectedSessionKey]);
  const selectedExtensionDock = useMemo(() => buildExtensionDockModel(selectedExtensionUi), [selectedExtensionUi]);
  const displayedSessionTitle = selectedExtensionUi?.title ?? selectedSession?.title ?? "";
  const activeExtensionDialog = selectedExtensionUi?.pendingDialogs[0];
  const activeSecondaryExtensionDialog = secondaryExtensionUi?.pendingDialogs[0];
  const isSelectedExtensionDockExpanded = dockExpandedBySession[selectedSessionKey] ?? false;
  const persistedComposerDraft = snapshot?.composerDraft ?? "";
  const threadGroups = useMemo(
    () => (snapshot ? buildThreadGroups(snapshot) : []),
    [snapshot?.workspaces, snapshot?.worktreesByWorkspace, snapshot?.workspaceOrder],
  );
  const focusComposer = () => {
    window.requestAnimationFrame(() => {
      composerRef.current?.focus();
    });
  };
  const toggleTerminal = useCallback(() => {
    if (!selectedSessionKey) {
      return;
    }
    if (openTerminalSessionKey === selectedSessionKey) {
      setOpenTerminalSessionKey("");
      setTakeoverTerminalSessionKey("");
      return;
    }
    setOpenTerminalSessionKey(selectedSessionKey);
  }, [openTerminalSessionKey, selectedSessionKey]);
  const focusNewThreadComposer = () => {
    window.requestAnimationFrame(() => {
      newThreadComposerRef.current?.focus();
    });
  };
  const resetExactBottomRestoreState = (nextSessionKey: string | null = null) => {
    exactBottomRestoreSessionKeyRef.current = nextSessionKey;
    deferredPinnedBottomAlignmentRef.current = false;
    pendingPinnedBottomBehaviorRef.current = "auto";
  };
  const updateNewThreadPrompt = useCallback((value: SetStateAction<string>) => {
    setNewThreadComposerError(undefined);
    setNewThreadPrompt(value);
  }, []);
  const scrollTimelineToBottom = useCallback(
    (behavior: ScrollBehavior = "auto") => {
    const pane = timelinePaneRef.current;
    if (!pane) {
      return;
    }

    const align = (remainingChecks: number) => {
      if (behavior === "auto") {
        pane.scrollTop = pane.scrollHeight;
      } else {
        pane.scrollTo({ top: pane.scrollHeight, behavior });
      }
      pinnedToBottomRef.current = true;
      lastTimelineScrollTopBySessionRef.current.set(selectedSessionKey, pane.scrollTop);
      lastTimelinePinnedBySessionRef.current.set(selectedSessionKey, true);
      setShowJumpToLatest(false);

      if (remainingChecks <= 0) {
        return;
      }

      window.requestAnimationFrame(() => {
        const remaining = pane.scrollHeight - pane.scrollTop - pane.clientHeight;
        if (remaining > 1 || remainingChecks > 1) {
          align(remainingChecks - 1);
        }
      });
    };

    align(6);
  },
    [selectedSessionKey],
  );

  const requestPinnedBottomAlignment = useCallback(
    (behavior: ScrollBehavior = "auto",
    options?: { readonly preferExactRestore?: boolean }) => {
    if (exactBottomRestoreSessionKeyRef.current === selectedSessionKey && selectedSessionKey) {
      pendingPinnedBottomBehaviorRef.current = behavior;
      deferredPinnedBottomAlignmentRef.current = true;
      return;
    }

    if (options?.preferExactRestore && selectedSessionKey && activeTranscript.length > VIRTUALIZATION_THRESHOLD) {
      exactBottomRestoreSessionKeyRef.current = selectedSessionKey;
      pendingPinnedBottomBehaviorRef.current = behavior;
      preserveBottomOnNextPaneResizeRef.current = true;
      setDisableTimelineVirtualization(true);
      return;
    }

    scrollTimelineToBottom(behavior);
  }, [activeTranscript.length, scrollTimelineToBottom, selectedSessionKey],
  );

  const finalizeTimelineVirtualizationDisable = useCallback(() => {
    const pane = timelinePaneRef.current;
    const restoreSessionKey = exactBottomRestoreSessionKeyRef.current;
    if (!pane || snapshot?.activeView !== "threads") {
      resetExactBottomRestoreState();
      setDisableTimelineVirtualization(false);
      return;
    }

    if (restoreSessionKey !== selectedSessionKey || !restoreSessionKey) {
      setDisableTimelineVirtualization(false);
      return;
    }

    const shouldRestoreBottom =
      pinnedToBottomRef.current || preserveBottomOnNextPaneResizeRef.current || deferredPinnedBottomAlignmentRef.current;
    if (!shouldRestoreBottom) {
      resetExactBottomRestoreState();
      setDisableTimelineVirtualization(false);
      return;
    }

    const finishRestore = (remainingChecks: number, stableChecks: number) => {
      window.requestAnimationFrame(() => {
        if (timelinePaneRef.current !== pane || exactBottomRestoreSessionKeyRef.current !== restoreSessionKey) {
          return;
        }

        if (pinnedToBottomRef.current || preserveBottomOnNextPaneResizeRef.current) {
          scrollTimelineToBottom();
        }

        const remaining = pane.scrollHeight - pane.scrollTop - pane.clientHeight;
        const nextStableChecks = remaining <= 16 ? stableChecks + 1 : 0;
        if (remainingChecks <= 1 || nextStableChecks >= 2) {
          const shouldApplyDeferredAlignment = deferredPinnedBottomAlignmentRef.current;
          resetExactBottomRestoreState();
          if (shouldApplyDeferredAlignment) {
            scrollTimelineToBottom();
          }
          preserveBottomOnNextPaneResizeRef.current = false;
          return;
        }

        finishRestore(remainingChecks - 1, nextStableChecks);
      });
    };

    if (pinnedToBottomRef.current || preserveBottomOnNextPaneResizeRef.current) {
      scrollTimelineToBottom();
    }

    window.requestAnimationFrame(() => {
      if (timelinePaneRef.current !== pane || exactBottomRestoreSessionKeyRef.current !== restoreSessionKey) {
        return;
      }
      setDisableTimelineVirtualization(false);
      scrollTimelineToBottom(pendingPinnedBottomBehaviorRef.current);
      pendingPinnedBottomBehaviorRef.current = "auto";
      finishRestore(6, 0);
    });
  }, [scrollTimelineToBottom, selectedSessionKey, snapshot?.activeView]);

  const setTimelinePaneElement = useCallback(
    (node: HTMLDivElement | null) => {
    timelinePaneRef.current = node;
    if (!node) {
      return;
    }

    setTimelinePaneMountVersion((current) => current + 1);

    const savedPinned = lastTimelinePinnedBySessionRef.current.get(selectedSessionKey);
    const savedScrollTop = lastTimelineScrollTopBySessionRef.current.get(selectedSessionKey);

    if (!selectedSessionKey || snapshot?.activeView !== "threads") {
      setDisableTimelineVirtualization(false);
      return;
    }

    const shouldRestoreBottom = (savedPinned ?? pinnedToBottomRef.current) || preserveBottomOnNextPaneResizeRef.current;
    if (shouldRestoreBottom) {
      preserveBottomOnNextPaneResizeRef.current = true;
      node.scrollTop = node.scrollHeight;
      window.requestAnimationFrame(() => {
        if (timelinePaneRef.current !== node) {
          return;
        }
        if (pinnedToBottomRef.current || preserveBottomOnNextPaneResizeRef.current) {
          requestPinnedBottomAlignment("auto", { preferExactRestore: true });
        }
      });
      return;
    }

    if (savedScrollTop == null) {
      setDisableTimelineVirtualization(false);
      return;
    }

    node.scrollTop = savedScrollTop;
    pinnedToBottomRef.current = false;
    resetExactBottomRestoreState();
    lastTimelinePinnedBySessionRef.current.set(selectedSessionKey, false);
    window.requestAnimationFrame(() => {
      if (timelinePaneRef.current !== node) {
        return;
      }
      setDisableTimelineVirtualization(false);
    });
  }, [scrollTimelineToBottom, selectedSessionKey, snapshot?.activeView],
  );

  const schedulePinnedBottomRealignment = useCallback(
    (delayFrames = 0) => {
    const waitForFrames = (remainingFrames: number) => {
      window.requestAnimationFrame(() => {
        if (remainingFrames > 0) {
          waitForFrames(remainingFrames - 1);
          return;
        }
        requestPinnedBottomAlignment("auto", { preferExactRestore: true });
        window.requestAnimationFrame(() => {
          preserveBottomOnNextPaneResizeRef.current = false;
          if (pinnedToBottomRef.current) {
            requestPinnedBottomAlignment("auto", { preferExactRestore: true });
          }
        });
      });
    };

    waitForFrames(delayFrames);
  },
    [requestPinnedBottomAlignment],
  );

  const handleViewFileInDiff = useCallback((path: string) => {
    setShowDiffPanel(true);
    setDiffFileRequest({ path, nonce: Date.now() });
  }, []);

  const handlePreviewFile = useCallback((workspaceId: string, rawPath: string) => {
    // Parse optional line anchor e.g. "docs/plan.md:42" -> path: "docs/plan.md", line: 42
    const match = rawPath.match(/^(.+?):(\d+)(?::\d+)?$/);
    const path = match ? match[1]! : rawPath;
    const line = match ? parseInt(match[2]!, 10) : undefined;
    setFilePreviewModal({
      workspaceId,
      path,
      line,
    });
  }, []);

  const handlePreviewSelectedWorkspaceFile = useCallback(
    (rawPath: string) => {
      if (selectedWorkspace?.id) {
        handlePreviewFile(selectedWorkspace.id, rawPath);
      }
    },
    [handlePreviewFile, selectedWorkspace?.id],
  );

  const handlePreviewSecondaryWorkspaceFile = useCallback(
    (rawPath: string) => {
      if (secondaryWorkspace?.id) {
        handlePreviewFile(secondaryWorkspace.id, rawPath);
      }
    },
    [handlePreviewFile, secondaryWorkspace?.id],
  );

  const codeRunContext: CodeRunContext | undefined = useMemo(
    () => (selectedWorkspace?.path && api ? { workspacePath: selectedWorkspace.path, api } : undefined),
    [selectedWorkspace?.path, api],
  );

  const secondaryCodeRunContext: CodeRunContext | undefined = useMemo(
    () => (secondaryWorkspace?.path && api ? { workspacePath: secondaryWorkspace.path, api } : undefined),
    [secondaryWorkspace?.path, api],
  );

  const selectedSessionRef = useRef(selectedSession);
  selectedSessionRef.current = selectedSession;

  const handleRerunMessage = useCallback(
    (text: string) => {
      const session = selectedSessionRef.current;
      if (!session || session.status === "running" || !text.trim() || !api) return;
      void updateSnapshot(api, setSnapshot, () => api.submitComposer(text));
    },
    [api, setSnapshot],
  );

  const handleEditMessage = useCallback(
    (text: string) => {
      setComposerDraft(text);
      setTimeout(() => composerRef.current?.focus(), 0);
    },
    [setComposerDraft],
  );

  const handleEnhanceMessage = useCallback(
    (text: string) => {
      const enhanced = `請優化以下 prompt，使其更清晰、具體、便於 AI 深度推理，保留原意但補充必要背景和預期輸出格式：\n\n${text}`;
      setComposerDraft(enhanced);
      setTimeout(() => composerRef.current?.focus(), 0);
    },
    [setComposerDraft],
  );

  const jumpToLatest = useCallback(() => {
    requestPinnedBottomAlignment("smooth", { preferExactRestore: true });
  }, [requestPinnedBottomAlignment]);

  const toggleDiffPanel = useCallback(() => {
    const pane = timelinePaneRef.current;
    const shouldPreserveBottom = pane ? isNearBottom(pane) || pinnedToBottomRef.current : pinnedToBottomRef.current;
    if (shouldPreserveBottom) {
      preserveBottomOnNextPaneResizeRef.current = true;
    }

    const nextVisible = !showDiffPanel;
    setShowDiffPanel(nextVisible);

    if (!shouldPreserveBottom) {
      return;
    }

    schedulePinnedBottomRealignment(3);
  }, [schedulePinnedBottomRealignment, showDiffPanel]);

  const openSettings = (workspaceId?: string, section?: SettingsSection) => {
    if (!api) {
      return;
    }
    const nextWorkspaceId =
      workspaceId && rootWorkspaceOptions.some((workspace) => workspace.id === workspaceId)
        ? workspaceId
        : settingsWorkspace?.id || rootWorkspaceOptions[0]?.id || GLOBAL_SETTINGS_WORKSPACE_ID;
    setSettingsWorkspaceId(nextWorkspaceId);
    if (section) {
      setSettingsSection(section);
    }
    void updateSnapshot(api, setSnapshot, () => api.setActiveView("settings"));
  };

  const closeTreeModal = useCallback(() => {
    setTreeModalState((current) =>
      current.submitting
        ? current
        : {
            open: false,
            loading: false,
            submitting: false,
          },
    );
    focusComposer();
  }, []);

  const openTreeModal = useCallback(() => {
    if (!api || !selectedWorkspace || !selectedSession) {
      return;
    }

    setTreeModalState({
      open: true,
      loading: true,
      submitting: false,
    });
    setComposerDraft("");

    void api
      .getSessionTree({
        workspaceId: selectedWorkspace.id,
        sessionId: selectedSession.id,
      })
      .then((tree) => {
        setTreeModalState({
          open: true,
          loading: false,
          submitting: false,
          tree,
        });
      })
      .catch((error) => {
        setTreeModalState({
          open: true,
          loading: false,
          submitting: false,
          error: errorMessage(error),
        });
      });
  }, [api, selectedSession, selectedWorkspace]);

  const navigateTreeSelection = useCallback(
    (
      targetId: string, options?: { readonly summarize?: boolean; readonly customInstructions?: string;
      },
    ) => {
      if (!api || !selectedWorkspace || !selectedSession) {
        return;
      }

      setTreeModalState((current) => ({ ...current, submitting: true, error: undefined }));
      void api
        .navigateSessionTree(
          {
            workspaceId: selectedWorkspace.id,
            sessionId: selectedSession.id,
          },
          targetId,
          options,
        )
        .then(({ state, result }) => {
          setSnapshot(state);
          setTreeModalState({
            open: false,
            loading: false,
            submitting: false,
          });
          setComposerDraft((current) =>
            !current.trim() && result.editorText ? result.editorText : state.composerDraft,
          );
          focusComposer();
        })
        .catch((error) => {
          setTreeModalState((current) => ({
            ...current,
            submitting: false,
            error: errorMessage(error),
          }));
        });
    },
    [api, selectedSession, selectedWorkspace],
  );

  const slashMenu = useSlashMenu({
    composerDraft,
    setComposerDraft,
    selectedRuntime,
    selectedModelRuntime,
    sessionCommands: selectedSessionCommands,
    commandCompatibility: selectedWorkspaceCommandCompatibility,
    selectedSessionKey,
    selectedSession,
    selectedWorkspace,
    isRunning: selectedSession?.status === "running",
    api,
    setSnapshot,
    focusComposer,
    openSettings,
    updateSnapshot,
    allowTreeCommand: true,
    onRunTreeCommand: openTreeModal,
  });

  const mentionMenu = useMentionMenu({
    composerDraft,
    setComposerDraft,
    composerRef,
    workspaceId: selectedWorkspace?.id,
    api,
  });

  const newThreadSlashMenu = useSlashMenu({
    composerDraft: newThreadPrompt,
    setComposerDraft: updateNewThreadPrompt,
    selectedRuntime: newThreadRuntime,
    selectedModelRuntime: newThreadRuntime,
    sessionCommands: [],
    commandCompatibility: [],
    selectedSessionKey: `new-thread:${newThreadWorkspace?.id ?? ""}`,
    selectedSession: undefined,
    selectedWorkspace: newThreadWorkspace,
    isRunning: false,
    api,
    setSnapshot,
    focusComposer: focusNewThreadComposer,
    openSettings,
    updateSnapshot,
    allowTreeCommand: false,
    immediateCommandMode: "prefill",
    onSelectModelOption: (provider, modelId) => {
      setNewThreadProvider(provider);
      setNewThreadModelId(modelId);
    },
    onSelectThinkingOption: setNewThreadThinkingLevel,
    onSelectLoginProvider: (providerId) => {
      if (!api || !newThreadWorkspace) {
        return;
      }
      void updateSnapshot(api, setSnapshot, () => api.loginProvider(newThreadWorkspace.id, providerId));
    },
    onSelectLogoutProvider: (providerId) => {
      if (!api || !newThreadWorkspace) {
        return;
      }
      void updateSnapshot(api, setSnapshot, () => api.logoutProvider(newThreadWorkspace.id, providerId));
    },
  });

  const newThreadMentionMenu = useMentionMenu({
    composerDraft: newThreadPrompt,
    setComposerDraft: setNewThreadPrompt,
    composerRef: newThreadComposerRef,
    workspaceId: newThreadWorkspace?.id,
    api,
  });

  const wsMenu = useWorkspaceMenu({
    api,
    setSnapshot,
    snapshot,
    updateSnapshot,
  });

  useEffect(() => {
    if (!snapshot) {
      return;
    }

    if (hydratedComposerSessionKeyRef.current !== selectedSessionKey) {
      hydratedComposerSessionKeyRef.current = selectedSessionKey;
      handledComposerSyncNonceRef.current = snapshot.composerDraftSyncNonce;
      const savedSecondaryDraft = secondaryDrafts[selectedSessionKey];
      setComposerDraft(savedSecondaryDraft ?? snapshot.composerDraft);
      if (savedSecondaryDraft !== undefined) {
        setSecondaryDrafts((current) => {
          const next = { ...current };
          delete next[selectedSessionKey];
          return next;
        });
      }
      return;
    }

    if (snapshot.composerDraftSyncNonce === handledComposerSyncNonceRef.current) {
      return;
    }

    handledComposerSyncNonceRef.current = snapshot.composerDraftSyncNonce;
    if (snapshot.composerDraftSyncSource === "persist" || snapshot.composerDraftSyncSource === "state") {
      return;
    }

    setComposerDraft(snapshot.composerDraft);
  }, [
    selectedSessionKey,
    snapshot?.composerDraft,
    snapshot?.composerDraftSyncNonce,
    snapshot?.composerDraftSyncSource,
    secondaryDrafts,
  ]);

  useEffect(() => {
    const sessionExtensionUiBySession = snapshot?.sessionExtensionUiBySession;
    if (!sessionExtensionUiBySession) {
      setDockExpandedBySession((current) => (Object.keys(current).length > 0 ? {} : current));
      return;
    }

    setDockExpandedBySession((current) => {
      let next: Record<string, boolean> | undefined;
      for (const [sessionKey, expanded] of Object.entries(current)) {
        if (!expanded && sessionExtensionUiBySession[sessionKey]) {
          continue;
        }
        if (hasExtensionDockContent(sessionExtensionUiBySession[sessionKey])) {
          continue;
        }
        if (!next) {
          next = { ...current };
        }
        delete next[sessionKey];
      }
      return next ?? current;
    });
  }, [snapshot?.sessionExtensionUiBySession]);

  useEffect(() => {
    if (rootWorkspaceOptions.length === 0) {
      setSettingsWorkspaceId(GLOBAL_SETTINGS_WORKSPACE_ID);
      setSkillsWorkspaceId("");
      setExtensionsWorkspaceId("");
      setPendingNewThreadWorkspaceId("");
      setNewThreadRootWorkspaceId("");
      setNewThreadEnvironment("local");
      setNewThreadBackend(DEFAULT_NEW_THREAD_BACKEND);
      setNewThreadAttachments([]);
      return;
    }
    setSettingsWorkspaceId((current) =>
      rootWorkspaceOptions.some((workspace) => workspace.id === current) ? current : rootWorkspaceOptions[0]?.id || GLOBAL_SETTINGS_WORKSPACE_ID,
    );
    setSkillsWorkspaceId((current) =>
      rootWorkspaceOptions.some((workspace) => workspace.id === current) ? current : current || rootWorkspaceOptions[0]?.id || "",
    );
    setExtensionsWorkspaceId((current) =>
      rootWorkspaceOptions.some((workspace) => workspace.id === current) ? current : current || rootWorkspaceOptions[0]?.id || "",
    );
    setNewThreadRootWorkspaceId((current) =>
      rootWorkspaceOptions.some((workspace) => workspace.id === current) ? current : current || rootWorkspaceOptions[0]?.id || "",
    );
  }, [rootWorkspaceOptions]);

  useEffect(() => {
    if (!snapshot || !pendingNewThreadWorkspaceId) {
      return;
    }
    const nextRootWorkspaceId = resolveRepoWorkspaceId(snapshot.workspaces, pendingNewThreadWorkspaceId);
    if (!nextRootWorkspaceId || !rootWorkspaceOptions.some((workspace) => workspace.id === nextRootWorkspaceId)) {
      return;
    }
    setNewThreadRootWorkspaceId(nextRootWorkspaceId);
    setPendingNewThreadWorkspaceId("");
  }, [pendingNewThreadWorkspaceId, rootWorkspaceOptions, snapshot]);

  const resetNewThreadSurface = (workspaceId?: string) => {
    const nextWorkspaceId =
      (workspaceId &&
        (rootWorkspaceOptions.find((workspace) => workspace.id === workspaceId)?.id ||
        (snapshot ? resolveRepoWorkspaceId(snapshot.workspaces, workspaceId) : undefined) ||
        workspaceId)) ||
      rootWorkspace?.id ||
      visibleWorkspaces[0]?.id ||
      "";
    if (nextWorkspaceId) {
      setNewThreadRootWorkspaceId(nextWorkspaceId);
    }
    setNewThreadEnvironment("local");
    setNewThreadBackend(DEFAULT_NEW_THREAD_BACKEND);
    setNewThreadPrompt("");
    setNewThreadAttachments([]);
    setNewThreadProvider(undefined);
    setNewThreadModelId(undefined);
    setNewThreadFxProvider(undefined);
    setNewThreadFxModelId(undefined);
    setNewThreadFxStatus(undefined);
    setNewThreadThinkingLevel(undefined);
    setNewThreadComposerError(undefined);
  };

  const primarySidebarToggleVisible = canTogglePrimarySidebar(snapshot?.activeView);
  const handleTogglePrimarySidebar = useCallback(() => {
    const sidebarState = sidebarToggleStateRef.current;
    const sidebarApi = sidebarState.api;
    if (!sidebarApi || !canTogglePrimarySidebar(sidebarState.activeView)) {
      return false;
    }
    void updateSnapshot(sidebarApi, setSnapshot, () => sidebarApi.setSidebarCollapsed(!sidebarState.sidebarCollapsed));
    return true;
  }, []);
  const sidebarToggleShortcutLabel = api ? getDesktopShortcutLabel(api.platform, "B") : "";

  useEffect(() => {
    const handleCommand = (command: PiDesktopCommand): boolean => {
      if (command === desktopCommands.openSettings) {
        openSettings(selectedWorkspace?.rootWorkspaceId ?? selectedWorkspace?.id);
        return true;
      } else if (command === desktopCommands.openNewThread) {
        openNewThreadSurface(selectedWorkspace?.rootWorkspaceId ?? selectedWorkspace?.id);
        return true;
      } else if (command === desktopCommands.openConnectPhone) {
        openConnectPhone();
        return true;
      } else if (command === desktopCommands.toggleTerminal) {
        toggleTerminal();
        return true;
      } else if (command === desktopCommands.toggleSidebar) {
        return handleTogglePrimarySidebar();
      } else if (command === desktopCommands.closeActiveSession) {
        if (!api || sidebarToggleStateRef.current.activeView !== "threads") {
          return false;
        }

        const closeSecondary =
          isInDualPane && activePaneIndex === 1 && secondaryWorkspaceId && secondarySessionId;
        const target = closeSecondary
          ? { workspaceId: secondaryWorkspaceId, sessionId: secondarySessionId }
          : selectedWorkspace && selectedSession
            ? { workspaceId: selectedWorkspace.id, sessionId: selectedSession.id }
            : undefined;
        if (!target) {
          return false;
        }

        if (isInDualPane) {
          setDualPaneEnabled(false);
          clearSecondary();
        }
        setActivePaneIndex(0);
        void updateSnapshot(api, setSnapshot, () => api.archiveSession(target, { includePaired: false }));
        return true;
      } else if (command === desktopCommands.toggleDualPane) {
        // Toggle the auto-paired second column on/off (global preference). The
        // auto-pick effect fills or clears the secondary pane accordingly.
        if (sidebarToggleStateRef.current.activeView !== "threads") return false;
        setDualPaneEnabled((value) => !value);
        return true;
      }
      return false;
    };

    const removeCommandListener = window.piApp?.onCommand?.(handleCommand);
    const removeWorkspacePickedListener = window.piApp?.onWorkspacePicked?.((workspaceId) => {
      setPendingNewThreadWorkspaceId(workspaceId);
      resetNewThreadSurface(workspaceId);
    });
    const removeClipboardImageListener = window.piApp?.onClipboardImagePasted?.(handlePastedClipboardImage);
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (isEventInsideTerminal(event)) {
        const command = getDesktopCommandFromShortcut({
          modifier: event.metaKey || event.ctrlKey,
          shift: event.shiftKey,
          key: event.key,
          code: event.code,
        });
        if (command === desktopCommands.toggleTerminal) {
          event.preventDefault();
          handleCommand(command);
        }
        return;
      }
      // Esc leaves the full-screen Settings / Connect Phone views and returns to
      // the main app surface. Uses the live ref so the captured view is never stale.
      // Cmd/Ctrl+D (toggle dual-pane) is handled via the main before-input-event
      // command path (desktopCommands.toggleDualPane), like every other app
      // shortcut, so the physical keystroke is captured reliably.
      if ((event.metaKey || event.ctrlKey) && !event.shiftKey) {
        if ((event.key === "[" || event.code === "BracketLeft") && secondarySessionId && activePaneIndex === 1)
          { event.preventDefault(); setActivePaneIndex(0); return; }
        if ((event.key === "]" || event.code === "BracketRight") && secondarySessionId && activePaneIndex === 0)
          { event.preventDefault(); setActivePaneIndex(1); return; }
      }
      if (event.key === "Escape" && !event.metaKey && !event.ctrlKey && !event.altKey) {
        const currentView = sidebarToggleStateRef.current.activeView;
        if (currentView === "settings" || currentView === "connect-phone") {
          event.preventDefault();
          setActiveView("threads");
          return;
        }
      }
      // Cmd+F toggles thread search
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "f" && !event.shiftKey) {
        event.preventDefault();
        if (threadSearch.isOpen) {
          threadSearch.close();
        } else {
          threadSearch.open();
        }
        return;
      }
      // Cmd+Shift+D toggles diff panel (Cmd+D is now dual-pane).
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "d" && event.shiftKey) {
        event.preventDefault();
        toggleDiffPanel();
        return;
      }
      // Cmd+Tab / Ctrl+Tab : next session, Ctrl+Shift+Tab : prev session
      if ((event.metaKey || event.ctrlKey) && (event.key === "Tab" || event.code === "Tab") && snapshot) {
        event.preventDefault();
        const visibleThreads = getVisibleThreadNavigationEntries(
          threadGroups,
          wsMenu.collapsedWorkspaces,
        );
        if (visibleThreads.length <= 1) return;
        const currentIdx = visibleThreads.findIndex(
          (entry) => entry.workspaceId === selectedWorkspace?.id && entry.session.id === selectedSession?.id,
        );
        const nextIdx = event.shiftKey
          ? currentIdx <= 0 ? visibleThreads.length - 1 : currentIdx - 1
          : currentIdx >= visibleThreads.length - 1 || currentIdx === -1 ? 0 : currentIdx + 1;
        if (!api) return;
        const nextThread = visibleThreads[nextIdx];
        if (!nextThread) return;
        void updateSnapshot(api, setSnapshot, () => api.selectSession({
          workspaceId: nextThread.workspaceId,
          sessionId: nextThread.session.id,
        }));
        return;
      }
      // Cmd+Enter / Ctrl+Enter: retry last message when session is idle and not inside a form input
      if (
        (event.metaKey || event.ctrlKey) &&
        (event.key === "Enter" || event.code === "Enter" || event.code === "NumpadEnter") &&
        !event.shiftKey &&
        selectedSession &&
        selectedSession.status !== "running"
      ) {
        const activeEl = document.activeElement;
        const isOtherInput =
          activeEl instanceof HTMLInputElement ||
          (activeEl instanceof HTMLTextAreaElement && activeEl !== composerRef.current);
        if (!isOtherInput) {
          event.preventDefault();
          retryLastMessage();
          return;
        }
      }
      const command = getDesktopCommandFromShortcut({
        modifier: event.metaKey || event.ctrlKey,
        shift: event.shiftKey,
        key: event.key,
        code: event.code,
      });
      if (command && handleCommand(command)) {
        event.preventDefault();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      removeCommandListener?.();
      removeWorkspacePickedListener?.();
      removeClipboardImageListener?.();
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [
    selectedWorkspace?.id,
    selectedWorkspace?.rootWorkspaceId,
    threadSearch,
    api,
    toggleDiffPanel,
    toggleTerminal,
    handleTogglePrimarySidebar,
    isInDualPane,
    selectedSession,
    selectedWorkspace,
    secondarySessionId,
    secondaryWorkspaceId,
    activePaneIndex,
    clearSecondary,
  ]);

  useLayoutEffect(() => {
    setShowJumpToLatest(false);
    lastTranscriptMarkerRef.current = "";
    pinnedToBottomRef.current = true;
    previousTimelinePaneSizeRef.current = null;
    preserveBottomOnNextPaneResizeRef.current = false;
    resetExactBottomRestoreState(selectedSessionKey || null);
    setDisableTimelineVirtualization(Boolean(selectedSessionKey));
    // Jump directly to bottom when entering a session — no animation
    pinnedToBottomRef.current = true;
  }, [selectedSessionKey]);

  useLayoutEffect(() => {
    const previousLayout = previousDualPaneLayoutRef.current;
    previousDualPaneLayoutRef.current = isInDualPane;
    if (previousLayout === isInDualPane || !selectedSessionKey || activeTranscript.length <= VIRTUALIZATION_THRESHOLD) {
      return;
    }

    // Switching between one and two panes remounts the primary timeline at a new
    // width. Render every row before that layout reaches the screen so estimated
    // virtual-row heights cannot visibly reshuffle the left transcript.
    resetExactBottomRestoreState(selectedSessionKey);
    setDisableTimelineVirtualization(true);
  }, [activeTranscript.length, isInDualPane, selectedSessionKey]);

  useLayoutEffect(() => {
    if (snapshot?.activeView !== "threads" || !selectedSession || activeTranscript.length === 0) {
      return;
    }
    if (exactBottomRestoreSessionKeyRef.current !== selectedSessionKey) {
      return;
    }
    if (!pinnedToBottomRef.current && !preserveBottomOnNextPaneResizeRef.current) {
      return;
    }

    scrollTimelineToBottom();
  }, [
    activeTranscript,
    disableTimelineVirtualization,
    scrollTimelineToBottom,
    selectedSession,
    selectedSessionKey,
    snapshot?.activeView,
  ]);

  useEffect(() => {
    setTreeModalState((current) =>
      current.open
        ? {
            open: false,
            loading: false,
            submitting: false,
          }
        : current,
    );
  }, [selectedSessionKey, snapshot?.activeView]);

  useEffect(() => {
    if (!snapshot) {
      return;
    }

    if (snapshot.activeView === "new-thread" && previousActiveViewRef.current !== "new-thread") {
      const nextRootWorkspaceId = resolveRepoWorkspaceId(snapshot.workspaces, selectedWorkspace?.id);
      if (nextRootWorkspaceId) {
        setNewThreadRootWorkspaceId(nextRootWorkspaceId);
      }
    }

    if (snapshot.activeView !== "threads") {
      previousTimelinePaneSizeRef.current = null;
      resetExactBottomRestoreState();
    }

    if (snapshot.activeView === "threads" &&
      previousActiveViewRef.current !== "threads" && selectedSession) {
      focusComposer();
      if (pinnedToBottomRef.current || preserveBottomOnNextPaneResizeRef.current) {
        preserveBottomOnNextPaneResizeRef.current = true;
        schedulePinnedBottomRealignment(1);
      }
    }

    previousActiveViewRef.current = snapshot.activeView;
  }, [schedulePinnedBottomRealignment, selectedSession, selectedWorkspace?.id, snapshot]);

  useEffect(() => {
    if (!api || composerDraft === persistedComposerDraft) {
      return undefined;
    }

    const timeout = window.setTimeout(() => {
      void api.updateComposerDraft(composerDraft);
    }, 350);

    return () => {
      window.clearTimeout(timeout);
    };
  }, [api, composerDraft, persistedComposerDraft, setSnapshot]);

  useLayoutEffect(() => {
    const composer = composerRef.current;
    if (!composer) {
      return undefined;
    }

    const pane = timelinePaneRef.current;
    const previousHeight = composer.getBoundingClientRect().height;
    const shouldPreserveBottom = pane
      ? isNearBottom(pane) || pinnedToBottomRef.current || preserveBottomOnNextPaneResizeRef.current
      : pinnedToBottomRef.current || preserveBottomOnNextPaneResizeRef.current;

    composer.style.height = "0px";
    composer.style.height = `${Math.min(composer.scrollHeight, 220)}px`;

    const nextHeight = composer.getBoundingClientRect().height;
    if (Math.abs(nextHeight - previousHeight) >= 1 && shouldPreserveBottom) {
      preserveBottomOnNextPaneResizeRef.current = true;
      requestPinnedBottomAlignment("auto", { preferExactRestore: true });
      window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
          preserveBottomOnNextPaneResizeRef.current = false;
          if (pinnedToBottomRef.current) {
            requestPinnedBottomAlignment("auto", { preferExactRestore: true });
          }
        });
      });
    }
  }, [composerDraft, requestPinnedBottomAlignment]);

  useLayoutEffect(() => {
    if (snapshot?.activeView !== "threads" || !selectedSession) {
      return undefined;
    }

    return () => {
      const pane = timelinePaneRef.current;
      if (!pane) {
        return;
      }
      lastTimelineScrollTopBySessionRef.current.set(selectedSessionKey, pane.scrollTop);
      lastTimelinePinnedBySessionRef.current.set(selectedSessionKey, isNearBottom(pane));
    };
  }, [selectedSession, selectedSessionKey, snapshot?.activeView]);

  useLayoutEffect(() => {
    const pane = timelinePaneRef.current;
    if (!pane || !selectedSession || snapshot?.activeView !== "threads") {
      previousTimelinePaneSizeRef.current = null;
      return undefined;
    }

    const stickToBottomAfterLayoutChange = () => {
      preserveBottomOnNextPaneResizeRef.current = false;
      pinnedToBottomRef.current = true;
      window.requestAnimationFrame(() => {
        requestPinnedBottomAlignment("auto", { preferExactRestore: true });
        window.requestAnimationFrame(() => {
          if (pinnedToBottomRef.current) {
            requestPinnedBottomAlignment("auto", { preferExactRestore: true });
          }
        });
      });
    };

    const updateMeasuredSize = (nextSize: { width: number; height: number }) => {
      const previousSize = previousTimelinePaneSizeRef.current;
      previousTimelinePaneSizeRef.current = nextSize;
      const shouldStickToBottom = preserveBottomOnNextPaneResizeRef.current || pinnedToBottomRef.current;
      const widthChanged = previousSize ? Math.abs(nextSize.width - previousSize.width) >= 1 : false;
      const heightChanged = previousSize ? Math.abs(nextSize.height - previousSize.height) >= 1 : false;
      if (!previousSize || (!widthChanged && !heightChanged) || !shouldStickToBottom) {
        return;
      }

      stickToBottomAfterLayoutChange();
    };

    const paneRect = pane.getBoundingClientRect();
    updateMeasuredSize({ width: paneRect.width, height: paneRect.height });

    const resizeObserver = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (!entry) {
        return;
      }
      updateMeasuredSize({ width: entry.contentRect.width, height: entry.contentRect.height });
    });

    resizeObserver.observe(pane);
    return () => {
      resizeObserver.disconnect();
      previousTimelinePaneSizeRef.current = null;
    };
  }, [requestPinnedBottomAlignment, selectedSessionKey, showDiffPanel, snapshot?.activeView, timelinePaneMountVersion]);

  useEffect(() => {
    const pane = timelinePaneRef.current;
    if (!pane || !selectedSession) {
      return;
    }

    const marker = buildTranscriptChangeMarker(selectedSessionKey, activeTranscript);
    if (marker === lastTranscriptMarkerRef.current) {
      return;
    }
    lastTranscriptMarkerRef.current = marker;

    if (pinnedToBottomRef.current) {
      requestPinnedBottomAlignment("auto", { preferExactRestore: true });
      return;
    }

    setShowJumpToLatest(true);
  }, [activeTranscript, requestPinnedBottomAlignment, selectedSession, selectedSessionKey]);

  const handleTimelineContentHeightChange = useCallback(() => {
    if (!pinnedToBottomRef.current && !preserveBottomOnNextPaneResizeRef.current) {
      return;
    }

    window.requestAnimationFrame(() => {
      if (!pinnedToBottomRef.current && !preserveBottomOnNextPaneResizeRef.current) {
        return;
      }
      requestPinnedBottomAlignment("auto", { preferExactRestore: true });
    });
  }, [requestPinnedBottomAlignment]);

  if (!api || !snapshot) {
    return (
      <div className="shell shell--loading">
        <main className="loading-card">
          <div className="loading-card__eyebrow">Taosi</div>
          <h1>Loading sessions</h1>
          <p>The desktop shell is restoring folder and thread state from the main process.</p>
        </main>
      </div>
    );
  }

  const threadWorkspaceToolsActive = snapshot.activeView === "threads";
  const terminalVisibleInCurrentView = threadWorkspaceToolsActive && isTerminalVisibleForSelectedThread;
  const diffVisibleInCurrentView = threadWorkspaceToolsActive && showDiffPanel;
  const showTerminalTakeover = terminalVisibleInCurrentView && isTerminalTakeoverForSelectedThread && Boolean(selectedWorkspace);
  const mainClassName = [
    "main",
    diffVisibleInCurrentView ? "main--with-diff" : "",
    terminalVisibleInCurrentView ? "main--with-terminal" : "",
    isInDualPane ? "main--dual-pane" : "",
    showTerminalTakeover ? "main--terminal-takeover" : "",
  ]
    .filter(Boolean)
    .join(" ");
  const terminalPanel = terminalVisibleInCurrentView && selectedWorkspace ? (
    <Suspense fallback={<ViewFallback />}>
        <TerminalPanel
      workspace={selectedWorkspace}
      sessionId={selectedSession?.id ?? ""}
      height={terminalHeight}
      isTakeover={isTerminalTakeoverForSelectedThread}
      onHeightChange={(nextHeight) => {
        setTerminalHeight(nextHeight);
        setTakeoverTerminalSessionKey((current) => (current === selectedSessionKey ? "" : current));
      }}
      onToggleTakeover={() => {
        setTakeoverTerminalSessionKey((current) => (current === selectedSessionKey ? "" : selectedSessionKey));
      }}
      onHide={() => {
        setOpenTerminalSessionKey((current) => (current === selectedSessionKey ? "" : current));
        setTakeoverTerminalSessionKey((current) => (current === selectedSessionKey ? "" : current));
        focusComposer();
      }}
        />
      </Suspense>
  ) : null;

  const setActiveView = (view: AppView) => {
    void updateSnapshot(api, setSnapshot, () => api.setActiveView(view));
  };

  const openSkills = (workspaceId?: string) => {
    const nextWorkspaceId =
      workspaceId && rootWorkspaceOptions.some((workspace) => workspace.id === workspaceId)
        ? workspaceId
        : skillsWorkspace?.id || rootWorkspaceOptions[0]?.id || "";
    if (nextWorkspaceId) {
      setSkillsWorkspaceId(nextWorkspaceId);
    }
    setActiveView("skills");
  };

  const openExtensions = (workspaceId?: string) => {
    const nextWorkspaceId =
      workspaceId && rootWorkspaceOptions.some((workspace) => workspace.id === workspaceId)
        ? workspaceId
        : extensionsWorkspace?.id || rootWorkspaceOptions[0]?.id || "";
    if (nextWorkspaceId) {
      setExtensionsWorkspaceId(nextWorkspaceId);
    }
    setActiveView("extensions");
  };

  const openNewThreadSurface = (workspaceId?: string) => {
    setPendingNewThreadWorkspaceId("");
    resetNewThreadSurface(workspaceId);
    setActiveView("new-thread");
  };

  const openConnectPhone = () => {
    setActiveView("connect-phone");
  };

  const handleSelectNewThreadWorkspace = (workspaceId: string) => {
    setPendingNewThreadWorkspaceId("");
    setNewThreadRootWorkspaceId(workspaceId);
    setNewThreadAttachments([]);
    setNewThreadProvider(undefined);
    setNewThreadModelId(undefined);
    setNewThreadFxProvider(undefined);
    setNewThreadFxModelId(undefined);
    setNewThreadFxStatus(undefined);
    setNewThreadThinkingLevel(undefined);
    setNewThreadComposerError(undefined);
  };

  const submitComposerDraft = (options: { readonly deliverAs?: "steer" | "followUp" } = {}) => {
    if (!selectedSession) {
      return;
    }

    const activeAttachments = selectedSession.backendId === "fx" ? [] : composerAttachments;
    const hasComposerInput = composerDraft.trim().length > 0 || activeAttachments.length > 0;
    if (selectedSession.status === "running" && !hasComposerInput) {
      void updateSnapshot(api, setSnapshot, () => api.cancelCurrentRun());
      return;
    }

    if (selectedSession.backendId === "fx" && selectedSession.status === "running") {
      return;
    }

    if (!hasComposerInput) {
      return;
    }
    if (selectedSession.backendId === "pi" && selectedSessionModelOnboarding.requiresModelSelection) {
      return;
    }

    const treeCommand = selectedSession.backendId === "pi" ? parseTreeComposerCommand(composerDraft) : undefined;
    if (treeCommand?.type === "error") {
      setSnapshot((current) =>
        current
          ? {
              ...current,
              lastError: treeCommand.message,
            }
          : current,
      );
      return;
    }
    if (treeCommand?.type === "tree") {
      openTreeModal();
      return;
    }

    const previousDraft = composerDraft;
    setComposerDraft("");
    setAttachmentsClearedOnSubmit(true);
    void (async () => {
      const nextState = await updateSnapshot(api, setSnapshot, () =>
        api.submitComposer(
          previousDraft, selectedSession.status === "running" ? { deliverAs: options.deliverAs ?? "followUp" } : undefined,
        ),
      );
      setComposerDraft(nextState.composerDraft);
      setAttachmentsClearedOnSubmit(false);
    })().catch((error) => {
      setComposerDraft(previousDraft);
      setAttachmentsClearedOnSubmit(false);
      setSnapshot((current) => (current ? { ...current, lastError: errorMessage(error) } : current));
    });
  };

  const retryLastMessage = () => {
    if (!selectedSession || selectedSession.status === "running") return;
    const lastUserMessage = [...activeTranscript]
      .reverse()
      .find((item) => item.kind === "message" && item.role === "user");
    if (!lastUserMessage || lastUserMessage.kind !== "message" || lastUserMessage.role !== "user" || !lastUserMessage.text.trim()) {
      return;
    }
    void updateSnapshot(api, setSnapshot, () => api.submitComposer(lastUserMessage.text));
  };

  const handleSecondarySubmit = (options: { readonly deliverAs?: "steer" | "followUp" } = {}) => {
    if (!secondarySession || !secondaryWorkspaceId || !api || !secondaryDraft.trim()) return;
    if (secondarySession.backendId === "fx" && secondarySession.status === "running") return;
    if (secondarySession.backendId === "pi" && secondarySessionModelOnboarding.requiresModelSelection) {
      setSnapshot((current) => current ? { ...current, lastError: secondarySessionModelOnboarding.emptyModelDescription } : current,
      );
      return;
    }
    // Deliver straight to the secondary session via a targeted submit — no
    // selection toggle, so the primary pane keeps focus and the split never
    // collapses/flickers mid-send.
    const target = { workspaceId: secondaryWorkspaceId, sessionId: secondarySession.id };
    const draft = secondaryDraft;
    setSecondaryDraft("");
    void updateSnapshot(api, setSnapshot, () =>
      api.submitComposerFor(
        target,
        draft,
        secondarySession.status === "running" ? { deliverAs: options.deliverAs ?? "followUp" } : undefined,
      ),
    ).catch((error) => {
      setSecondaryDraft(draft);
      setSnapshot((current) => (current ? { ...current, lastError: errorMessage(error) } : current));
    });
  };

  const handleSecondaryComposerKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      handleSecondarySubmit({ deliverAs: e.metaKey || e.ctrlKey ? "steer" : "followUp" });
    }
  };

  const handlePickAttachments = () => {
    void updateSnapshot(api, setSnapshot, () => api.pickComposerAttachments());
  };

  const handleRemoveAttachment = (attachmentId: string) => {
    void updateSnapshot(api, setSnapshot, () => api.removeComposerAttachment(attachmentId));
  };

  const handleEditQueuedMessage = (messageId: string) => {
    void updateSnapshot(api, setSnapshot, () => api.editQueuedComposerMessage(messageId, composerDraft)).then(() => {
      composerRef.current?.focus();
    });
  };

  const handleCancelQueuedEdit = () => {
    void updateSnapshot(api, setSnapshot, () => api.cancelQueuedComposerEdit()).then(() => {
      composerRef.current?.focus();
    });
  };

  const handleRemoveQueuedMessage = (messageId: string) => {
    void updateSnapshot(api, setSnapshot, () => api.removeQueuedComposerMessage(messageId));
  };

  const handleSteerQueuedMessage = (messageId: string) => {
    void updateSnapshot(api, setSnapshot, () => api.steerQueuedComposerMessage(messageId));
  };

  const handleNewThreadAddAttachments = (files: File[]) => {
    void readComposerAttachmentsFromFiles(files).then((attachments) => {
      if (attachments.length === 0) {
        return;
      }
      setNewThreadAttachments((current) => [...current, ...attachments]);
    });
  };

  const handleNewThreadRemoveAttachment = (attachmentId: string) => {
    setNewThreadAttachments((current) => current.filter((attachment) => attachment.id !== attachmentId));
  };

  const handleImagePaste = (event: ClipboardEvent<HTMLDivElement>, onFiles: (files: File[]) => void) => {
    const files = extractImageFilesFromClipboardData(event.clipboardData);
    if (files.length === 0) {
      return;
    }
    event.preventDefault();
    onFiles(files);
  };

  const handleAttachmentDrop = (event: DragEvent<HTMLDivElement>, onFiles: (files: File[]) => void) => {
    event.preventDefault();
    const files = extractFilesFromDataTransfer(event.dataTransfer);
    if (files.length === 0) {
      return;
    }
    onFiles(files);
  };

  const handleComposerPaste = (event: ClipboardEvent<HTMLDivElement>) => {
    handleImagePaste(event, (files) => {
      void addAttachmentsToSessionComposer(files);
    });
  };

  const handleNewThreadComposerPaste = (event: ClipboardEvent<HTMLDivElement>) => {
    handleImagePaste(event, handleNewThreadAddAttachments);
  };

  const handleComposerDrop = (event: DragEvent<HTMLDivElement>) => {
    handleAttachmentDrop(event, (files) => {
      void addAttachmentsToSessionComposer(files);
    });
  };

  const handleNewThreadComposerDrop = (event: DragEvent<HTMLDivElement>) => {
    handleAttachmentDrop(event, handleNewThreadAddAttachments);
  };

  async function addAttachmentsToSessionComposer(files: File[]) {
    if (!api) {
      return;
    }
    const valid = await readComposerAttachmentsFromFiles(files);
    if (valid.length === 0) {
      return;
    }
    void updateSnapshot(api, setSnapshot, () => api.addComposerAttachments(valid));
  }

  const handleClipboardImageShortcut = (
    event: KeyboardEvent<HTMLTextAreaElement>,
    onImage: (attachment: ComposerImageAttachment) => void,
  ): boolean => {
    if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.key.toLowerCase() !== "v") {
      return false;
    }

    const clipboardImage = api?.readClipboardImage();
    if (!clipboardImage) {
      return false;
    }

    event.preventDefault();
    onImage(clipboardImage);
    return true;
  };

  function handlePastedClipboardImage(clipboardImage: ComposerImageAttachment) {
    const activeElement = document.activeElement;
    if (activeElement === composerRef.current) {
      if (!api) {
        return;
      }
      void updateSnapshot(api, setSnapshot, () => api.addComposerAttachments([clipboardImage]));
      return;
    }

    if (activeElement === newThreadComposerRef.current) {
      setNewThreadAttachments((current) => [...current, clipboardImage]);
    }
  }

  const handleSetSessionModel = (provider: string, modelId: string) => {
    if (!selectedWorkspace || !selectedSession) {
      return;
    }
    const key = `${selectedWorkspace.id}:${selectedSession.id}`;
    setPaneModelSelections((current) => ({
      ...current,
      [key]: { ...current[key], provider, modelId },
    }));
    if (api && composerDraft) {
      void api.updateComposerDraft(composerDraft);
    }
    void updateSnapshot(api, setSnapshot, () =>
      api.setSessionModel(selectedWorkspace.id, selectedSession.id, provider, modelId),
    );
  };

  const handleSetSessionThinking = (level: string) => {
    if (!selectedWorkspace || !selectedSession) {
      return;
    }
    const key = `${selectedWorkspace.id}:${selectedSession.id}`;
    setPaneModelSelections((current) => ({
      ...current,
      [key]: { ...current[key], thinkingLevel: level },
    }));
    if (api && composerDraft) {
      void api.updateComposerDraft(composerDraft);
    }
    void updateSnapshot(api, setSnapshot, () =>
      api.setSessionThinkingLevel(
        selectedWorkspace.id,
        selectedSession.id,
        level as NonNullable<RuntimeSnapshot["settings"]["defaultThinkingLevel"]>,
      ),
    );
  };

  const handleSetSecondarySessionModel = (provider: string, modelId: string) => {
    if (!secondaryWorkspaceId || !secondarySession) {
      return;
    }
    const key = `${secondaryWorkspaceId}:${secondarySession.id}`;
    setPaneModelSelections((current) => ({
      ...current,
      [key]: { ...current[key], provider, modelId },
    }));
    void updateSnapshot(api, setSnapshot, () =>
      api.setSessionModel(secondaryWorkspaceId, secondarySession.id, provider, modelId),
    );
  };

  const handleSetSecondarySessionThinking = (level: string) => {
    if (!secondaryWorkspaceId || !secondarySession) {
      return;
    }
    const key = `${secondaryWorkspaceId}:${secondarySession.id}`;
    setPaneModelSelections((current) => ({
      ...current,
      [key]: { ...current[key], thinkingLevel: level },
    }));
    void updateSnapshot(api, setSnapshot, () =>
      api.setSessionThinkingLevel(
        secondaryWorkspaceId,
        secondarySession.id,
        level as NonNullable<RuntimeSnapshot["settings"]["defaultThinkingLevel"]>,
      ),
    );
  };

  const handleSetDefaultModel = (provider: string, modelId: string) => {
    if (!settingsWorkspace) {
      return;
    }
    void updateSnapshot(api, setSnapshot, () => api.setDefaultModel(settingsWorkspace.id, provider, modelId));
  };

  const handleSetThinkingLevel = (thinkingLevel: RuntimeSnapshot["settings"]["defaultThinkingLevel"]) => {
    if (!settingsWorkspace) {
      return;
    }
    void updateSnapshot(api, setSnapshot, () => api.setDefaultThinkingLevel(settingsWorkspace.id, thinkingLevel));
  };

  const handleToggleSkillCommands = (enabled: boolean) => {
    if (!settingsWorkspace) {
      return;
    }
    void updateSnapshot(api, setSnapshot, () => api.setEnableSkillCommands(settingsWorkspace.id, enabled));
  };

  const handleSetScopedModelPatterns = (patterns: readonly string[]) => {
    if (!settingsWorkspace) {
      return;
    }
    void updateSnapshot(api, setSnapshot, () => api.setScopedModelPatterns(settingsWorkspace.id, patterns));
  };

  const handleSetModelSettingsScopeMode = (mode: "app-global" | "per-repo") => {
    if (!api) {
      return;
    }
    void updateSnapshot(api, setSnapshot, () => api.setModelSettingsScopeMode(mode));
  };

  const handleLoginProvider = (providerId: string) => {
    if (!settingsWorkspace) {
      return;
    }
    void updateSnapshot(api, setSnapshot, () => api.loginProvider(settingsWorkspace.id, providerId));
  };

  const handleLogoutProvider = (providerId: string) => {
    if (!settingsWorkspace) {
      return;
    }
    void updateSnapshot(api, setSnapshot, () => api.logoutProvider(settingsWorkspace.id, providerId));
  };

  const handleSetProviderApiKey = async (providerId: string, apiKey: string): Promise<string | undefined> => {
    if (!api || !settingsWorkspace) {
      return "Select a workspace first.";
    }
    const state = await updateSnapshot(api, setSnapshot, () =>
      api.setProviderApiKey(settingsWorkspace.id, providerId, apiKey),
    );
    return state.lastError;
  };

  const handleRemoveProviderApiKey = async (providerId: string): Promise<string | undefined> => {
    if (!api || !settingsWorkspace) {
      return "Select a workspace first.";
    }
    const state = await updateSnapshot(api, setSnapshot, () =>
      api.logoutProvider(settingsWorkspace.id, providerId));
    return state.lastError;
  };

  const handleToggleSkill = (filePath: string, enabled: boolean) => {
    if (!skillsWorkspace) {
      return;
    }
    void updateSnapshot(api, setSnapshot, () => api.setSkillEnabled(skillsWorkspace.id, filePath, enabled));
  };

  const handleOpenSkillFolder = (filePath: string) => {
    if (!skillsWorkspace) {
      return;
    }
    void api.openSkillInFinder(skillsWorkspace.id, filePath);
  };

  const handleToggleExtension = (filePath: string, enabled: boolean) => {
    if (!extensionsWorkspace) {
      return;
    }
    void updateSnapshot(api, setSnapshot, () => api.setExtensionEnabled(extensionsWorkspace.id, filePath, enabled));
  };

  const handleOpenExtensionFolder = (filePath: string) => {
    if (!extensionsWorkspace) {
      return;
    }
    void api.openExtensionInFinder(extensionsWorkspace.id, filePath);
  };

  const handleListPackages = () =>
    extensionsWorkspace ? api.listPackages(extensionsWorkspace.id) : Promise.resolve([] as const);

  const handleCheckForPackageUpdates = () =>
    extensionsWorkspace ? api.checkForPackageUpdates(extensionsWorkspace.id) : Promise.resolve([] as const);

  const handleInstallPackage = (source: string) => {
    if (!extensionsWorkspace) {
      return Promise.resolve();
    }
    return updateSnapshot(api, setSnapshot, () => api.installPackage(extensionsWorkspace.id, source)).then(
      () => undefined,
    );
  };

  const handleRemovePackage = (source: string) => {
    if (!extensionsWorkspace) {
      return Promise.resolve();
    }
    return updateSnapshot(api, setSnapshot, () => api.removePackage(extensionsWorkspace.id, source)).then(
      () => undefined,
    );
  };

  const handleUpdatePackages = (source?: string) => {
    if (!extensionsWorkspace) {
      return Promise.resolve();
    }
    return updateSnapshot(api, setSnapshot, () => api.updatePackages(extensionsWorkspace.id, source)).then(
      () => undefined,
    );
  };

  const handleGetAppendSystemPrompt = () =>
    extensionsWorkspace ? api.getAppendSystemPrompt(extensionsWorkspace.id) : Promise.resolve(null);

  const handleSetAppendSystemPrompt = (scope: "project" | "global", content: string) =>
    extensionsWorkspace
      ? api.setAppendSystemPrompt(extensionsWorkspace.id, scope, content)
      : Promise.resolve(null);

  const handleTrySkill = (command: string) => {
    void updateSnapshot(api, setSnapshot, () => api.setActiveView("threads"));
    slashMenu.fillComposerFromSlash(command);
  };

  const handleSetThemeMode = (mode: "system" | "light" | "dark") => {
    if (!api) return;
    setThemeMode(mode);
    void api.setThemeMode(mode);
  };

  const handleSetNotificationPreferences = (preferences: Partial<DesktopAppState["notificationPreferences"]>) => {
    void updateSnapshot(api, setSnapshot, () => api.setNotificationPreferences(preferences));
  };

  const handleSetAutoUpdateEnabled = (enabled: boolean) => {
    setSnapshot((prev) => (prev ? { ...prev, autoUpdateEnabled: enabled, revision: prev.revision + 1 } : prev));
    void api?.setAutoUpdateEnabled(enabled);
  };

  const handleDownloadUpdate = () => {
    setDismissedUpdateKey("");
    void api?.downloadUpdate().then(setUpdateStatus);
  };

  const handleRetryUpdate = () => {
    setDismissedUpdateKey("");
    void api?.checkForUpdate().then(setUpdateStatus);
  };

  const handleRestartForUpdate = () => {
    void api?.installUpdate();
  };

  const handleSetSkipAutoTitle = (enabled: boolean) => {
    setSnapshot((prev) => (prev ? { ...prev, skipAutoTitle: enabled, revision: prev.revision + 1 } : prev));
    void api?.setSkipAutoTitle(enabled);
  };

  const handleSaveImChannel = async (input: SaveImChannelInput) => {
    await updateSnapshot(api, setSnapshot, () => api.saveImChannel(input));
  };

  const handleRemoveImChannel = async (channelId: string) => {
    await updateSnapshot(api, setSnapshot, () => api.removeImChannel(channelId));
  };
  const handleImConnected = async (provider: ConnectPhoneProvider, sessionId?: string) => {
    if (!api) return;

    const resolvedSessionId = sessionId?.trim();
    if (resolvedSessionId && resolvedSessionId !== "none") {
      const workspace = snapshot?.workspaces.find((candidate) =>
        candidate.sessions.some((session) => session.id === resolvedSessionId),
      );
      if (workspace) {
        await updateSnapshot(api, setSnapshot, () =>
          api.selectSession({ workspaceId: workspace.id, sessionId: resolvedSessionId }),
        );
      }
      setActiveView("threads");
      return;
    }

    // A new phone connection is scoped to the currently displayed conversation.
    setActiveView("threads");
    if (selectedSession && selectedWorkspace) {
      await updateSnapshot(api, setSnapshot, () => api.updateImChannelSession(provider, selectedSession.id));
      await updateSnapshot(api, setSnapshot, () =>
        api.selectSession({ workspaceId: selectedWorkspace.id, sessionId: selectedSession.id }),
      );
      return;
    }
  };

  const handleSetIntegratedTerminalShell = (shellPath: string) => {
    void updateSnapshot(api, setSnapshot, () => api.setIntegratedTerminalShell(shellPath));
  };

  const handleRequestNotificationPermission = () => {
    if (!api?.requestNotificationPermission) {
      return;
    }
    setNotificationPermissionPending(true);
    void api
      .requestNotificationPermission()
      .then((status) => {
        setNotificationPermissionStatus(status);
      })
      .finally(() => {
        setNotificationPermissionPending(false);
      });
  };

  const handleOpenSystemNotificationSettings = () => {
    if (!api?.openSystemNotificationSettings) {
      return;
    }
    setNotificationPermissionPending(true);
    void api.openSystemNotificationSettings().finally(() => {
        setNotificationPermissionPending(false);
      });
  };

  const handleRequestSystemPermission = (type?: "accessibility" | "screenRecording" | "all") => {
    if (!api?.requestSystemPermission) {
      return;
    }
    setSystemPermissionsPending(true);
    void api
      .requestSystemPermission(type)
      .then((status) => {
        setSystemPermissionsStatus(status);
      })
      .finally(() => {
        setSystemPermissionsPending(false);
      });
  };

  const handleOpenSystemPermissionSettings = (type: "accessibility" | "screenRecording") => {
    if (!api?.openSystemPermissionSettings) {
      return;
    }
    setSystemPermissionsPending(true);
    void api.openSystemPermissionSettings(type).finally(() => {
      setSystemPermissionsPending(false);
    });
  };

  const handleArchiveSession = (target: { workspaceId: string; sessionId: string }) => {
    console.log("[Archive] Click: workspaceId=", target.workspaceId, "sessionId=", target.sessionId);
    if (target.sessionId === secondarySessionId) {
      clearSecondary();
    }
    void updateSnapshot(api, setSnapshot, () => api.archiveSession(target));
  };

  const handleSelectSession = (target: { workspaceId: string; sessionId: string }) => {
    // Check if the target is an archived session
    let targetSession = snapshot?.workspaces.find((w) => w.id === target.workspaceId)?.sessions.find((s) => s.id === target.sessionId);
    if (!targetSession && snapshot) {
      for (const w of snapshot.workspaces) {
        targetSession = w.sessions.find((s) => s.id === target.sessionId);
        if (targetSession) break;
      }
    }
    if (targetSession?.archivedAt) {
      // Archived sessions must strictly be viewed in single-pane mode, never in dual-pane mode
      clearSecondary();
    } else if (
      isInDualPane &&
      selectedWorkspace &&
      selectedSession &&
      secondarySession &&
      target.workspaceId === selectedWorkspace.id &&
      target.sessionId === secondarySession.id
    ) {
      // Clicking the session already visible in the companion pane focuses it
      setActivePaneIndex(1);
      window.requestAnimationFrame(() => secondaryComposerRef.current?.focus());
      return;
    }
    // Selecting the left/primary session: make the left pane active and focus its
    // composer so it's immediately ready for input.
    setActivePaneIndex(0);
    setOpenTerminalSessionKey("");
    setTakeoverTerminalSessionKey("");
    void updateSnapshot(api, setSnapshot, () => api.selectSession(target)).then(() => {
      focusComposer();
    });
  };

  const handleSelectHarness = (pane: "left" | "right", engine: AgentBackendId) => {
    if (!selectedSession || !secondarySession) {
      return;
    }
    const nextSwapped = pane === "left"
      ? selectedSession.backendId !== engine
      : selectedSession.backendId === engine;
    setPanesSwapped(nextSwapped);
    const selectedIsActive = selectedSession.backendId === engine;
    setActivePaneIndex(selectedIsActive ? 0 : 1);
    window.requestAnimationFrame(() => {
      if (selectedIsActive) focusComposer();
      else secondaryComposerRef.current?.focus();
    });
  };

  const handleRespondToExtensionDialog = (
    response:
      | { readonly requestId: string; readonly value: string }
      | { readonly requestId: string; readonly confirmed: boolean }
      | { readonly requestId: string; readonly cancelled: true },
  ) => {
    if (!selectedWorkspace || !selectedSession) {
      return;
    }

    void updateSnapshot(api, setSnapshot, () =>
      api.respondToHostUiRequest(selectedWorkspace.id, selectedSession.id, response),
    ).then(() => {
      focusComposer();
    });
  };

  const handleRespondToSecondaryExtensionDialog = (
    response:
      | { readonly requestId: string; readonly value: string }
      | { readonly requestId: string; readonly confirmed: boolean }
      | { readonly requestId: string; readonly cancelled: true },
  ) => {
    if (!secondaryWorkspace || !secondarySession) {
      return;
    }

    void updateSnapshot(api, setSnapshot, () =>
      api.respondToHostUiRequest(secondaryWorkspace.id, secondarySession.id, response),
    ).then(() => {
      window.requestAnimationFrame(() => secondaryComposerRef.current?.focus());
    });
  };

  const handleToggleExtensionDock = () => {
    if (!selectedExtensionDock) {
      return;
    }

    setDockExpandedBySession((current) => ({
      ...current,
      [selectedSessionKey]: !(current[selectedSessionKey] ?? false),
    }));
  };

  const handleUnarchiveSession = (target: { workspaceId: string; sessionId: string }) => {
    void updateSnapshot(api, setSnapshot, () => api.unarchiveSession(target));
  };

  const handleStartThread = () => {
    // Synchronous re-entry guard: block a second submit while the first
    // startThread round-trip is still in flight, so one prompt never spawns two
    // sessions (e.g. a fast double-Enter or an IME-composed duplicate Enter).
    if (startingThreadRef.current) {
      return;
    }
    const canSubmitAttachments = newThreadBackend === "pi";
    if (
      !newThreadRootWorkspaceId ||
      (!newThreadPrompt.trim() && (!canSubmitAttachments || newThreadAttachments.length === 0))
    ) {
      return;
    }
    if (newThreadModelOnboarding.requiresModelSelection) {
      return;
    }
    const treeCommand = parseTreeComposerCommand(newThreadPrompt);
    if (treeCommand?.type === "error") {
      setNewThreadComposerError(treeCommand.message);
      return;
    }
    if (treeCommand?.type === "tree") {
      setNewThreadComposerError("/tree is only available inside an existing session.");
      return;
    }
    const submittedPrompt = newThreadPrompt;
    const submittedAttachments = canSubmitAttachments ? newThreadAttachments : [];
    const restoreSubmittedThread = (message?: string) => {
      setNewThreadPrompt(submittedPrompt);
      setNewThreadAttachments(newThreadAttachments);
      if (message) setNewThreadComposerError(message);
    };
    const submittedProvider = newThreadBackend === "fx" ? newThreadFxProvider : resolvedNewThreadProvider;
    const submittedModelId = newThreadBackend === "fx" ? newThreadFxModelId : resolvedNewThreadModelId;
    const input: StartThreadInput = {
      rootWorkspaceId: newThreadRootWorkspaceId,
      environment: newThreadEnvironment,
      backendId: newThreadBackend,
      prompt: submittedPrompt,
      attachments: submittedAttachments,
      ...(submittedProvider && submittedModelId ? {
        provider: submittedProvider,
        modelId: submittedModelId,
        ...(newThreadBackend === "pi" && resolvedNewThreadThinkingLevel
          ? { thinkingLevel: resolvedNewThreadThinkingLevel }
          : {}),
      } : {}),
    };
    startingThreadRef.current = true;
    // Optimistically clear the composer before the await (mirrors the in-session
    // submit path) so the next keystroke cannot resubmit the same prompt.
    setNewThreadPrompt("");
    setNewThreadAttachments([]);
    wsMenu.expandWorkspace(newThreadRootWorkspaceId);
    void updateSnapshot(api, setSnapshot, () => api.startThread(input))
      .then((state) => {
        if (state.lastError) {
          restoreSubmittedThread(state.lastError);
          return;
        }
        setNewThreadProvider(undefined);
        setNewThreadModelId(undefined);
        setNewThreadFxProvider(undefined);
        setNewThreadFxModelId(undefined);
        setNewThreadThinkingLevel(undefined);
        setNewThreadEnvironment("local");
      })
      .catch((error) => {
        // Restore the prompt so a failed start doesn't silently lose user input.
        restoreSubmittedThread(errorMessage(error));
      })
      .finally(() => {
        startingThreadRef.current = false;
      });
  };

  const handleTimelineScroll = () => {
    const pane = timelinePaneRef.current;
    if (!pane) {
      return;
    }

    const pinned = isNearBottom(pane);
    if (preserveBottomOnNextPaneResizeRef.current && !pinned) {
      return;
    }

    pinnedToBottomRef.current = pinned;
    lastTimelineScrollTopBySessionRef.current.set(selectedSessionKey, pane.scrollTop);
    lastTimelinePinnedBySessionRef.current.set(selectedSessionKey, pinned);
    if (pinned) {
      setShowJumpToLatest(false);
    }
  };

  const handleComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      handleClipboardImageShortcut(event, (clipboardImage) => {
      void updateSnapshot(api, setSnapshot, () => api.addComposerAttachments([clipboardImage]));
      })
    ) {
      return;
    }

    if (mentionMenu.handleMentionKeyDown(event)) {
      return;
    }

    if (slashMenu.handleSlashKeyDown(event)) {
      return;
    }

    if (
      event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing && selectedSession?.status === "running"
    ) {
      event.preventDefault();
      submitComposerDraft({ deliverAs: event.metaKey || event.ctrlKey ? "steer" : "followUp" });
      return;
    }

    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) {
      return;
    }

    event.preventDefault();

    if (event.metaKey || event.ctrlKey) {
      retryLastMessage();
      return;
    }

    if (!composerDraft.trim() && composerAttachments.length === 0) {
      return;
    }
    if (selectedSession?.backendId === "pi" && selectedSessionModelOnboarding.requiresModelSelection) {
      return;
    }

    submitComposerDraft();
  };

  const handleNewThreadComposerKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      handleClipboardImageShortcut(event, (clipboardImage) => {
      setNewThreadAttachments((current) => [...current, clipboardImage]);
      })
    ) {
      return;
    }

    if (newThreadMentionMenu.handleMentionKeyDown(event)) {
      return;
    }

    if (newThreadSlashMenu.handleSlashKeyDown(event)) {
      return;
    }

    if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) {
      return;
    }

    event.preventDefault();
    if (!newThreadPrompt.trim() && newThreadAttachments.length === 0) {
      return;
    }
    if (newThreadModelOnboarding.requiresModelSelection) {
      return;
    }

    handleStartThread();
  };

  const t = (key: string, vars?: Record<string, string>) => translate(snapshot.locale, key, vars);
  const L = snapshot.locale ?? "en";
  const nav = (en: string, zh: string, tw: string, ja: string) => {
    if (L === "zh-CN") return zh;
    if (L === "zh-TW") return tw;
    if (L === "ja") return ja;
    return en;
  };
  const settingsNav = [
    { id: "providers", label: nav("Providers", "提供商", "提供者", "プロバイダー") },
    { id: "appearance", label: nav("Appearance", "外观", "外觀", "外観") },
    { id: "general", label: nav("General", "通用", "一般", "一般") },
    { id: "harnesses", label: nav("Harnesses", "运行引擎", "運行引擎", "ハーネス") },
    { id: "dsh", label: nav("DeepSeek Harness", "DSH 设置", "DSH 設定", "DSH 設定") },
    { id: "models", label: nav("Models", "模型", "模型", "モデル") },
    { id: "tools", label: nav("External tools", "外部工具", "外部工具", "外部ツール") },
    { id: "notifications", label: nav("Notifications", "通知", "通知", "通知") },
  ] as const;

  if (snapshot.activeView === "settings") {
    return (
      <LocaleProvider locale={snapshot.locale}>
      <SecondarySurface
        activeNavId={settingsSection}
        navItems={settingsNav}
        onBack={() => setActiveView("threads")}
        onSelectNav={(section) => setSettingsSection(section as SettingsSection)}
        testId="settings-surface"
        title={t("sidebar.settings")}
      >
        {rootWorkspaceOptions.length > 0 && (settingsSection === "providers" || (settingsSection === "models" && snapshot.modelSettingsScopeMode === "per-repo")) ? (
          <div className="surface-toolbar">
            <label className="surface-toolbar__field">
              <span>{t("common.selectWorkspace")}</span>
              <select
                value={settingsWorkspace?.id ?? ""}
                onChange={(event) => setSettingsWorkspaceId(event.target.value)}
              >
                {rootWorkspaceOptions.map((workspace) => (
                  <option key={workspace.id} value={workspace.id}>
                    {workspace.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
        ) : null}
        <Suspense fallback={<ViewFallback />}>
            <SettingsView
          workspace={settingsWorkspace}
          workspaces={rootWorkspaceOptions}
          runtime={settingsSection === "models" || settingsSection === "harnesses" ? settingsModelRuntime : settingsRuntime}
          fxAvailable={snapshot.fxAvailable}
          fxDefaultModel={snapshot.fxDefaultModel}
          section={settingsSection}
          notificationPreferences={snapshot.notificationPreferences}
          imChannels={snapshot.imChannels}
          notificationPermissionStatus={notificationPermissionStatus}
          notificationPermissionPending={notificationPermissionPending}
          systemPermissionsStatus={systemPermissionsStatus}
          systemPermissionsPending={systemPermissionsPending}
          onRequestSystemPermission={handleRequestSystemPermission}
          onOpenSystemPermissionSettings={handleOpenSystemPermissionSettings}
          modelSettingsScopeMode={snapshot.modelSettingsScopeMode}
          integratedTerminalShell={snapshot.integratedTerminalShell}
          themeMode={themeMode}
          enableTransparency={snapshot.enableTransparency}
          locale={snapshot.locale}
          autoUpdateEnabled={snapshot.autoUpdateEnabled}
          skipAutoTitle={snapshot.skipAutoTitle}
          onLoginProvider={handleLoginProvider}
          onLogoutProvider={handleLogoutProvider}
          onSetProviderApiKey={handleSetProviderApiKey}
          onRemoveProviderApiKey={handleRemoveProviderApiKey}
          onSetModelSettingsScopeMode={handleSetModelSettingsScopeMode}
          onSetDefaultModel={handleSetDefaultModel}
          onSetNotificationPreferences={handleSetNotificationPreferences}
          onSetAutoUpdateEnabled={handleSetAutoUpdateEnabled}
          onSetSkipAutoTitle={handleSetSkipAutoTitle}
          onSaveImChannel={handleSaveImChannel}
          onRemoveImChannel={handleRemoveImChannel}
          onSetIntegratedTerminalShell={handleSetIntegratedTerminalShell}
          onRequestNotificationPermission={handleRequestNotificationPermission}
          onOpenSystemNotificationSettings={handleOpenSystemNotificationSettings}
          onSetScopedModelPatterns={handleSetScopedModelPatterns}
          onSetThemeMode={handleSetThemeMode}
          onSetThinkingLevel={handleSetThinkingLevel}
          onToggleSkillCommands={handleToggleSkillCommands}
          onSetEnableTransparency={(enabled) => {
            void updateSnapshot(api, setSnapshot, () => api.setEnableTransparency(enabled));
          }}
          onSetLocale={(value) => {
            void updateSnapshot(api, setSnapshot, () => api.setLocale(value));
          }}
            />
          </Suspense>
      </SecondarySurface>
      </LocaleProvider>
    );
  }

  if (snapshot.activeView === "skills") {
    return (
      <LocaleProvider locale={snapshot.locale}>
      <SecondarySurface onBack={() => setActiveView("threads")} testId="skills-surface" title="Skills">
        <div className="surface-toolbar">
          <label className="surface-toolbar__field">
            <span>Workspace</span>
            <select
              value={skillsWorkspace?.id ?? ""}
              onChange={(event) => setSkillsWorkspaceId(event.target.value)}>
              {rootWorkspaceOptions.map((workspace) => (
                <option key={workspace.id} value={workspace.id}>
                  {workspace.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        <Suspense fallback={<ViewFallback />}>
            <SkillsView
          workspace={skillsWorkspace}
          runtime={skillsRuntime}
          onOpenSkillFolder={handleOpenSkillFolder}
          onRefresh={() => {
            if (!skillsWorkspace) {
              return;
            }
            void updateSnapshot(api, setSnapshot, () => api.refreshRuntime(skillsWorkspace.id));
          }}
          onToggleSkill={handleToggleSkill}
          onTrySkill={(skill) =>
            handleTrySkill(
              skill.filePath
                ? `${skill.slashCommand} `
                : "Create a new skill for this workspace and explain which files you will add.",
            )
          }
            />
          </Suspense>
      </SecondarySurface>
      </LocaleProvider>
    );
  }

  if (snapshot.activeView === "connect-phone") {
    return (
      <LocaleProvider locale={snapshot.locale}>
      <SecondarySurface onBack={() => setActiveView("threads")} testId="connect-phone-surface" title="连接手机">
        <Suspense fallback={<ViewFallback />}>
            <ConnectPhoneView
          channels={snapshot.imChannels}
          onSaveChannel={handleSaveImChannel}
          onRemoveChannel={handleRemoveImChannel}
          onConnected={handleImConnected}
            />
          </Suspense>
      </SecondarySurface>
      </LocaleProvider>
    );
  }

  if (snapshot.activeView === "extensions") {
    return (
      <LocaleProvider locale={snapshot.locale}>
      <SecondarySurface onBack={() => setActiveView("threads")} testId="extensions-surface" title="Extensions">
        <div className="surface-toolbar">
          <label className="surface-toolbar__field">
            <span>Workspace</span>
            <select
              value={extensionsWorkspace?.id ?? ""}
              onChange={(event) => setExtensionsWorkspaceId(event.target.value)}
            >
              {rootWorkspaceOptions.map((workspace) => (
                <option key={workspace.id} value={workspace.id}>
                  {workspace.name}
                </option>
              ))}
            </select>
          </label>
        </div>
        <Suspense fallback={<ViewFallback />}>
            <ExtensionsView
          key={extensionsWorkspace?.id ?? "no-workspace"}
          workspace={extensionsWorkspace}
          runtime={extensionsRuntime}
          commandCompatibility={extensionsCommandCompatibility}
          onOpenExtensionFolder={handleOpenExtensionFolder}
          onRefresh={() => {
            if (!extensionsWorkspace) {
              return;
            }
            void updateSnapshot(api, setSnapshot, () => api.refreshRuntime(extensionsWorkspace.id));
          }}
          onToggleExtension={handleToggleExtension}
          onListPackages={handleListPackages}
          onCheckForPackageUpdates={handleCheckForPackageUpdates}
          onInstallPackage={handleInstallPackage}
          onRemovePackage={handleRemovePackage}
          onUpdatePackages={handleUpdatePackages}
          onGetAppendSystemPrompt={handleGetAppendSystemPrompt}
          onSetAppendSystemPrompt={handleSetAppendSystemPrompt}
            />
          </Suspense>
      </SecondarySurface>
      </LocaleProvider>
    );
  }

  const shellClassName = `shell${snapshot.sidebarCollapsed ? " shell--sidebar-collapsed" : ""}`;
  const updateStatusKey = `${updateStatus.phase}:${updateStatus.latestVersion ?? ""}`;

  return (
    <LocaleProvider locale={snapshot.locale}>
    <div className={shellClassName}>
      {dismissedUpdateKey !== updateStatusKey ? (
        <UpdateStatusBanner
          status={updateStatus}
          onDownload={handleDownloadUpdate}
          onRetry={handleRetryUpdate}
          onRestart={handleRestartForUpdate}
          onLater={() => setDismissedUpdateKey(updateStatusKey)}
        />
      ) : null}
      {!snapshot.sidebarCollapsed ? (
        <Sidebar
          activeView={snapshot.activeView}
          selectedWorkspace={selectedWorkspace}
          selectedSession={selectedSession}
          visibleWorkspaces={visibleWorkspaces}
          threadGroups={threadGroups}
          imChannels={snapshot.imChannels}
          linkedWorktreeByWorkspaceId={linkedWorktreeByWorkspaceId}
          wsMenu={wsMenu}
          api={api}
          setSnapshot={setSnapshot}
          updateSnapshot={updateSnapshot}
          onNewThread={() => openNewThreadSurface(selectedWorkspace?.rootWorkspaceId ?? selectedWorkspace?.id)}
          onSetActiveView={setActiveView}
          onOpenSkills={openSkills}
          onOpenExtensions={openExtensions}
          onOpenSettings={openSettings}
          onArchiveSession={handleArchiveSession}
          onSelectSession={handleSelectSession}
          onUnarchiveSession={handleUnarchiveSession}
        />
      ) : null}

      <main className={mainClassName}>
        <Topbar
          activeView={snapshot.activeView}
          rootWorkspace={rootWorkspace}
          selectedWorkspace={selectedWorkspace}
          selectedSession={selectedSession}
          selectedSessionTitle={displayedSessionTitle || selectedSession?.title}
          selectedWorktree={selectedWorktree}
          activeWorktrees={activeWorktrees}
          workspaces={snapshot.workspaces}
          wsMenu={wsMenu}
          api={api}
          setSnapshot={setSnapshot}
          updateSnapshot={updateSnapshot}
          terminalAvailable={threadWorkspaceToolsActive && Boolean(selectedSessionKey)}
          terminalVisible={terminalVisibleInCurrentView}
          onToggleTerminal={toggleTerminal}
          showDiffPanel={diffVisibleInCurrentView}
          onToggleDiffPanel={toggleDiffPanel}
          sidebarToggleVisible={primarySidebarToggleVisible}
          sidebarCollapsed={snapshot.sidebarCollapsed}
          sidebarToggleShortcutLabel={sidebarToggleShortcutLabel}
          onToggleSidebar={handleTogglePrimarySidebar}
        />

        {showTerminalTakeover ? (
          terminalPanel
        ) : (
          <>
        {snapshot.activeView === "deepseek-harness" ? (
          <Suspense fallback={<ViewFallback />}>
            <DeepSeekHarnessView key="deepseek-harness" api={api} mode="harness" />
          </Suspense>
        ) : snapshot.activeView === "deepseek-bot" ? (
          <Suspense fallback={<ViewFallback />}>
            <DeepSeekHarnessView key="deepseek-bot" api={api} mode="bot" />
          </Suspense>
        ) : snapshot.activeView === "dsh-trading" ? (
          <Suspense fallback={<ViewFallback />}>
            <DeepSeekHarnessView key="dsh-trading" api={api} mode="trading" />
          </Suspense>
        ) : snapshot.activeView === "new-thread" ? (
          rootWorkspaceOptions.length > 0 ? (
            <NewThreadView
              workspaces={rootWorkspaceOptions}
              selectedWorkspaceId={newThreadRootWorkspaceId || rootWorkspaceOptions[0]?.id || ""}
              runtime={newThreadRuntime}
              modelOptions={newThreadBackend === "fx" ? newThreadFxModelOptions : undefined}
              environment={newThreadEnvironment}
              backendId={newThreadBackend}
              availableBackends={snapshot.fxAvailable ? ["pi", "fx"] : ["pi"]}
              prompt={newThreadPrompt}
              attachments={newThreadAttachments}
              lastError={newThreadComposerError}
              provider={resolvedNewThreadProvider}
              modelId={resolvedNewThreadModelId}
              thinkingLevel={resolvedNewThreadThinkingLevel}
              modelOnboarding={newThreadModelOnboarding}
              composerRef={newThreadComposerRef}
              activeSlashCommand={newThreadSlashMenu.activeSlashFlow?.command}
              activeSlashCommandMeta={newThreadSlashMenu.activeSlashFlow?.command?.description}
              slashSections={newThreadSlashMenu.slashSections}
              slashOptions={newThreadSlashMenu.slashOptions}
                    selectedSlashCommand={
                      newThreadSlashMenu.activeSlashOptionCommand ?? newThreadSlashMenu.selectedSlashCommand
                    }
              selectedSlashOption={newThreadSlashMenu.selectedSlashOption}
              showSlashMenu={newThreadSlashMenu.showSlashMenu}
              showSlashOptionMenu={newThreadSlashMenu.showSlashOptionMenu}
              slashOptionEmptyState={newThreadSlashMenu.slashOptionEmptyState}
              showMentionMenu={newThreadMentionMenu.showMentionMenu}
              mentionOptions={newThreadMentionMenu.mentionOptions}
              selectedMentionIndex={newThreadMentionMenu.selectedIndex}
              onChangePrompt={setNewThreadPrompt}
              onSelectEnvironment={setNewThreadEnvironment}
              onSelectBackend={(backendId) => {
                setNewThreadBackend(backendId);
                setNewThreadComposerError(undefined);
              }}
              onSelectWorkspace={handleSelectNewThreadWorkspace}
              onSetModel={(provider, modelId) => {
                if (newThreadBackend === "fx" && !isFxRuntimeProvider(provider)) {
                  // A new thread's engine is fixed at creation. Do not silently
                  // turn an Fx thread into Pi when a stale model option arrives.
                  setNewThreadComposerError("Local models are only available in Pi threads.");
                  return;
                }
                if (newThreadBackend === "fx") {
                  setNewThreadFxProvider(provider);
                  setNewThreadFxModelId(modelId);
                  return;
                }
                setNewThreadProvider(provider);
                setNewThreadModelId(modelId);
              }}
              onSetThinking={setNewThreadThinkingLevel}
              onOpenModelSettings={(section) => openSettings(newThreadWorkspace?.id, section)}
              onComposerKeyDown={handleNewThreadComposerKeyDown}
              onComposerPaste={handleNewThreadComposerPaste}
              onComposerDrop={handleNewThreadComposerDrop}
              onClearSlashCommand={newThreadSlashMenu.resetSlashUi}
              onSelectSlashCommand={(command) => {
                newThreadSlashMenu.applySlashCommandSelection(command, "click");
              }}
              onSelectSlashOption={(option) => {
                newThreadSlashMenu.applySlashOptionSelection(option);
              }}
              onSelectMention={newThreadMentionMenu.insertMention}
              onAddAttachments={handleNewThreadAddAttachments}
              onRemoveAttachment={handleNewThreadRemoveAttachment}
              onSubmit={handleStartThread}
            />
          ) : (
            <section className="canvas canvas--empty">
              <div className="empty-panel">
                <div className="session-header__eyebrow">Workspace</div>
                <h1>Open a folder to start</h1>
                <p>Add a project folder before creating a new thread.</p>
              </div>
            </section>
          )
        ) : selectedWorkspace && selectedSession ? (
          <>
{isInDualPane && secondarySession ? (
            <div
              className="dual-pane"
              style={{
                gridTemplateColumns: `minmax(0, ${splitRatio}fr) var(--dual-pane-divider-track-width) minmax(0, ${1 - splitRatio}fr)`,
              }}
            >
              <div className={`dual-pane__col${activePaneIndex === 0 ? " dual-pane__col--active" : ""}`}
                   style={{ gridColumn: panesSwapped ? 3 : 1 }}
                   onClick={() => setActivePaneIndex(0)}
                      >
                <section className="canvas canvas--thread">
              <div className="conversation conversation--thread">
                <div className="chat-header">
                  <div className="chat-header__topline">
                    <HarnessEngineSwitch
                      activeEngine={selectedSession.backendId}
                      availableEngines={[selectedSession.backendId, secondarySession.backendId]}
                      context={{ kind: "pane", label: panesSwapped ? "Right" : "Left" }}
                      onSelect={(engine) => handleSelectHarness(panesSwapped ? "right" : "left", engine)}
                    />
                    <div className="chat-header__eyebrow">
                      {selectedWorkspace.kind === "worktree"
                        ? `${rootWorkspace?.name ?? selectedWorkspace.name} · ${selectedWorktree?.name ?? selectedWorkspace.branchName ?? "Worktree"}`
                        : `${selectedWorkspace.name} · Local`}
                    </div>
                  </div>
                  <div className="chat-header__row">
                    <h1 className="chat-header__title">{displayedSessionTitle}</h1>
                    <div className="chat-header__status">
                      {selectedSession.status === "running" ? runningLabel : formatRelativeTime(selectedSession.updatedAt)}
                    </div>
                    <button
                      className="chat-header__close"
                      title="归档此会话"
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        handleArchiveSession({ workspaceId: selectedWorkspace.id, sessionId: selectedSession.id });
                      }}
                    >
                      <CloseIcon />
                    </button>
                  </div>
                </div>

                <ConversationTimeline
                  transcript={activeTranscript}
                  isTranscriptLoading={isTranscriptLoading}
                  timelinePaneRef={timelinePaneRef}
                  timelinePaneElementRef={setTimelinePaneElement}
                  disableVirtualization={disableTimelineVirtualization}
                  onDisableVirtualizationReady={finalizeTimelineVirtualizationDisable}
                  onTimelineScroll={handleTimelineScroll}
                  threadSearch={threadSearch}
                  showJumpToLatest={showJumpToLatest}
                  onJumpToLatest={jumpToLatest}
                  onContentHeightChange={handleTimelineContentHeightChange}
                  onViewFileInDiff={handleViewFileInDiff}
                  onPreviewFile={handlePreviewSelectedWorkspaceFile}
                  onRerunMessage={handleRerunMessage}
                  onEditMessage={handleEditMessage}
                  onEnhanceMessage={handleEnhanceMessage}
                  codeRunContext={codeRunContext}
                />
              </div>
            </section>
                <ComposerPanel
                  key={selectedSessionKey}
                  activeSlashCommand={slashMenu.activeSlashFlow?.command}
                  activeSlashCommandMeta={slashMenu.activeSlashFlow?.command?.description}
                  attachments={composerAttachments}
                  queuedMessages={queuedComposerMessages}
                  editingQueuedMessageId={editingQueuedMessageId}
                  composerDraft={composerDraft}
                  setComposerDraft={setComposerDraft}
                  composerRef={composerRef}
                  runtime={selectedModelRuntime}
                  provider={resolvedSessionProvider}
                  modelId={resolvedSessionModelId}
                  thinkingLevel={resolvedSessionThinkingLevel}
                  onClearSlashCommand={slashMenu.resetSlashUi}
                  onComposerKeyDown={handleComposerKeyDown}
                  onComposerPaste={handleComposerPaste}
                  onComposerDrop={handleComposerDrop}
                  onPickAttachments={handlePickAttachments}
                  onRemoveAttachment={handleRemoveAttachment}
                  onEditQueuedMessage={handleEditQueuedMessage}
                  onCancelQueuedEdit={handleCancelQueuedEdit}
                  onRemoveQueuedMessage={handleRemoveQueuedMessage}
                  onSteerQueuedMessage={handleSteerQueuedMessage}
                  onSelectSlashCommand={(cmd) => { slashMenu.applySlashCommandSelection(cmd, "click"); }}
                  onSelectSlashOption={(opt) => { slashMenu.applySlashOptionSelection(opt); }}
                  onSetModel={handleSetSessionModel}
                  onSetThinking={handleSetSessionThinking}
                  modelOnboarding={selectedSessionModelOnboarding}
                  onOpenModelSettings={(section) => openSettings(selectedWorkspace?.rootWorkspaceId ?? selectedWorkspace?.id, section)
                          }
                  onSubmit={submitComposerDraft}
                  onRetryLast={retryLastMessage}
                          onStop={() => {
                            void updateSnapshot(api, setSnapshot, () => api.cancelCurrentRun());
                          }}
                  runningLabel={runningLabel}
                  selectedSession={selectedSession}
                  lastError={snapshot?.lastError}
                  hideErrorBanner={activeTranscript.some((item) => item.kind === "activity" && item.tone === "error" && item.label === snapshot?.lastError)}
                  selectedSlashCommand={slashMenu.activeSlashOptionCommand ?? slashMenu.selectedSlashCommand}
                  selectedSlashOption={slashMenu.selectedSlashOption}
                  slashOptionEmptyState={slashMenu.slashOptionEmptyState}
                  showSlashOptionMenu={slashMenu.showSlashOptionMenu}
                  showSlashMenu={slashMenu.showSlashMenu}
                  slashOptions={slashMenu.slashOptions}
                  slashSections={slashMenu.slashSections}
                  showMentionMenu={mentionMenu.showMentionMenu}
                  mentionOptions={mentionMenu.mentionOptions}
                  selectedMentionIndex={mentionMenu.selectedIndex}
                  onSelectMention={mentionMenu.insertMention}
                  extensionDock={selectedExtensionDock}
                  extensionDockExpanded={isSelectedExtensionDockExpanded}
                  onToggleExtensionDock={handleToggleExtensionDock}
                />
              </div>
              <div className="dual-pane__divider" ref={dividerRef} style={{ gridColumn: 2 }} />
              <div className={`dual-pane__col${activePaneIndex === 1 ? " dual-pane__col--active" : ""}`}
                   style={{ gridColumn: panesSwapped ? 1 : 3 }}
                   onClick={() => setActivePaneIndex(1)}
                      >
                <section className="canvas canvas--thread">
                  <div className="conversation conversation--thread">
                    <div className="chat-header">
                      <div className="chat-header__topline">
                        <HarnessEngineSwitch
                          activeEngine={secondarySession.backendId}
                          availableEngines={[selectedSession.backendId, secondarySession.backendId]}
                          context={{ kind: "pane", label: panesSwapped ? "Left" : "Right" }}
                          onSelect={(engine) => handleSelectHarness(panesSwapped ? "left" : "right", engine)}
                        />
                        <div className="chat-header__eyebrow">
                          {secondaryWorkspace && secondaryWorkspace.kind === "worktree"
                            ? `${secondaryRootWorkspace?.name ?? secondaryWorkspace.name} · ${secondaryWorktree?.name ?? secondaryWorkspace.branchName ?? "Worktree"}`
                            : `${secondaryWorkspace?.name ?? "Workspace"} · Local`}
                        </div>
                      </div>
                      <div className="chat-header__row">
                        <h1 className="chat-header__title">{secondarySession.title ?? "Session"}</h1>
                        <div className="chat-header__status">
                          {secondarySession.status === "running" ? runningLabel : formatRelativeTime(secondarySession.updatedAt)}
                        </div>
                        <button
                          className="chat-header__close"
                          title="归档此会话"
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            if (secondaryWorkspaceId) {
                              handleArchiveSession({ workspaceId: secondaryWorkspaceId, sessionId: secondarySession.id });
                            }
                          }}
                        >
                          <CloseIcon />
                        </button>
                      </div>
                    </div>
                    <ConversationTimeline
                      transcript={secondaryTranscriptMessages}
                      isTranscriptLoading={isSecondaryTranscriptLoading}
                      timelinePaneRef={secondaryTimelinePaneRef}
                      onTimelineScroll={handleSecondaryTimelineScroll}
                      threadSearch={secondaryThreadSearch}
                      showJumpToLatest={false}
                      onJumpToLatest={NOOP_FN}
                      onContentHeightChange={NOOP_FN}
                      onViewFileInDiff={handleViewFileInDiff}
                      onPreviewFile={handlePreviewSecondaryWorkspaceFile}
                      codeRunContext={secondaryCodeRunContext}
                    />
                  </div>
                </section>
                <ComposerPanel
                  key={secondarySession?.id || "secondary"}
                  selectedSession={secondarySession!}
                  composerDraft={secondaryDraft}
                  setComposerDraft={setSecondaryDraft}
                  composerRef={secondaryComposerRef}
                  runningLabel={runningLabel}
                  attachments={[]}
                  attachmentsEnabled={false}
                  queuedMessages={[]}
                  provider={resolvedSecondaryProvider}
                  modelId={resolvedSecondaryModelId}
                  thinkingLevel={resolvedSecondaryThinkingLevel}
                  slashSections={[]}
                  slashOptions={[]}
                  showSlashMenu={false}
                  showSlashOptionMenu={false}
                  onClearSlashCommand={() => {}}
                  onComposerKeyDown={handleSecondaryComposerKeyDown}
                          onComposerPaste={() => {}}
                          onComposerDrop={(event) => event.preventDefault()}
                  onPickAttachments={() => {}}
                  onRemoveAttachment={() => {}}
                  onEditQueuedMessage={() => {}}
                  onCancelQueuedEdit={() => {}}
                  onRemoveQueuedMessage={() => {}}
                  onSteerQueuedMessage={() => {}}
                  onSelectSlashCommand={() => {}}
                  onSelectSlashOption={() => {}}
                  onSetModel={handleSetSecondarySessionModel}
                  onSetThinking={handleSetSecondarySessionThinking}
                  modelOnboarding={secondarySessionModelOnboarding}
                  onOpenModelSettings={(section) => openSettings(secondaryWorkspace?.rootWorkspaceId ?? secondaryWorkspace?.id, section)
                          }
                  onSubmit={handleSecondarySubmit}
                          onStop={() => {
                            if (!secondaryWorkspaceId) return;
                            void updateSnapshot(api, setSnapshot, () =>
                              api.cancelCurrentRunFor({
                                workspaceId: secondaryWorkspaceId,
                                sessionId: secondarySession.id,
                              }),
                            );
                          }}
                  showMentionMenu={false}
                  mentionOptions={[]}
                  selectedMentionIndex={0}
                  onSelectMention={() => {}}
                          lastError={secondarySession.backendId === "fx" ? undefined : snapshot?.lastError}
                  hideErrorBanner={secondaryTranscriptMessages.some((item) => item.kind === "activity" && item.tone === "error" && item.label === snapshot?.lastError)}
                  extensionDockExpanded={false}
                  onToggleExtensionDock={() => {}}
                  runtime={secondaryModelRuntime}
                />
                        {activeSecondaryExtensionDialog ? (
                          <ExtensionDialog
                            dialog={activeSecondaryExtensionDialog}
                            onRespond={handleRespondToSecondaryExtensionDialog}
                          />
                        ) : null}
              </div>
              {bothPanesRunning ? (
                <div className="dual-pane__hint" role="status">
                  <span className="dual-pane__hint-dot" />
                          {
                            "两个会话在同一项目目录并行运行 · 读取互不影响；请避免两个会话同时写入相同文件（如同时运行 / push）"
                          }
                </div>
              ) : null}
            </div>
          ) : (
            <section className="canvas canvas--thread">
              <div className="conversation conversation--thread">
                <div className="chat-header">
                  <div className="chat-header__eyebrow">
                    {selectedWorkspace.kind === "worktree"
                      ? `${rootWorkspace?.name ?? selectedWorkspace.name} · ${selectedWorktree?.name ?? selectedWorkspace.branchName ?? "Worktree"}`
                      : `${selectedWorkspace.name} · Local`}
                  </div>
                  <div className="chat-header__row">
                    <h1 className="chat-header__title">{displayedSessionTitle}</h1>
                    <div className="chat-header__status">
                      {selectedSession.archivedAt ? (
                        <div style={{ display: "inline-flex", alignItems: "center", gap: "8px" }}>
                          <span
                            style={{
                              padding: "2px 7px",
                              borderRadius: "6px",
                              fontSize: "11px",
                              fontWeight: 500,
                              background: "var(--surface-muted)",
                              color: "var(--text-muted)",
                              border: "1px solid var(--line)",
                            }}
                          >
                            {t("threads.archived")}
                          </span>
                          <button
                            type="button"
                            className="button button--ghost"
                            style={{ padding: "2px 8px", fontSize: "11px", height: "auto" }}
                            onClick={() =>
                              handleUnarchiveSession({
                                workspaceId: selectedWorkspace.id,
                                sessionId: selectedSession.id,
                              })
                            }
                          >
                            {t("common.unarchive")}
                          </button>
                        </div>
                      ) : selectedSession.status === "running" ? (
                        runningLabel
                      ) : (
                        formatRelativeTime(selectedSession.updatedAt)
                      )}
                    </div>
                  </div>
                </div>

                <ConversationTimeline
                  transcript={activeTranscript}
                  isTranscriptLoading={isTranscriptLoading}
                  timelinePaneRef={timelinePaneRef}
                  timelinePaneElementRef={setTimelinePaneElement}
                  disableVirtualization={disableTimelineVirtualization}
                  onDisableVirtualizationReady={finalizeTimelineVirtualizationDisable}
                  onTimelineScroll={handleTimelineScroll}
                  threadSearch={threadSearch}
                  showJumpToLatest={showJumpToLatest}
                  onJumpToLatest={jumpToLatest}
                  onContentHeightChange={handleTimelineContentHeightChange}
                  onViewFileInDiff={handleViewFileInDiff}
                  onPreviewFile={handlePreviewSelectedWorkspaceFile}
                  onRerunMessage={handleRerunMessage}
                  onEditMessage={handleEditMessage}
                  onEnhanceMessage={handleEnhanceMessage}
                  codeRunContext={codeRunContext}
                />
              </div>
            </section>
          )}
            {!isInDualPane ? <ComposerPanel
              key={selectedSessionKey}
              activeSlashCommand={slashMenu.activeSlashFlow?.command}
              activeSlashCommandMeta={slashMenu.activeSlashFlow?.command?.description}
              attachments={composerAttachments}
              queuedMessages={queuedComposerMessages}
              editingQueuedMessageId={editingQueuedMessageId}
              composerDraft={composerDraft}
              composerRef={composerRef}
              runtime={selectedModelRuntime}
              provider={resolvedSessionProvider}
              modelId={resolvedSessionModelId}
              thinkingLevel={resolvedSessionThinkingLevel}
              onClearSlashCommand={slashMenu.resetSlashUi}
              onComposerKeyDown={handleComposerKeyDown}
              onComposerPaste={handleComposerPaste}
              onComposerDrop={handleComposerDrop}
              onPickAttachments={handlePickAttachments}
              onRemoveAttachment={handleRemoveAttachment}
              onEditQueuedMessage={handleEditQueuedMessage}
              onCancelQueuedEdit={handleCancelQueuedEdit}
              onRemoveQueuedMessage={handleRemoveQueuedMessage}
              onSteerQueuedMessage={handleSteerQueuedMessage}
              onSelectSlashCommand={(command) => {
                slashMenu.applySlashCommandSelection(command, "click");
              }}
              onSelectSlashOption={(option) => {
                slashMenu.applySlashOptionSelection(option);
              }}
              onSetModel={handleSetSessionModel}
              onSetThinking={handleSetSessionThinking}
              modelOnboarding={selectedSessionModelOnboarding}
              onOpenModelSettings={(section) =>
                openSettings(selectedWorkspace?.rootWorkspaceId ?? selectedWorkspace?.id, section)
              }
              onSubmit={submitComposerDraft}
              onRetryLast={retryLastMessage}
                    onStop={() => {
                      void updateSnapshot(api, setSnapshot, () => api.cancelCurrentRun());
                    }}
              runningLabel={runningLabel}
              selectedSession={selectedSession}
              lastError={snapshot.lastError}
              hideErrorBanner={activeTranscript.some((item) => item.kind === "activity" && item.tone === "error" && item.label === snapshot.lastError)}
              selectedSlashCommand={slashMenu.activeSlashOptionCommand ?? slashMenu.selectedSlashCommand}
              selectedSlashOption={slashMenu.selectedSlashOption}
              slashOptionEmptyState={slashMenu.slashOptionEmptyState}
              setComposerDraft={setComposerDraft}
              showSlashOptionMenu={slashMenu.showSlashOptionMenu}
              showSlashMenu={slashMenu.showSlashMenu}
              slashOptions={slashMenu.slashOptions}
              slashSections={slashMenu.slashSections}
              showMentionMenu={mentionMenu.showMentionMenu}
              mentionOptions={mentionMenu.mentionOptions}
              selectedMentionIndex={mentionMenu.selectedIndex}
              onSelectMention={mentionMenu.insertMention}
              extensionDock={selectedExtensionDock}
              extensionDockExpanded={isSelectedExtensionDockExpanded}
              onToggleExtensionDock={handleToggleExtensionDock}
            /> : null}
            {activeExtensionDialog ? (
              <ExtensionDialog dialog={activeExtensionDialog} onRespond={handleRespondToExtensionDialog} />
            ) : null}
            {treeModalState.open ? (
              <Suspense fallback={<ViewFallback />}>
                      <TreeModal
                error={treeModalState.error}
                loading={treeModalState.loading}
                submitting={treeModalState.submitting}
                tree={treeModalState.tree}
                onClose={closeTreeModal}
                onNavigate={navigateTreeSelection}
                      />
                    </Suspense>
            ) : null}
          </>
        ) : selectedWorkspace ? (
          <section className="canvas canvas--empty">
            <div className="empty-panel">
              <div className="session-header__eyebrow">Workspace</div>
              <h1>{selectedWorkspace.name}</h1>
              <p>Create a thread for this folder, then jump between sessions from the sidebar.</p>
              <div className="empty-panel__actions">
                <button
                  className="button button--primary"
                  type="button"
                  onClick={() => openNewThreadSurface(selectedWorkspace?.rootWorkspaceId ?? selectedWorkspace?.id)
                        }
                >
                  New thread
                </button>
              </div>
            </div>
          </section>
        ) : (
          <section className="canvas canvas--empty">
            <div className="empty-panel">
              <div className="session-header__eyebrow">Workspace</div>
              <h1>Open a folder to start</h1>
              <p>Add project folders, group sessions under them, and jump between threads from the sidebar.</p>
            </div>
          </section>
        )}

        {terminalPanel}
          </>
        )}
        {diffVisibleInCurrentView && selectedWorkspace && selectedSession ? (
          <Suspense fallback={<ViewFallback />}>
            <DiffPanel
              workspaceId={selectedWorkspace.id}
              sessionId={selectedSession.id}
              api={api}
              sessionStatus={selectedSession.status}
              fileRequest={diffFileRequest}
            />
          </Suspense>
        ) : null}
        {filePreviewModal && api ? (
          <Suspense fallback={null}>
            <FilePreviewModal
              api={api}
              workspaceId={filePreviewModal.workspaceId}
              filePath={filePreviewModal.path}
              initialLine={filePreviewModal.line}
              onClose={() => setFilePreviewModal(null)}
              onPreviewFile={(nextPath) => handlePreviewFile(filePreviewModal.workspaceId, nextPath)}
            />
          </Suspense>
        ) : null}
      </main>
    </div>
    </LocaleProvider>
  );
}

function buildTranscriptChangeMarker(sessionKey: string, transcript: SelectedTranscriptRecord["transcript"]): string {
  const lastItem = transcript.at(-1);
  return `${sessionKey}:${transcript.length}:${lastItem ? JSON.stringify(lastItem) : ""}`;
}

function isNearBottom(element: HTMLDivElement): boolean {
  const remaining = element.scrollHeight - element.scrollTop - element.clientHeight;
  return remaining < 32;
}
