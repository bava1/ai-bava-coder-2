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
  'replaceProviderKey' | 'removeProviderKey' | 'testProvider' | 'addProvider' | 'removeProvider'
>;

export type SettingsService = SettingsProviderService &
  Pick<DesktopApi, 'saveSettings' | 'revokeApproval' | 'chatLibrary'>;

export type ShellService = Pick<
  DesktopApi,
  'setTheme' | 'stopServers' | 'onServersChanged' | 'onAppConfirmation' | 'zoom' | 'savePanelWidths' | 'onApprovalActivity' | 'onProviderHealthChanged'
>;

export interface FrontendAdapter {
  readonly explorer: ExplorerService;
  readonly review: ReviewService;
  readonly settings: SettingsService;
  readonly shell: ShellService;
  /** Transitional access for chat/workspace flows scheduled for decomposition in 0.2.5. */
  readonly rawDesktop: DesktopApi;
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
      addProvider: (input) => desktop.addProvider(input),
      removeProvider: (provider) => desktop.removeProvider(provider),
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
    rawDesktop: desktop,
  };
}
