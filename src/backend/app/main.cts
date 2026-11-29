import { app, BrowserWindow, dialog, nativeTheme, safeStorage, screen } from 'electron';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import type { DesktopState, ExecutionPhase, ProviderHealth } from '../../shared/contracts/desktop-api.cjs';
import type { AppConfirmation } from '../../shared/types/chat.cjs';
import type { ProviderId } from '../../shared/types/provider.cjs';
import { AgentCore } from '../agent/core/agent-core.cjs';
import { ApprovalPolicyManager } from '../agent/security/approval-policy.cjs';
import { CodingJournal, maxBytes, maxRecords } from '../agent/coding/coding-journal.cjs';
import { CodingManager } from '../agent/coding/coding-manager.cjs';
import { outputMax, testMaxProcesses, testMemoryMiB, testTimeoutMs } from '../agent/coding/coding-process.cjs';
import { agentPresets, customRanges, executionLimits } from '../agent/execution/execution-settings.cjs';
import { workspaceLimits } from '../agent/execution/workspace-tools.cjs';
import { ChatLibraryStore } from '../chat/chat-library.cjs';
import { ChatSession } from '../chat/chat-session.cjs';
import { ProjectChat } from '../chat/project-chat.cjs';
import { OpenAiProvider, providerPresets, selectWorkspaceModel } from '../providers/ai-provider.cjs';
import { ProviderKeyStore } from '../providers/nvidia-key-store.cjs';
import { ProviderCatalogStore } from '../providers/provider-catalog-store.cjs';
import { ProviderRegistryStore } from '../providers/provider-registry-store.cjs';
import { desktopDefaults, StateStore } from '../storage/state-store.cjs';
import { ApprovalCoordinator } from './approval/approval-coordinator.cjs';
import type { ApprovalWindow } from './approval/approval-window.cjs';
import { chatRootIdentity, DesktopChats, openChatWorkspace } from './chat-desktop.cjs';
import { registerEditMenu } from './desktop-menus.cjs';
import { validateDesktopIpc } from './desktop-validation.cjs';
import { registerChatIpc } from './ipc/chat-ipc.cjs';
import { registerDesktopIpc } from './ipc/desktop-ipc.cjs';
import type { AppIpcContext } from './ipc/ipc-context.cjs';
import { registerProviderIpc } from './ipc/provider-ipc.cjs';
import { checkProvidersOnStartup } from './ipc/provider-sync.cjs';
import { registerWorkspaceIpc } from './ipc/workspace-ipc.cjs';
import { registerAppProtocol } from './protocol.cjs';
import { loadInitialPage } from './window-startup.cjs';
import { restoreBounds, WindowState } from './window-state.cjs';

const pageUrl = 'app://desktop/index.html';
const publicVersion = (JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'package.json'), 'utf8')) as { shortVersion: string }).shortVersion;
app.setAppUserModelId('com.bavastudio.aibavacoder2');

function registerIpc(
  window: BrowserWindow,
  store: StateStore,
  credentials: ProviderKeyStore,
  catalog: ProviderCatalogStore,
  providerRegistry: ProviderRegistryStore,
  view: WindowState,
): { approvalWindow: ApprovalWindow; ctx: AppIpcContext } {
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
  let choosingWorkspace = false;
  let savingSettings = false;
  let policyActivation: AbortController | undefined;
  let closing = false;
  let drained = false;
  let openingFirstChat = true;
  let libraryOpen: Promise<void> | undefined;
  let confirmation: { id: string; finish: (confirmed: boolean) => void } | undefined;
  let draftFlushed: ((saved: boolean) => void) | undefined;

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
    (libraryOpen ??= openChatWorkspace(library, currentWorkspace(), defaultMode, openingFirstChat)
      .then(() => { openingFirstChat = false; })
      .catch((error: unknown) => {
        libraryOpen = undefined;
        throw error;
      }));

  const providerHealth = new Map<ProviderId, ProviderHealth>();

  const snapshot = async (): Promise<DesktopState> => {
    const providerList = providerRegistry.list();
    const providerIds = providerList.map((item) => item.id);
    const [desktop, providerKeys] = await Promise.all([store.snapshot(), credentials.statuses(providerList)]);
    if (desktop.workspace.status === 'ready' && !(await chatRootIdentity(desktop.workspace.path).catch(() => null))) {
      desktop.workspace = { ...desktop.workspace, status: 'unavailable' };
    }
    const chatState: DesktopState['chat'] = { ...store.chatSettings(), mode: defaultMode };
    const agent = store.agentSettings();
    const modelCatalog = catalog.entries(providerIds);
    const modelLabels = catalog.labels(providerIds);
    const workspaceModels = catalog.workspaceMap(providerIds);
    const connections = catalog.connections(providerIds);
    const healthRecord: Record<string, ProviderHealth> = Object.fromEntries(
      providerIds.map((id) => {
        const tracked = providerHealth.get(id);
        if (tracked) return [id, tracked];
        const keySaved = Boolean(providerKeys[id]?.saved);
        const conn = connections[id];
        if (!keySaved) return [id, { status: 'idle' } satisfies ProviderHealth];
        if (conn) return [id, { status: 'connected', checkedAt: conn.checkedAt } satisfies ProviderHealth];
        return [id, { status: 'idle' } satisfies ProviderHealth];
      }),
    );
    const resolvedWorkspaceModel = workspaceModels[chatState.model] ??
      selectWorkspaceModel(chatState.model, true, new Map([[chatState.model, catalog.resolve(chatState.model)]]));
    return {
      ...desktop,
      chat: chatState,
      models: modelCatalog.map((item) => item.id),
      modelCatalog,
      providers: providerRegistry.summaries(),
      nvidiaKey: providerKeys.nvidia!,
      providerKeys,
      providerConnections: connections,
      providerHealth: healthRecord,
      agent,
      approval: policy.status(currentWorkspace()),
      panels: view.panels,
      serversRunning: coding.hasRunningServers(),
      configuration: {
        version: publicVersion,
        presets: agentPresets,
        ranges: customRanges,
        defaults: desktopDefaults(),
        providerPresets,
        modelLabels,
        workspaceModel: resolvedWorkspaceModel,
        workspaceModels,
        fileKiB: workspaceLimits.fileBytes / 1024,
        workspaceReadKiB: executionLimits(agent).readBytes / 1024,
        directoryEntries: workspaceLimits.results,
        testTimeoutSeconds: testTimeoutMs / 1000,
        testOutputKiB: outputMax / 1024,
        testMaxProcesses,
        testMemoryMiB,
        historySessions: maxRecords,
        historyMiB: maxBytes / 1024 ** 2,
      },
    };
  };

  const confirmInApp = (prompt: AppConfirmation): Promise<boolean> => {
    if (confirmation || closing || !window.isFocused() || window.webContents.getURL() !== pageUrl) return Promise.resolve(false);
    return new Promise((finish) => {
      const id = randomUUID();
      confirmation = { id, finish };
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
    isClosing: () => closing,
    sendDesktop,
    phase,
    validate,
    snapshot,
    abortPolicyActivation: () => policyActivation?.abort(),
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
    (workspace, paths) => {
      if (workspace !== currentWorkspace()) return;
      sendDesktop('desktop:files-changed', { workspace, paths });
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

  const ctx: AppIpcContext = {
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
    isClosing: () => closing,
    isChoosingWorkspace: () => choosingWorkspace,
    setChoosingWorkspace: (v) => { choosingWorkspace = v; },
    isSavingSettings: () => savingSettings,
    setSavingSettings: (v) => { savingSettings = v; },
    ensureLibrary,
    resetLibrary: () => { libraryOpen = undefined; },
    validate,
    sendDesktop,
    phase,
    snapshot,
    confirmInApp,
    resolveConfirmation: (id, confirmed) => {
      if (!confirmation || confirmation.id !== id) return;
      const { finish } = confirmation;
      confirmation = undefined;
      finish(confirmed && !closing && window.isFocused());
    },
    resolveDraftFlush: (saved) => { draftFlushed?.(saved); },
    setPolicyActivation: (controller) => { policyActivation = controller; },
    abortPolicyActivation: () => policyActivation?.abort(),
  };

  window.on('close', (event) => {
    if (drained) return;
    event.preventDefault();
    if (closing) return;
    closing = true;
    const flush = new Promise<boolean>((done) => { draftFlushed = done; });
    sendDesktop('desktop:flush-draft', null);
    coding.stopUndo();
    policyActivation?.abort();
    const timeout = AbortSignal.timeout(7000);
    // The renderer can acknowledge its pending debounced draft before the window disappears.
    void Promise.race([
      Promise.all([runs.stopAndWait(), flush, coding.stopServers()]).then(async ([, saved]) => {
        await approvals.waitWrites();
        return saved;
      }),
      new Promise<boolean>((done) => timeout.addEventListener('abort', () => done(false), { once: true })),
    ])
      .then(async (saved) => {
        draftFlushed = undefined;
        if (!saved && !window.isDestroyed()) {
          const answer = await dialog.showMessageBox(window, {
            type: 'warning',
            title: 'Close AI-Bava-Coder-2',
            message: 'The draft or active request could not finish saving.',
            detail: 'Keep the application open to recover the visible text.',
            buttons: ['Keep open', 'Close anyway'],
            defaultId: 0,
            cancelId: 0,
          });
          if (answer.response !== 1) { closing = false; return; }
        }
        drained = true;
        if (!window.isDestroyed()) window.close();
      })
      .catch(() => { closing = false; });
  });

  window.once('closed', () => {
    confirmation?.finish(false);
    confirmation = undefined;
    runs.stop();
    coding.stopUndo();
    void coding.stopServers();
    policyActivation?.abort();
    policy.revoke();
  });

  window.webContents.on('render-process-gone', () => {
    confirmation?.finish(false);
    confirmation = undefined;
    runs.stop();
    coding.stopUndo();
    policyActivation?.abort();
    approvals.manager.cancel();
  });

  registerDesktopIpc(ctx);
  registerWorkspaceIpc(ctx);
  registerProviderIpc(ctx);
  registerChatIpc(ctx);
  return { approvalWindow: approvals.window, ctx };
}

async function openWindow(): Promise<void> {
  const store = new StateStore(join(app.getPath('userData'), 'desktop-state.json'));
  const credentials = new ProviderKeyStore(app.getPath('userData'), safeStorage);
  const catalog = new ProviderCatalogStore(join(app.getPath('userData'), 'provider-models.json'));
  const providerRegistry = new ProviderRegistryStore(join(app.getPath('userData'), 'providers.json'));
  await Promise.all([store.load(), catalog.load(), providerRegistry.load()]);
  nativeTheme.themeSource = store.theme();
  const view = new WindowState(join(app.getPath('userData'), 'window-state.json'));
  const primary = screen.getPrimaryDisplay().workArea;
  const bounds = restoreBounds(view.bounds, screen.getAllDisplays().map((display) => display.workArea), primary);
  const window = new BrowserWindow({
    title: 'AI-Bava-Coder-2',
    icon: join(__dirname, '..', '..', '..', 'build', 'icon.ico'),
    ...bounds,
    minWidth: Math.min(720, bounds.width),
    minHeight: Math.min(540, bounds.height),
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#15181e' : '#f4f6f9',
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, 'preload', 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });
  window.webContents.on('will-navigate', (event) => event.preventDefault());
  window.removeMenu();
  window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  window.webContents.session.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
  window.webContents.session.setPermissionCheckHandler(() => false);
  registerAppProtocol(join(__dirname, '..', '..', 'frontend'), join(__dirname, '..', '..', 'shared'));
  const { approvalWindow, ctx } = registerIpc(window, store, credentials, catalog, providerRegistry, view);
  const focusMainWindow = () => {
    if (window.isDestroyed()) return;
    if (window.isMinimized()) window.restore();
    if (!approvalWindow.focusPending()) window.focus();
  };
  app.on('second-instance', focusMainWindow);
  window.once('closed', () => app.removeListener('second-instance', focusMainWindow));
  registerEditMenu(window, pageUrl);
  await loadInitialPage(window, pageUrl);
  if (!window.isDestroyed()) {
    if (view.maximized) window.maximize();
    view.bind(window, view.bounds && bounds);
    void checkProvidersOnStartup(ctx);
  }
}

if (app.requestSingleInstanceLock()) {
  app.on('window-all-closed', () => app.quit());
  app.whenReady().then(openWindow).catch((error: unknown) => {
    console.error('Failed to open AI-Bava-Coder-2:', error);
    dialog.showErrorBox('AI-Bava-Coder-2', 'The application window could not be opened.');
    app.exit(1);
  });
} else {
  app.quit();
}
