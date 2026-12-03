import { app, safeStorage, type BrowserWindow } from 'electron';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { ExecutionPhase, ProviderHealth } from '../../../shared/contracts/desktop-api.cjs';
import type { AppConfirmation } from '../../../shared/types/chat.cjs';
import type { ProviderId } from '../../../shared/types/provider.cjs';
import { AgentCore } from '../../agent/core/agent-core.cjs';
import { ApprovalPolicyManager } from '../../agent/security/approval-policy.cjs';
import { CodingJournal } from '../../agent/coding/coding-journal.cjs';
import { CodingManager } from '../../agent/coding/coding-manager.cjs';
import { ChatLibraryStore } from '../../chat/chat-library.cjs';
import { ChatSession } from '../../chat/chat-session.cjs';
import { ProjectChat } from '../../chat/project-chat.cjs';
import { OpenAiProvider } from '../../providers/index.cjs';
import type { ProviderCatalogStore } from '../../providers/catalog/provider-catalog-store.cjs';
import type { ProviderKeyStore } from '../../providers/keys/provider-key-store.cjs';
import type { ProviderRegistryStore } from '../../providers/registry/provider-registry-store.cjs';
import type { StateStore } from '../../storage/state-store.cjs';
import { ApprovalCoordinator } from '../approval/approval-coordinator.cjs';
import { DesktopChats, openChatWorkspace } from '../ipc/handlers/chat-desktop.cjs';
import type { AppIpcContext } from '../ipc/ipc-context.cjs';
import { validateDesktopIpc } from '../ipc/ipc-validation.cjs';
import type { WindowState } from '../windows/window-state.cjs';
import { pageUrl, publicVersion } from './app-paths.cjs';
import type { AppRuntimeState } from './runtime-state.cjs';
import { createSnapshot } from './snapshot.cjs';

export interface AppStores {
  store: StateStore;
  credentials: ProviderKeyStore;
  catalog: ProviderCatalogStore;
  providerRegistry: ProviderRegistryStore;
  view: WindowState;
}

/** Creates the domain services for one main window and the IPC context that exposes them. */
export function createAppServices(window: BrowserWindow, stores: AppStores, state: AppRuntimeState): AppIpcContext {
  const { store, credentials, catalog, providerRegistry, view } = stores;
  const provider = new OpenAiProvider(
    fetch,
    120_000,
    (id) => catalog.resolve(id, (providerId) => providerRegistry.get(providerId)?.name),
    undefined,
    (id) => providerRegistry.get(id),
  );
  const sendDesktop = (channel: string, data: unknown): void => {
    if (!window.isDestroyed() && window.webContents.getURL() === pageUrl) window.webContents.send(channel, data);
  };

  const currentWorkspace = (): string | null => store.workspacePath();
  const policy = new ApprovalPolicyManager(store.approvalSettings());
  const dataDir = app.getPath('userData');
  const library = new ChatLibraryStore(join(dataDir, 'chat-library'), safeStorage);
  const defaultMode = 'coding';

  let coding!: CodingManager;
  let runs!: ProjectChat;

  const phase = (value: ExecutionPhase['phase']): void => {
    const identity = runs.identity();
    if (identity) {
      sendDesktop('desktop:execution-phase', {
        ...identity,
        id: identity.requestId,
        phase: value,
        startedAt: performance.timeOrigin + performance.now(),
      } satisfies ExecutionPhase);
    }
  };

  const ensureLibrary = (): Promise<void> =>
    (state.libraryOpen ??= openChatWorkspace(library, currentWorkspace(), defaultMode, state.openingFirstChat)
      .then(() => { state.openingFirstChat = false; })
      .catch((error: unknown) => {
        state.libraryOpen = undefined;
        throw error;
      }));

  const providerHealth = new Map<ProviderId, ProviderHealth>();
  const snapshot = createSnapshot({
    store, credentials, catalog, providerRegistry, providerHealth, policy, view, defaultMode,
    currentWorkspace,
    coding: () => coding,
  });

  const confirmInApp = (prompt: AppConfirmation): Promise<boolean> => {
    if (state.confirmation || state.closing || !window.isFocused() || window.webContents.getURL() !== pageUrl) return Promise.resolve(false);
    return new Promise((finish) => {
      const id = randomUUID();
      state.confirmation = { id, finish };
      sendDesktop('desktop:app-confirmation', { ...prompt, id });
    });
  };

  const validate = (event: Electron.IpcMainInvokeEvent, args: unknown[], expected: number): void => {
    validateDesktopIpc(event, window.webContents, pageUrl, args, expected);
  };

  // Wire approval coordinator before coding/runs; callbacks only execute during active runs.
  const approvals = new ApprovalCoordinator({
    window,
    view,
    policy,
    library,
    runs: { identity: () => runs.identity(), mayDecide: (id) => runs.mayDecide(id) } as ProjectChat,
    getCoding: () => coding,
    currentWorkspace,
    isClosing: () => state.closing,
    sendDesktop,
    phase,
    validate,
    snapshot,
    abortPolicyActivation: () => state.policyActivation?.abort(),
  });

  coding = new CodingManager(
    approvals.manager,
    new CodingJournal(join(dataDir, 'coding-history.bin'), safeStorage),
    join(dataDir, 'coding-process-temp'),
    (result) => {
      const identity = runs.identity();
      if (identity) sendDesktop('desktop:test-run', { ...result, ...identity });
      phase('workspace');
    },
    undefined,
    (workspace, current) => policy.begin(workspace, current, approvals.manager),
    (entry) => sendDesktop('desktop:approval-activity', { entry, identity: runs.identity() }),
    (workspace, paths, changes) => {
      if (workspace !== currentWorkspace()) return;
      sendDesktop('desktop:files-changed', { workspace, paths, changes });
      if (paths.length) void ensureLibrary().then(() => library.serial(() => library.noteFilesChanged(workspace))).catch(() => undefined);
    },
    (workspace) => { if (workspace === currentWorkspace()) phase('tests'); },
    (running) => sendDesktop('desktop:servers-changed', running),
  );

  const chat = new ChatSession(
    provider,
    (providerId = 'nvidia') => credentials.read(providerId, providerRegistry.get(providerId)?.name),
    new AgentCore(provider),
    coding,
    (id) => catalog.resolve(id, (providerId) => providerRegistry.get(providerId)?.name),
    (id) => providerRegistry.get(id),
  );
  runs = new ProjectChat(library, chat);
  const desktopChats = new DesktopChats(window, library, runs, defaultMode, ensureLibrary, () => credentials.readAll(providerRegistry.list()), confirmInApp);

  return {
    window,
    pageUrl,
    publicVersion,
    defaultMode,
    store,
    credentials,
    catalog,
    providerRegistry,
    view,
    policy,
    coding,
    chat,
    library,
    runs,
    desktopChats,
    approvals,
    removingProviders: new Set<ProviderId>(),
    providerRefreshes: new Map<ProviderId, AbortController>(),
    providerHealth,
    currentWorkspace,
    isClosing: () => state.closing,
    isChoosingWorkspace: () => state.choosingWorkspace,
    setChoosingWorkspace: (v) => { state.choosingWorkspace = v; },
    isSavingSettings: () => state.savingSettings,
    setSavingSettings: (v) => { state.savingSettings = v; },
    ensureLibrary,
    resetLibrary: () => { state.libraryOpen = undefined; },
    validate,
    sendDesktop,
    phase,
    snapshot,
    confirmInApp,
    resolveConfirmation: (id, confirmed) => {
      if (!state.confirmation || state.confirmation.id !== id) return;
      const { finish } = state.confirmation;
      state.confirmation = undefined;
      finish(confirmed && !state.closing && window.isFocused());
    },
    resolveDraftFlush: (saved) => { state.draftFlushed?.(saved); },
    setPolicyActivation: (controller) => { state.policyActivation = controller; },
    abortPolicyActivation: () => state.policyActivation?.abort(),
  };
}
