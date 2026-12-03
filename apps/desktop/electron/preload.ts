import { contextBridge, ipcRenderer, webUtils } from "electron";
import { PRELOAD_DEV_RELOAD_MARKER } from "./dev-reload-preload-probe";
import {
  desktopIpc,
  type DshWebStatus,
  type DshWebMode,
  type DesktopNotificationPermissionStatus,
  type DesktopSystemPermissionsState,
  type DesktopUpdateStatus,
  type FilePreviewResult,
  type OpenDesignStatus,
  type PiDesktopCommand,
  type TerminalDataEvent,
  type TerminalErrorEvent,
  type TerminalExitEvent,
  type CodeBlockOutputEvent,
  type TerminalPanelSnapshot,
  type TerminalSize,
  type SaveTregSettingsInput,
  type TregStatus,
} from "../src/ipc";
import type {
  NavigateSessionTreeOptions,
  NavigateSessionTreeResult,
  SessionTreeSnapshot,
} from "@pi-gui/session-driver/types";
import type {
  HostUiResponse,
} from "@pi-gui/session-driver";
import type {
  ProbeRuntimeCustomModelProviderInput,
  ProbeRuntimeCustomModelProviderResult,
  RuntimeAppendSystemPrompt,
  RuntimeCustomModelProviderRecord,
  RuntimePackageRecord,
  RuntimePackageUpdate,
  SaveRuntimeCustomModelProviderInput,
  RuntimeSettingsSnapshot,
} from "@pi-gui/session-driver/runtime-types";
import type {
  AppView,
  ComposerAttachment,
  ComposerImageAttachment,
  ConnectPhoneQrPollResult,
  ConnectPhoneQrStartInput,
  ConnectPhoneQrStartResult,
  CreateSessionInput,
  CreateWorktreeInput,
  DesktopAppState,
  NotificationPreferences,
  RemoveWorktreeInput,
  SaveImChannelInput,
  SelectedTranscriptRecord,
  StartThreadInput,
  WorkspaceSessionTarget,
} from "../src/desktop-state";
import type { FxAuthProvider, FxAuthStatus } from "../src/fx-auth";

const devReloadMarkersEnabled = process.env.PI_APP_DEV_RELOAD_MARKERS === "1";

function resolveDevReloadMarkers() {
  if (!devReloadMarkersEnabled) {
    return undefined;
  }

  return {
    preload: PRELOAD_DEV_RELOAD_MARKER,
  };
}

const devReloadMarkers = resolveDevReloadMarkers();

if (devReloadMarkers) {
  contextBridge.exposeInMainWorld("__piDevReloadHost", devReloadMarkers);
}

function subscribeIpc<T>(channel: string, listener: (payload: T) => void): () => void {
  const handler = (_event: Electron.IpcRendererEvent, payload: T) => listener(payload);
  ipcRenderer.on(channel, handler);
  return () => {
    ipcRenderer.removeListener(channel, handler);
  };
}

// Acknowledge even before React subscribes (and between StrictMode mounts).
// Queue after all listeners so the current bridge delivery has completed.
for (const channel of [desktopIpc.stateChanged, desktopIpc.selectedTranscriptChanged]) {
  ipcRenderer.on(channel, (_event, _payload, sequence: number) => {
    queueMicrotask(() => ipcRenderer.send(desktopIpc.rendererSnapshotAcknowledged, channel, sequence));
  });
}

contextBridge.exposeInMainWorld("piApp", {
  platform: process.platform,
  versions: process.versions,
  ping: () => ipcRenderer.invoke(desktopIpc.ping) as Promise<string>,
  getState: () => ipcRenderer.invoke(desktopIpc.stateRequest) as Promise<DesktopAppState>,
  onStateChanged: (listener: (state: DesktopAppState) => void) => {
    const handle = (_event: Electron.IpcRendererEvent, state: DesktopAppState) => {
      listener(state);
    };
    ipcRenderer.on(desktopIpc.stateChanged, handle);
    return () => {
      ipcRenderer.removeListener(desktopIpc.stateChanged, handle);
    };
  },
  getSelectedTranscript: () =>
    ipcRenderer.invoke(desktopIpc.selectedTranscriptRequest) as Promise<SelectedTranscriptRecord | null>,
  getTranscriptFor: (target: WorkspaceSessionTarget) =>
    ipcRenderer.invoke(desktopIpc.transcriptForRequest, target) as Promise<SelectedTranscriptRecord | null>,
  onSelectedTranscriptChanged: (listener: (payload: SelectedTranscriptRecord | null) => void) => {
    const handle = (_event: Electron.IpcRendererEvent, payload: SelectedTranscriptRecord | null) => {
      listener(payload);
    };
    ipcRenderer.on(desktopIpc.selectedTranscriptChanged, handle);
    return () => {
      ipcRenderer.removeListener(desktopIpc.selectedTranscriptChanged, handle);
    };
  },
  onCommand: (listener: (command: PiDesktopCommand) => void) => {
    const handle = (_event: Electron.IpcRendererEvent, command: PiDesktopCommand) => {
      listener(command);
    };
    ipcRenderer.on(desktopIpc.appCommand, handle);
    return () => {
      ipcRenderer.removeListener(desktopIpc.appCommand, handle);
    };
  },
  onWorkspacePicked: (listener: (workspaceId: string) => void) => {
    const handle = (_event: Electron.IpcRendererEvent, workspaceId: string) => {
      listener(workspaceId);
    };
    ipcRenderer.on(desktopIpc.workspacePicked, handle);
    return () => {
      ipcRenderer.removeListener(desktopIpc.workspacePicked, handle);
    };
  },
  onClipboardImagePasted: (listener: (attachment: ComposerImageAttachment) => void) => {
    const handle = (_event: Electron.IpcRendererEvent, attachment: ComposerImageAttachment) => {
      listener(attachment);
    };
    ipcRenderer.on(desktopIpc.clipboardImagePasted, handle);
    return () => {
      ipcRenderer.removeListener(desktopIpc.clipboardImagePasted, handle);
    };
  },
  getPathForFile: (file: File) => webUtils.getPathForFile(file),
  addWorkspacePath: (workspacePath: string) =>
    ipcRenderer.invoke(desktopIpc.addWorkspacePath, workspacePath) as Promise<DesktopAppState>,
  pickWorkspace: () => ipcRenderer.invoke(desktopIpc.pickWorkspace) as Promise<DesktopAppState>,
  selectWorkspace: (workspaceId: string) =>
    ipcRenderer.invoke(desktopIpc.selectWorkspace, workspaceId) as Promise<DesktopAppState>,
  renameWorkspace: (workspaceId: string, displayName: string) =>
    ipcRenderer.invoke(desktopIpc.renameWorkspace, workspaceId, displayName) as Promise<DesktopAppState>,
  removeWorkspace: (workspaceId: string) =>
    ipcRenderer.invoke(desktopIpc.removeWorkspace, workspaceId) as Promise<DesktopAppState>,
  reorderWorkspaces: (workspaceOrder: readonly string[]) =>
    ipcRenderer.invoke(desktopIpc.reorderWorkspaces, workspaceOrder) as Promise<DesktopAppState>,
  openWorkspaceInFinder: (workspaceId: string) =>
    ipcRenderer.invoke(desktopIpc.openWorkspaceInFinder, workspaceId) as Promise<void>,
  createWorktree: (input: CreateWorktreeInput) =>
    ipcRenderer.invoke(desktopIpc.createWorktree, input) as Promise<DesktopAppState>,
  removeWorktree: (input: RemoveWorktreeInput) =>
    ipcRenderer.invoke(desktopIpc.removeWorktree, input) as Promise<DesktopAppState>,
  openSkillInFinder: (workspaceId: string, filePath: string) =>
    ipcRenderer.invoke(desktopIpc.openSkillInFinder, workspaceId, filePath) as Promise<void>,
  openExtensionInFinder: (workspaceId: string, filePath: string) =>
    ipcRenderer.invoke(desktopIpc.openExtensionInFinder, workspaceId, filePath) as Promise<void>,
  syncCurrentWorkspace: () =>
    ipcRenderer.invoke(desktopIpc.syncCurrentWorkspace) as Promise<DesktopAppState>,
  selectSession: (target: WorkspaceSessionTarget) =>
    ipcRenderer.invoke(desktopIpc.selectSession, target) as Promise<DesktopAppState>,
  archiveSession: (target: WorkspaceSessionTarget, options?: { readonly includePaired?: boolean }) =>
    ipcRenderer.invoke(desktopIpc.archiveSession, target, options) as Promise<DesktopAppState>,
  unarchiveSession: (target: WorkspaceSessionTarget) =>
    ipcRenderer.invoke(desktopIpc.unarchiveSession, target) as Promise<DesktopAppState>,
  createSession: (input: CreateSessionInput) =>
    ipcRenderer.invoke(desktopIpc.createSession, input) as Promise<DesktopAppState>,
  startThread: (input: StartThreadInput) =>
    ipcRenderer.invoke(desktopIpc.startThread, input) as Promise<DesktopAppState>,
  cancelCurrentRun: () => ipcRenderer.invoke(desktopIpc.cancelCurrentRun) as Promise<DesktopAppState>,
  cancelCurrentRunFor: (target: WorkspaceSessionTarget) =>
    ipcRenderer.invoke(desktopIpc.cancelCurrentRunFor, target) as Promise<DesktopAppState>,
  setActiveView: (view: AppView) =>
    ipcRenderer.invoke(desktopIpc.setActiveView, view) as Promise<DesktopAppState>,
  setSidebarCollapsed: (collapsed: boolean) =>
    ipcRenderer.invoke(desktopIpc.setSidebarCollapsed, collapsed) as Promise<DesktopAppState>,
  setWorkspaceCollapsed: (workspaceId: string, collapsed: boolean) =>
    ipcRenderer.invoke(desktopIpc.setWorkspaceCollapsed, workspaceId, collapsed) as Promise<DesktopAppState>,
  setArchivedSectionExpanded: (workspaceId: string, expanded: boolean) =>
    ipcRenderer.invoke(desktopIpc.setArchivedSectionExpanded, workspaceId, expanded) as Promise<DesktopAppState>,
  refreshRuntime: (workspaceId?: string) =>
    ipcRenderer.invoke(desktopIpc.refreshRuntime, workspaceId) as Promise<DesktopAppState>,
  setModelSettingsScopeMode: (mode: "app-global" | "per-repo") =>
    ipcRenderer.invoke(desktopIpc.setModelSettingsScopeMode, mode) as Promise<DesktopAppState>,
  setDefaultModel: (workspaceId: string, provider: string, modelId: string) =>
    ipcRenderer.invoke(desktopIpc.setDefaultModel, workspaceId, provider, modelId) as Promise<DesktopAppState>,
  setDefaultThinkingLevel: (workspaceId: string, thinkingLevel: RuntimeSettingsSnapshot["defaultThinkingLevel"]) =>
    ipcRenderer.invoke(desktopIpc.setDefaultThinkingLevel, workspaceId, thinkingLevel) as Promise<DesktopAppState>,
  setSessionModel: (workspaceId: string, sessionId: string, provider: string, modelId: string) =>
    ipcRenderer.invoke(desktopIpc.setSessionModel, workspaceId, sessionId, provider, modelId) as Promise<DesktopAppState>,
  setSessionThinkingLevel: (workspaceId: string, sessionId: string, thinkingLevel: RuntimeSettingsSnapshot["defaultThinkingLevel"]) =>
    ipcRenderer.invoke(desktopIpc.setSessionThinkingLevel, workspaceId, sessionId, thinkingLevel) as Promise<DesktopAppState>,
  loginProvider: (workspaceId: string, providerId: string) =>
    ipcRenderer.invoke(desktopIpc.loginProvider, workspaceId, providerId) as Promise<DesktopAppState>,
  getFxAuthStatus: (workspaceId: string) =>
    ipcRenderer.invoke(desktopIpc.getFxAuthStatus, workspaceId) as Promise<FxAuthStatus>,
  loginFxProvider: (workspaceId: string, provider: FxAuthProvider) =>
    ipcRenderer.invoke(desktopIpc.loginFxProvider, workspaceId, provider) as Promise<FxAuthStatus>,
  selectFxProvider: (workspaceId: string, provider: FxAuthProvider) =>
    ipcRenderer.invoke(desktopIpc.selectFxProvider, workspaceId, provider) as Promise<FxAuthStatus>,
  logoutProvider: (workspaceId: string, providerId: string) =>
    ipcRenderer.invoke(desktopIpc.logoutProvider, workspaceId, providerId) as Promise<DesktopAppState>,
  setProviderApiKey: (workspaceId: string, providerId: string, apiKey: string) =>
    ipcRenderer.invoke(desktopIpc.setProviderApiKey, workspaceId, providerId, apiKey) as Promise<DesktopAppState>,
  listCustomModelProviders: () =>
    ipcRenderer.invoke(desktopIpc.listCustomModelProviders) as Promise<readonly RuntimeCustomModelProviderRecord[]>,
  probeCustomModelProvider: (input: ProbeRuntimeCustomModelProviderInput) =>
    ipcRenderer.invoke(desktopIpc.probeCustomModelProvider, input) as Promise<ProbeRuntimeCustomModelProviderResult>,
  saveCustomModelProvider: (workspaceId: string, input: SaveRuntimeCustomModelProviderInput) =>
    ipcRenderer.invoke(desktopIpc.saveCustomModelProvider, workspaceId, input) as Promise<DesktopAppState>,
  removeCustomModelProvider: (workspaceId: string, providerId: string) =>
    ipcRenderer.invoke(desktopIpc.removeCustomModelProvider, workspaceId, providerId) as Promise<DesktopAppState>,
  setEnableSkillCommands: (workspaceId: string, enabled: boolean) =>
    ipcRenderer.invoke(desktopIpc.setEnableSkillCommands, workspaceId, enabled) as Promise<DesktopAppState>,
  setScopedModelPatterns: (workspaceId: string, patterns: readonly string[]) =>
    ipcRenderer.invoke(desktopIpc.setScopedModelPatterns, workspaceId, patterns) as Promise<DesktopAppState>,
  setSkillEnabled: (workspaceId: string, filePath: string, enabled: boolean) =>
    ipcRenderer.invoke(desktopIpc.setSkillEnabled, workspaceId, filePath, enabled) as Promise<DesktopAppState>,
  setExtensionEnabled: (workspaceId: string, filePath: string, enabled: boolean) =>
    ipcRenderer.invoke(desktopIpc.setExtensionEnabled, workspaceId, filePath, enabled) as Promise<DesktopAppState>,
  listPackages: (workspaceId?: string) =>
    ipcRenderer.invoke(desktopIpc.listPackages, workspaceId) as Promise<readonly RuntimePackageRecord[]>,
  checkForPackageUpdates: (workspaceId?: string) =>
    ipcRenderer.invoke(desktopIpc.checkForPackageUpdates, workspaceId) as Promise<readonly RuntimePackageUpdate[]>,
  installPackage: (workspaceId: string, source: string) =>
    ipcRenderer.invoke(desktopIpc.installPackage, workspaceId, source) as Promise<DesktopAppState>,
  removePackage: (workspaceId: string, source: string) =>
    ipcRenderer.invoke(desktopIpc.removePackage, workspaceId, source) as Promise<DesktopAppState>,
  updatePackages: (workspaceId: string, source?: string) =>
    ipcRenderer.invoke(desktopIpc.updatePackages, workspaceId, source) as Promise<DesktopAppState>,
  getAppendSystemPrompt: (workspaceId?: string) =>
    ipcRenderer.invoke(desktopIpc.getAppendSystemPrompt, workspaceId) as Promise<RuntimeAppendSystemPrompt | null>,
  setAppendSystemPrompt: (workspaceId: string, scope: "project" | "global", content: string) =>
    ipcRenderer.invoke(desktopIpc.setAppendSystemPrompt, workspaceId, scope, content) as Promise<RuntimeAppendSystemPrompt | null>,
  respondToHostUiRequest: (workspaceId: string, sessionId: string, response: HostUiResponse) =>
    ipcRenderer.invoke(desktopIpc.respondToHostUiRequest, workspaceId, sessionId, response) as Promise<DesktopAppState>,
  setNotificationPreferences: (preferences: Partial<NotificationPreferences>) =>
    ipcRenderer.invoke(desktopIpc.setNotificationPreferences, preferences) as Promise<DesktopAppState>,
  saveImChannel: (input: SaveImChannelInput) =>
    ipcRenderer.invoke(desktopIpc.saveImChannel, input) as Promise<DesktopAppState>,
  removeImChannel: (channelId: string) =>
    ipcRenderer.invoke(desktopIpc.removeImChannel, channelId) as Promise<DesktopAppState>,
  updateImChannelSession: (provider: ConnectPhoneQrStartInput["provider"], sessionId: string) =>
    ipcRenderer.invoke(desktopIpc.updateImChannelSession, provider, sessionId) as Promise<DesktopAppState>,
  startConnectPhoneQr: (input: ConnectPhoneQrStartInput) =>
    ipcRenderer.invoke(desktopIpc.startConnectPhoneQr, input) as Promise<ConnectPhoneQrStartResult>,
  pollConnectPhoneQr: (provider: ConnectPhoneQrStartInput["provider"], deviceCode: string) =>
    ipcRenderer.invoke(desktopIpc.pollConnectPhoneQr, provider, deviceCode) as Promise<ConnectPhoneQrPollResult>,
  setIntegratedTerminalShell: (shellPath: string) =>
    ipcRenderer.invoke(desktopIpc.setIntegratedTerminalShell, shellPath) as Promise<DesktopAppState>,
  setEnableTransparency: (enabled: boolean) =>
    ipcRenderer.invoke(desktopIpc.setEnableTransparency, enabled) as Promise<DesktopAppState>,
  setLocale: (locale: string) =>
    ipcRenderer.invoke(desktopIpc.setLocale, locale) as Promise<DesktopAppState>,
  getLocale: () =>
    ipcRenderer.invoke(desktopIpc.getLocale) as Promise<string>,
  getProviderBalance: (providerId: string) =>
    ipcRenderer.invoke(desktopIpc.getProviderBalance, providerId) as Promise<{ balance: string } | { error: string }>,
  checkForUpdate: () =>
    ipcRenderer.invoke(desktopIpc.checkForUpdate),
  downloadUpdate: () =>
    ipcRenderer.invoke(desktopIpc.downloadUpdate),
  installUpdate: () =>
    ipcRenderer.invoke(desktopIpc.installUpdate) as Promise<void>,
  getUpdateStatus: () =>
    ipcRenderer.invoke(desktopIpc.getUpdateStatus) as Promise<DesktopUpdateStatus>,
  onUpdateStatusChanged: (listener: (status: DesktopUpdateStatus) => void) =>
    subscribeIpc(desktopIpc.updateStatusChanged, listener),
  setAutoUpdateEnabled: (enabled: boolean) =>
    ipcRenderer.invoke(desktopIpc.setAutoUpdateEnabled, enabled),
  getAutoUpdateEnabled: () =>
    ipcRenderer.invoke(desktopIpc.getAutoUpdateEnabled),
  setSkipAutoTitle: (skip: boolean) =>
    ipcRenderer.invoke(desktopIpc.setSkipAutoTitle, skip) as Promise<boolean>,
  getOpenDesignStatus: () =>
    ipcRenderer.invoke(desktopIpc.getOpenDesignStatus) as Promise<OpenDesignStatus>,
  installOpenDesign: () =>
    ipcRenderer.invoke(desktopIpc.installOpenDesign) as Promise<{ ok: boolean; message: string }>,
  supportsDshTrading: true,
  getTradingPreferences: () => ipcRenderer.invoke(desktopIpc.getTradingPreferences),
  setTradingPreferences: (input: Partial<import("../src/ipc").TradingPreferences>) => ipcRenderer.invoke(desktopIpc.setTradingPreferences, input),
  getDshRecoverySettings: () => ipcRenderer.invoke(desktopIpc.getDshRecoverySettings) as ReturnType<import("../src/ipc").PiDesktopApi["getDshRecoverySettings"]>,
  setDshRecoverySettings: (input: import("../src/ipc").DshRecoverySettings) =>
    ipcRenderer.invoke(desktopIpc.setDshRecoverySettings, input) as Promise<import("../src/ipc").DshRecoverySettings>,
  setDshRecoveryMode: (mode: import("../src/ipc").DshRecoveryMode) =>
    ipcRenderer.invoke(desktopIpc.setDshRecoveryMode, mode) as Promise<DshWebStatus>,
  setDshRecoveryBundleEnabled: (name: string, enabled: boolean) =>
    ipcRenderer.invoke(desktopIpc.setDshRecoveryBundleEnabled, name, enabled) as Promise<DshWebStatus>,
  getDshWebStatus: (mode?: DshWebMode) =>
    ipcRenderer.invoke(desktopIpc.getDshWebStatus, mode) as Promise<DshWebStatus>,
  getDsBotInstalled: () =>
    ipcRenderer.invoke(desktopIpc.getDsBotInstalled) as Promise<boolean>,
  getDshOurFreeModelStatus: () =>
    ipcRenderer.invoke(desktopIpc.getDshOurFreeModelStatus) as Promise<import("../src/ipc").DshOurFreeModelStatus>,
  setDshOurFreeModelConfig: (input: import("../src/ipc").SetDshOurFreeModelConfigInput) =>
    ipcRenderer.invoke(desktopIpc.setDshOurFreeModelConfig, input) as Promise<import("../src/ipc").DshOurFreeModelStatus>,
  startDshWeb: (mode?: DshWebMode) =>
    ipcRenderer.invoke(desktopIpc.startDshWeb, mode) as Promise<DshWebStatus>,
  launchDshWeb: (mode?: DshWebMode) =>
    ipcRenderer.invoke(desktopIpc.launchDshWeb, mode) as Promise<DshWebStatus>,
  stopDshWeb: (mode?: DshWebMode) =>
    ipcRenderer.invoke(desktopIpc.stopDshWeb, mode) as Promise<DshWebStatus>,
  restartDshWeb: (mode?: DshWebMode) =>
    ipcRenderer.invoke(desktopIpc.restartDshWeb, mode) as Promise<DshWebStatus>,
  getTregStatus: () =>
    ipcRenderer.invoke(desktopIpc.getTregStatus) as Promise<TregStatus>,
  saveTregSettings: (settings: SaveTregSettingsInput) =>
    ipcRenderer.invoke(desktopIpc.saveTregSettings, settings) as Promise<TregStatus>,
  installTregHarnessPlugin: () =>
    ipcRenderer.invoke(desktopIpc.installTregHarnessPlugin) as Promise<{ ok: boolean; message: string }>,
  setComposerWorkMode: (mode: string) =>
    ipcRenderer.invoke(desktopIpc.setComposerWorkMode, mode) as Promise<DesktopAppState>,
  getComposerWorkMode: () =>
    ipcRenderer.invoke(desktopIpc.getComposerWorkMode) as Promise<string>,
  ensureTerminalPanel: (workspaceId: string, terminalScopeId: string, size?: Partial<TerminalSize>) =>
    ipcRenderer.invoke(desktopIpc.terminalEnsurePanel, workspaceId, terminalScopeId, size) as Promise<TerminalPanelSnapshot>,
  createTerminalSession: (workspaceId: string, terminalScopeId: string, size?: Partial<TerminalSize>) =>
    ipcRenderer.invoke(desktopIpc.terminalCreateSession, workspaceId, terminalScopeId, size) as Promise<TerminalPanelSnapshot>,
  setActiveTerminalSession: (workspaceId: string, terminalScopeId: string, terminalId: string) =>
    ipcRenderer.invoke(desktopIpc.terminalSetActiveSession, workspaceId, terminalScopeId, terminalId) as Promise<TerminalPanelSnapshot>,
  writeTerminal: (terminalId: string, data: string) =>
    ipcRenderer.invoke(desktopIpc.terminalWrite, terminalId, data) as Promise<void>,
  resizeTerminal: (terminalId: string, size: TerminalSize) =>
    ipcRenderer.invoke(desktopIpc.terminalResize, terminalId, size) as Promise<void>,
  restartTerminalSession: (terminalId: string, size?: Partial<TerminalSize>) =>
    ipcRenderer.invoke(desktopIpc.terminalRestartSession, terminalId, size) as Promise<TerminalPanelSnapshot>,
  closeTerminalSession: (terminalId: string) =>
    ipcRenderer.invoke(desktopIpc.terminalCloseSession, terminalId) as Promise<TerminalPanelSnapshot | null>,
  setTerminalTitle: (terminalId: string, title: string) =>
    ipcRenderer.invoke(desktopIpc.terminalSetTitle, terminalId, title) as Promise<void>,
  setTerminalFocused: (focused: boolean) => {
    ipcRenderer.send(desktopIpc.terminalSetFocused, focused);
    return Promise.resolve();
  },
  onTerminalData: (listener: (event: TerminalDataEvent) => void) =>
    subscribeIpc(desktopIpc.terminalData, listener),
  onTerminalExit: (listener: (event: TerminalExitEvent) => void) =>
    subscribeIpc(desktopIpc.terminalExit, listener),
  onTerminalError: (listener: (event: TerminalErrorEvent) => void) =>
    subscribeIpc(desktopIpc.terminalError, listener),
  runCodeBlock: (code: string, cwd: string) =>
    ipcRenderer.invoke(desktopIpc.runCodeBlock, code, cwd) as Promise<string>,
  abortCodeBlock: (runId: string) =>
    ipcRenderer.invoke(desktopIpc.runCodeBlockAbort, runId) as Promise<void>,
  onCodeBlockOutput: (listener: (event: CodeBlockOutputEvent) => void) =>
    subscribeIpc(desktopIpc.runCodeBlockOutput, listener),
  getNotificationPermissionStatus: () =>
    ipcRenderer.invoke(desktopIpc.getNotificationPermissionStatus) as Promise<DesktopNotificationPermissionStatus>,
  requestNotificationPermission: () =>
    ipcRenderer.invoke(desktopIpc.requestNotificationPermission) as Promise<DesktopNotificationPermissionStatus>,
  openSystemNotificationSettings: () =>
    ipcRenderer.invoke(desktopIpc.openSystemNotificationSettings) as Promise<void>,
  onNotificationPermissionStatusChanged: (callback: (status: DesktopNotificationPermissionStatus) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, status: DesktopNotificationPermissionStatus) => callback(status);
    ipcRenderer.on(desktopIpc.notificationPermissionStatusChanged, handler);
    return () => {
      ipcRenderer.removeListener(desktopIpc.notificationPermissionStatusChanged, handler);
    };
  },
  getSystemPermissionsStatus: () =>
    ipcRenderer.invoke(desktopIpc.getSystemPermissionsStatus) as Promise<DesktopSystemPermissionsState>,
  requestSystemPermission: (type?: "accessibility" | "screenRecording" | "all") =>
    ipcRenderer.invoke(desktopIpc.requestSystemPermission, type) as Promise<DesktopSystemPermissionsState>,
  openSystemPermissionSettings: (type: "accessibility" | "screenRecording") =>
    ipcRenderer.invoke(desktopIpc.openSystemPermissionSettings, type) as Promise<void>,
  onSystemPermissionsStatusChanged: (callback: (status: DesktopSystemPermissionsState) => void) => {
    const handler = (_event: Electron.IpcRendererEvent, status: DesktopSystemPermissionsState) => callback(status);
    ipcRenderer.on(desktopIpc.systemPermissionsStatusChanged, handler);
    return () => {
      ipcRenderer.removeListener(desktopIpc.systemPermissionsStatusChanged, handler);
    };
  },
  pickComposerAttachments: () => ipcRenderer.invoke(desktopIpc.pickComposerAttachments) as Promise<DesktopAppState>,
  readClipboardImage: () => ipcRenderer.sendSync(desktopIpc.readClipboardImage) as ComposerImageAttachment | null,
  addComposerAttachments: (attachments: readonly ComposerAttachment[]) =>
    ipcRenderer.invoke(desktopIpc.addComposerAttachments, attachments) as Promise<DesktopAppState>,
  removeComposerAttachment: (attachmentId: string) =>
    ipcRenderer.invoke(desktopIpc.removeComposerAttachment, attachmentId) as Promise<DesktopAppState>,
  editQueuedComposerMessage: (messageId: string, currentDraft?: string) =>
    ipcRenderer.invoke(desktopIpc.editQueuedComposerMessage, messageId, currentDraft) as Promise<DesktopAppState>,
  cancelQueuedComposerEdit: () =>
    ipcRenderer.invoke(desktopIpc.cancelQueuedComposerEdit) as Promise<DesktopAppState>,
  removeQueuedComposerMessage: (messageId: string) =>
    ipcRenderer.invoke(desktopIpc.removeQueuedComposerMessage, messageId) as Promise<DesktopAppState>,
  steerQueuedComposerMessage: (messageId: string) =>
    ipcRenderer.invoke(desktopIpc.steerQueuedComposerMessage, messageId) as Promise<DesktopAppState>,
  updateComposerDraft: (composerDraft: string) =>
    ipcRenderer.invoke(desktopIpc.updateComposerDraft, composerDraft) as Promise<DesktopAppState>,
  submitComposer: (text: string, options?: { readonly deliverAs?: "steer" | "followUp" }) =>
    ipcRenderer.invoke(desktopIpc.submitComposer, text, options) as Promise<DesktopAppState>,
  submitComposerFor: (
    target: WorkspaceSessionTarget,
    text: string,
    options?: { readonly deliverAs?: "steer" | "followUp" },
  ) =>
    ipcRenderer.invoke(desktopIpc.submitComposerFor, target, text, options) as Promise<DesktopAppState>,
  getSessionTree: (target: WorkspaceSessionTarget) =>
    ipcRenderer.invoke(desktopIpc.getSessionTree, target) as Promise<SessionTreeSnapshot>,
  navigateSessionTree: (target: WorkspaceSessionTarget, targetId: string, options?: NavigateSessionTreeOptions) =>
    ipcRenderer.invoke(desktopIpc.navigateSessionTree, target, targetId, options) as Promise<{
      readonly state: DesktopAppState;
      readonly result: NavigateSessionTreeResult;
    }>,
  listWorkspaceFiles: (workspaceId: string) =>
    ipcRenderer.invoke(desktopIpc.listWorkspaceFiles, workspaceId) as Promise<string[]>,
  previewWorkspaceFile: (workspaceId: string, filePath: string) =>
    ipcRenderer.invoke(desktopIpc.previewWorkspaceFile, workspaceId, filePath) as Promise<FilePreviewResult>,
  saveWorkspaceFileAs: (workspaceId: string, filePath: string) =>
    ipcRenderer.invoke(desktopIpc.saveWorkspaceFileAs, workspaceId, filePath) as Promise<boolean>,
  getChangedFiles: (workspaceId: string) =>
    ipcRenderer.invoke(desktopIpc.getChangedFiles, workspaceId) as Promise<{ path: string; status: "added" | "modified" | "deleted" | "untracked"; staged: boolean }[]>,
  getFileDiff: (workspaceId: string, filePath: string) =>
    ipcRenderer.invoke(desktopIpc.getFileDiff, workspaceId, filePath) as Promise<string>,
  stageFile: (workspaceId: string, filePath: string) =>
    ipcRenderer.invoke(desktopIpc.stageFile, workspaceId, filePath) as Promise<void>,
  toggleWindowMaximize: () => ipcRenderer.invoke(desktopIpc.toggleWindowMaximize) as Promise<void>,
  openExternal: (url: string) => ipcRenderer.invoke(desktopIpc.openExternal, url) as Promise<void>,
  getThemeMode: () => ipcRenderer.invoke(desktopIpc.getThemeMode) as Promise<"system" | "light" | "dark">,
  getResolvedTheme: () => ipcRenderer.invoke(desktopIpc.getResolvedTheme) as Promise<"light" | "dark">,
  setThemeMode: (mode: "system" | "light" | "dark") =>
    ipcRenderer.invoke(desktopIpc.setThemeMode, mode) as Promise<string>,
  onThemeChanged: (callback: (theme: "light" | "dark") => void) => {
    const handler = (_event: Electron.IpcRendererEvent, theme: "light" | "dark") => callback(theme);
    ipcRenderer.on(desktopIpc.themeChanged, handler);
    return () => {
      ipcRenderer.removeListener(desktopIpc.themeChanged, handler);
    };
  },
});
