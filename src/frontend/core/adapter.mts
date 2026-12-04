import type { DesktopApi } from '../../shared/contracts/desktop-api.cjs';

export type ExplorerService = Pick<
  DesktopApi,
  'listProjectFiles' | 'previewProjectFile' | 'showContextMenu' | 'onFilesChanged'
>;

export type ReviewService = Pick<
  DesktopApi,
  'codingHistory' | 'undoCodingChanges' | 'onTestRun'
>;

export type SettingsProviderService = Pick<
  DesktopApi,
  'replaceProviderKey' | 'removeProviderKey' | 'testProvider' | 'checkProviderLimits' | 'addProvider' | 'removeProvider'
>;

export type SettingsService = SettingsProviderService &
  Pick<DesktopApi, 'saveSettings' | 'revokeApproval' | 'chatLibrary'>;

export type WorkspaceService = Pick<
  DesktopApi,
  'getState' | 'selectWorkspace' | 'switchWorkspace' | 'forgetWorkspace' | 'onWorkspaceDropped'
>;

export type ChatService = Pick<
  DesktopApi,
  | 'chatLibrary'
  | 'startChat'
  | 'stopChat'
  | 'selectModel'
  | 'onFlushDraft'
  | 'onChatDelta'
  | 'onChatAccepted'
  | 'onAgentEvent'
  | 'onExecutionPhase'
  | 'onAttachments'
  | 'openChatLink'
  | 'copyChatText'
  | 'showContextMenu'
>;

export type ApprovalService = Pick<
  DesktopApi,
  | 'onApprovalScroll'
  | 'onApprovalStorageWarning'
  | 'onApprovalRecord'
  | 'showApprovalFor'
  | 'positionApproval'
  | 'focusApproval'
>;

export type ShellService = Pick<
  DesktopApi,
  | 'setTheme'
  | 'stopServers'
  | 'onServersChanged'
  | 'onAppConfirmation'
  | 'zoom'
  | 'savePanelWidths'
  | 'onApprovalActivity'
  | 'onProviderHealthChanged'
>;

export interface FrontendAdapter {
  readonly explorer: ExplorerService;
  readonly review: ReviewService;
  readonly settings: SettingsService;
  readonly workspace: WorkspaceService;
  readonly chat: ChatService;
  readonly approval: ApprovalService;
  readonly shell: ShellService;
}

/**
 * Single IPC bridge adapter keeping UI modules decoupled from Electron preload internals.
 */
export function createDesktopAdapter(desktop: DesktopApi): FrontendAdapter {
  return {
    explorer: {
      listProjectFiles: (path) => desktop.listProjectFiles(path),
      previewProjectFile: (path, startLine) => desktop.previewProjectFile(path, startLine),
      showContextMenu: (request) => desktop.showContextMenu(request),
      onFilesChanged: (cb) => desktop.onFilesChanged(cb),
    },
    review: {
      codingHistory: () => desktop.codingHistory(),
      undoCodingChanges: () => desktop.undoCodingChanges(),
      onTestRun: (cb) => desktop.onTestRun(cb),
    },
    settings: {
      saveSettings: (value) => desktop.saveSettings(value),
      revokeApproval: () => desktop.revokeApproval(),
      chatLibrary: (action) => desktop.chatLibrary(action),
      replaceProviderKey: (provider) => desktop.replaceProviderKey(provider),
      removeProviderKey: (provider) => desktop.removeProviderKey(provider),
      testProvider: (provider) => desktop.testProvider(provider),
      checkProviderLimits: (provider) => desktop.checkProviderLimits(provider),
      addProvider: (input) => desktop.addProvider(input),
      removeProvider: (provider) => desktop.removeProvider(provider),
    },
    workspace: {
      getState: () => desktop.getState(),
      selectWorkspace: () => desktop.selectWorkspace(),
      switchWorkspace: (path) => desktop.switchWorkspace(path),
      forgetWorkspace: (path) => desktop.forgetWorkspace(path),
      onWorkspaceDropped: (cb, flush) => desktop.onWorkspaceDropped(cb, flush),
    },
    chat: {
      chatLibrary: (action) => desktop.chatLibrary(action),
      startChat: (request) => desktop.startChat(request),
      stopChat: (id) => desktop.stopChat(id),
      selectModel: (model) => desktop.selectModel(model),
      onFlushDraft: (cb) => desktop.onFlushDraft(cb),
      onChatDelta: (cb) => desktop.onChatDelta(cb),
      onChatAccepted: (cb) => desktop.onChatAccepted(cb),
      onAgentEvent: (cb) => desktop.onAgentEvent(cb),
      onExecutionPhase: (cb) => desktop.onExecutionPhase(cb),
      onAttachments: (target, cb) => desktop.onAttachments(target, cb),
      openChatLink: (url) => desktop.openChatLink(url),
      copyChatText: (text) => desktop.copyChatText(text),
      showContextMenu: (request) => desktop.showContextMenu(request),
    },
    approval: {
      onApprovalScroll: (cb) => desktop.onApprovalScroll(cb),
      onApprovalStorageWarning: (cb) => desktop.onApprovalStorageWarning(cb),
      onApprovalRecord: (cb) => desktop.onApprovalRecord(cb),
      showApprovalFor: (target, suspended) => desktop.showApprovalFor(target, suspended),
      positionApproval: (geometry) => desktop.positionApproval(geometry),
      focusApproval: () => desktop.focusApproval(),
    },
    shell: {
      setTheme: (theme) => desktop.setTheme(theme),
      stopServers: () => desktop.stopServers(),
      onServersChanged: (cb) => desktop.onServersChanged(cb),
      onAppConfirmation: (cb) => desktop.onAppConfirmation(cb),
      zoom: (dir) => desktop.zoom(dir),
      savePanelWidths: (widths) => desktop.savePanelWidths(widths),
      onApprovalActivity: (cb) => desktop.onApprovalActivity(cb),
      onProviderHealthChanged: (cb) => desktop.onProviderHealthChanged(cb),
    },
  };
}
