import { app, BrowserWindow, dialog, ipcMain, nativeTheme, protocol, safeStorage, screen } from 'electron';
import type { IpcMainInvokeEvent } from 'electron';
import { readFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { AgentCore } from '../agent/core/agent-core.cjs';
import { ApprovalManager, type Review } from '../agent/security/approval-manager.cjs';
import { ApprovalPolicyManager, parseApprovalSettings } from '../agent/security/approval-policy.cjs';
import { ApprovalWindow } from './approval/approval-window.cjs';
import { InlineApproval } from './approval/inline-approval.cjs';
import { approvalDetails } from '../approval/approval-history.cjs';
import { WorkspaceRoot } from '../agent/security/workspace-security.cjs';
import { CodingManager } from '../agent/coding/coding-manager.cjs';
import { CodingJournal, maxBytes, maxRecords } from '../agent/coding/coding-journal.cjs';
import { agentPresets, customRanges, executionLimits, parseAgentSettings } from '../agent/execution/execution-settings.cjs';
import { outputMax, testMaxProcesses, testMemoryMiB, testTimeoutMs } from '../agent/coding/coding-process.cjs';
import { workspaceLimits } from '../agent/execution/workspace-tools.cjs';
import { ChatSession } from '../chat/chat-session.cjs';
import { ChatLibraryStore } from '../chat/chat-library.cjs';
import { chatRootIdentity, DesktopChats, openChatLink, openChatWorkspace, parseProjectRequest } from './chat-desktop.cjs';
import { ProjectChat } from '../chat/project-chat.cjs';
import { createDemoReply } from '../chat/demo-chat.cjs';
import type { DesktopState, ExecutionPhase, NvidiaKeyResult, ProviderMutationResult, ProviderTestResult, SelectWorkspaceResult } from '../../shared/contracts/desktop-api.cjs';
import type { AppConfirmation, ChatApproval, ChatTarget } from '../chat/chat-data.cjs';
import { parseChatSettings, parseRequestId, validateDesktopIpc } from './desktop-validation.cjs';
import { ChatError, isRecord } from '../providers/llm-provider.cjs';
import { ProviderKeyStore } from '../providers/nvidia-key-store.cjs';
import { ProviderCatalogStore } from '../providers/provider-catalog-store.cjs';
import { ProviderRegistryStore } from '../providers/provider-registry-store.cjs';
import { OpenAiProvider, defaultAiModel, providerOfModel, providerPresets, selectWorkspaceModel, testProviderConnection } from '../providers/ai-provider.cjs';
import type { ProviderId } from '../providers/ai-provider.cjs';
import { desktopDefaults, isThemeSource, parseSettings, StateStore } from '../storage/state-store.cjs';
import { promptForProviderKey } from './windows-key-prompt.cjs';
import { loadInitialPage } from './window-startup.cjs';
import { checkDirectory } from '../workspace/workspace.cjs';
import { browseWorkspace } from '../workspace/workspace-explorer.cjs';
import { copyChatText, desktopMenu, registerEditMenu } from './desktop-menus.cjs';
import { parsePanelWidths, restoreBounds, WindowState } from './window-state.cjs';

const pageUrl = 'app://desktop/index.html';
const publicVersion = (JSON.parse(readFileSync(join(__dirname, '..', '..', '..', 'package.json'), 'utf8')) as { shortVersion: string }).shortVersion;
app.setAppUserModelId('com.bavastudio.aibavacoder2');

const assets = new Map([
  ['/index.html', 'text/html; charset=utf-8'],
  ['/styles.css', 'text/css; charset=utf-8'],
  ['/highlight.css', 'text/css; charset=utf-8'],
  ['/highlight-light.css', 'text/css; charset=utf-8'],
  ['/highlight.min.js', 'text/javascript; charset=utf-8'],
  ['/index.mjs', 'text/javascript; charset=utf-8'],
  ['/project-explorer.mjs', 'text/javascript; charset=utf-8'],
  ['/coding-review.mjs', 'text/javascript; charset=utf-8'],
  ['/chat-markdown.mjs', 'text/javascript; charset=utf-8'],
  ['/settings-center.mjs', 'text/javascript; charset=utf-8'],
  ['/desktop-ux.mjs', 'text/javascript; charset=utf-8'],
  ['/panel-layout.mjs', 'text/javascript; charset=utf-8'],
  ['/chat-ux.mjs', 'text/javascript; charset=utf-8'],
  ['/chat-library-ui.mjs', 'text/javascript; charset=utf-8'],
  ['/popup-menu.mjs', 'text/javascript; charset=utf-8'],
  ['/ui-controls.mjs', 'text/javascript; charset=utf-8'],
]);

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true } },
]);

function registerAssets(): void {
  const csp = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'";
  protocol.handle('app', async (request) => {
    const url = new URL(request.url);
    const contentType = assets.get(url.pathname);
    if (request.method !== 'GET' || url.host !== 'desktop' || !contentType) {
      return new Response(null, { status: 404 });
    }
    const content = await readFile(join(__dirname, '..', '..', 'renderer', url.pathname.slice(1)), 'utf8');
    return new Response(content, {
      headers: { 'Content-Type': contentType, 'X-Content-Type-Options': 'nosniff',
        ...(url.pathname === '/index.html' && { 'Content-Security-Policy': csp }) },
    });
  });
}

function registerIpc(
  window: BrowserWindow,
  store: StateStore,
  credentials: ProviderKeyStore,
  catalog: ProviderCatalogStore,
  providerRegistry: ProviderRegistryStore,
  view: WindowState,
): ApprovalWindow {
  const provider = new OpenAiProvider(
    fetch,
    120_000,
    (id) => catalog.resolve(id, (providerId) => providerRegistry.get(providerId)?.name),
    undefined,
    (id) => providerRegistry.get(id),
  );
  function sendDesktop(channel: string, data: unknown): void {
    if (!window.isDestroyed() && window.webContents.getURL() === pageUrl) window.webContents.send(channel, data);
  }
  let choosingWorkspace = false;
  let savingSettings = false;
  let policyActivation: AbortController | undefined;
  let closing = false;
  let drained = false;
  function phase(value: ExecutionPhase['phase']): void {
    const identity = runs.identity();
    if (identity) sendDesktop('desktop:execution-phase', {
      ...identity, id: identity.requestId, phase: value, startedAt: performance.timeOrigin + performance.now(),
    } satisfies ExecutionPhase);
  }
  const currentWorkspace = (): string | null => store.workspacePath();
  const policy = new ApprovalPolicyManager(store.approvalSettings());
  const sameChat = (a?: ChatTarget, b?: ChatTarget) => Boolean(a && b && a.chatId === b.chatId && a.workspaceId === b.workspaceId);
  let displayedChat: ChatTarget | undefined;
  let undoChat: ChatTarget | undefined;
  let activePolicy = false;
  let inlinePending: { target: ChatTarget; record: ChatApproval; review: Review; policyRevision: number } | undefined;
  let acceptedApproval: { target: ChatTarget; record: ChatApproval; callId?: string } | undefined;
  let approvalWrites: Promise<void> = Promise.resolve();
  const visibleApproval = () => Boolean(inlinePending && !closing && sameChat(inlinePending.target, library.selectedChat()) &&
    sameChat(inlinePending.target, displayedChat));
  function recordApproval(target: ChatTarget, record: ChatApproval): Promise<void> {
    const write = library.serial(() => library.recordApproval(target, record)).then(() =>
      sendDesktop('desktop:approval-record', { target, record }));
    approvalWrites = write.catch(() => sendDesktop('desktop:approval-storage-warning', 'An approval status could not be saved.'));
    return write;
  }
  const approval: ApprovalManager = new ApprovalManager((review, outcome) => {
    if (!review) {
      if (activePolicy) {
        activePolicy = false;
        approvalWindow.publish(null);
      } else if (inlinePending) {
        const { target, record, review: completed } = inlinePending;
        inlinePending = undefined;
        inlineApproval.publish(null);
        const status = outcome === 'once' || outcome === 'session' ? 'approved' : outcome === 'reject' ? 'rejected' : 'cancelled';
        const terminal = { ...record, status, details: approvalDetails(completed) } satisfies ChatApproval;
        if (status === 'approved') acceptedApproval = { target, record: terminal, callId: completed.toolCallId };
        void recordApproval(target, terminal).catch(() => undefined);
        phase('workspace');
      }
      return;
    }
    if (review.kind === 'policy') {
      approvalWindow.publish(review);
      activePolicy = true;
      return;
    }
    const run = runs.identity();
    const target = run ?? undoChat;
    if (!target || (run ? !review.toolCallId || !runs.mayDecide(run) : review.kind !== 'undo')) {
      throw new ChatError('This approval has no active chat operation.');
    }
    const record: ChatApproval = { id: review.id, requestId: run?.requestId, kind: review.kind, at: Date.now(), status: 'pending' };
    const pending = { target, record, review, policyRevision: policy.revision() };
    inlinePending = pending;
    phase('approval');
    void recordApproval(target, record).then(() => {
      if (inlinePending === pending) inlineApproval.publish(review);
    }).catch(() => { if (inlinePending === pending) approval.cancel(); });
  });
  const approvalWindow = new ApprovalWindow(window, (review, decision) =>
    approval.choose(review.id, review.fingerprint, decision, () => {
      if (currentWorkspace() !== review.workspace) throw new ChatError('The Workspace selection changed.');
      return true;
    }));
  const inlineApproval = new InlineApproval(window, () => view.panels, visibleApproval,
    (delta) => sendDesktop('desktop:approval-scroll', delta), async (review, decision) => {
      const assertCurrent = () => {
        const pending = inlinePending;
        if (!pending || pending.review.id !== review.id || pending.review.fingerprint !== review.fingerprint ||
            pending.review.toolCallId !== review.toolCallId || !visibleApproval() ||
            currentWorkspace() !== review.workspace || pending.policyRevision !== policy.revision() ||
            (pending.record.requestId ? !runs.mayDecide({ ...pending.target, requestId: pending.record.requestId }) :
              !coding.undoing() || pending.target !== undoChat)) throw new ChatError('This approval is no longer current.');
        return true;
      };
      assertCurrent();
      await approval.choose(review.id, review.fingerprint, decision, assertCurrent);
    }, () => approval.cancel());
  function recordOperationResult(result: NonNullable<ChatApproval['result']>, callId?: string, requestId?: string): void {
    const accepted = acceptedApproval;
    if (!accepted || accepted.callId !== callId || accepted.record.requestId !== requestId) return;
    acceptedApproval = undefined;
    void recordApproval(accepted.target, { ...accepted.record, result }).catch(() => undefined);
  }
  const dataDir = app.getPath('userData');
  const coding = new CodingManager(
    approval, new CodingJournal(join(dataDir, 'coding-history.bin'), safeStorage), join(dataDir, 'coding-process-temp'),
    (result) => { const identity = runs.identity(); if (identity) sendDesktop('desktop:test-run', { ...result, ...identity }); phase('workspace'); },
    undefined, (workspace, current) => policy.begin(workspace, current, approval),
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
  const library = new ChatLibraryStore(join(dataDir, 'chat-library'), safeStorage);
  const runs = new ProjectChat(library, chat);
  const defaultMode = 'coding';
  let openingFirstChat = true;
  let libraryOpen: Promise<void> | undefined;
  function ensureLibrary(): Promise<void> {
    return libraryOpen ??= openChatWorkspace(library, currentWorkspace(), defaultMode, openingFirstChat)
      .then(() => { openingFirstChat = false; })
      .catch((error: unknown) => {
        libraryOpen = undefined;
        throw error;
      });
  }
  let confirmation: { id: string; finish: (confirmed: boolean) => void } | undefined;
  function confirmInApp(prompt: AppConfirmation): Promise<boolean> {
    if (confirmation || closing || !window.isFocused() || window.webContents.getURL() !== pageUrl) return Promise.resolve(false);
    return new Promise((finish) => {
      const id = randomUUID();
      confirmation = { id, finish };
      sendDesktop('desktop:app-confirmation', { ...prompt, id });
    });
  }
  const desktopChats = new DesktopChats(window, library, runs, defaultMode, ensureLibrary, () => credentials.readAll(providerRegistry.list()), confirmInApp);
  let draftFlushed: ((saved: boolean) => void) | undefined;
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
    void Promise.race([Promise.all([runs.stopAndWait(), flush, coding.stopServers()]).then(async ([, saved]) => {
      await approvalWrites;
      return saved;
    }),
      new Promise<boolean>((done) => timeout.addEventListener('abort', () => done(false), { once: true }))]).then(async (saved) => {
      draftFlushed = undefined;
      if (!saved && !window.isDestroyed()) {
        const answer = await dialog.showMessageBox(window, {
          type: 'warning', title: 'Close AI-Bava-Coder-2', message: 'The draft or active request could not finish saving.',
          detail: 'Keep the application open to recover the visible text.', buttons: ['Keep open', 'Close anyway'],
          defaultId: 0, cancelId: 0,
        });
        if (answer.response !== 1) { closing = false; return; }
      }
      drained = true;
      if (!window.isDestroyed()) window.close();
    }).catch(() => { closing = false; });
  });
  window.once('closed', () => { confirmation?.finish(false); confirmation = undefined; runs.stop(); coding.stopUndo(); void coding.stopServers(); policyActivation?.abort(); policy.revoke(); });
  window.webContents.on('render-process-gone', () => {
    confirmation?.finish(false);
    confirmation = undefined;
    runs.stop();
    coding.stopUndo();
    policyActivation?.abort();
    approval.cancel();
  });

  function validate(event: IpcMainInvokeEvent, args: unknown[], expected: number): void {
    validateDesktopIpc(event, window.webContents, pageUrl, args, expected);
  }

  async function snapshot(): Promise<DesktopState> {
    const providerList = providerRegistry.list();
    const providerIds = providerList.map((item) => item.id);
    const [desktop, providerKeys] = await Promise.all([store.snapshot(), credentials.statuses(providerList)]);
    if (desktop.workspace.status === 'ready' && !await chatRootIdentity(desktop.workspace.path).catch(() => null)) {
      desktop.workspace = { ...desktop.workspace, status: 'unavailable' };
    }
    const chat: DesktopState['chat'] = { ...store.chatSettings(), mode: defaultMode };
    const agent = store.agentSettings();
    const modelCatalog = catalog.entries(providerIds);
    const modelLabels = catalog.labels(providerIds);
    const workspaceModels = catalog.workspaceMap(providerIds);
    const resolvedWorkspaceModel = workspaceModels[chat.model] ?? selectWorkspaceModel(chat.model, true, new Map([[chat.model, catalog.resolve(chat.model)]]));
    return { ...desktop, chat, models: modelCatalog.map((item) => item.id), modelCatalog,
      providers: providerRegistry.summaries(), nvidiaKey: providerKeys.nvidia!,
      providerKeys, providerConnections: catalog.connections(providerIds), agent, approval: policy.status(currentWorkspace()),
      panels: view.panels, serversRunning: coding.hasRunningServers(),
      configuration: { version: publicVersion, presets: agentPresets, ranges: customRanges, defaults: desktopDefaults(),
        providerPresets, modelLabels, workspaceModel: resolvedWorkspaceModel, workspaceModels, fileKiB: workspaceLimits.fileBytes / 1024,
        workspaceReadKiB: executionLimits(agent).readBytes / 1024, directoryEntries: workspaceLimits.results,
        testTimeoutSeconds: testTimeoutMs / 1000, testOutputKiB: outputMax / 1024, testMaxProcesses, testMemoryMiB,
        historySessions: maxRecords, historyMiB: maxBytes / 1024 ** 2 } };
  }

  ipcMain.handle('desktop:get-state', (event, ...args: unknown[]) => {
    validate(event, args, 0);
    return snapshot();
  });
  ipcMain.handle('desktop:set-theme', async (event, ...args: unknown[]) => {
    validate(event, args, 1);
    if (savingSettings || !isThemeSource(args[0])) throw new ChatError('Theme is unavailable or a settings operation is pending.');
    savingSettings = true;
    try {
      await store.setTheme(args[0]);
      nativeTheme.themeSource = store.theme();
      return await snapshot();
    } finally { savingSettings = false; }
  });
  ipcMain.handle('desktop:context-menu', (event, ...args: unknown[]) => {
    validate(event, args, 1);
    return desktopMenu(window, args[0], currentWorkspace);
  });
  ipcMain.handle('desktop:copy-chat', (event, ...args: unknown[]) => {
    validate(event, args, 1);
    return copyChatText(window, args[0]);
  });
  ipcMain.handle('desktop:draft-flushed', (event, ...args: unknown[]) => {
    validate(event, args, 1);
    draftFlushed?.(args[0] === true);
  });
  ipcMain.handle('desktop:chat-library', async (event, ...args: unknown[]) => {
    validate(event, args, 1);
    const result = await desktopChats.action(args[0]);
    inlineApproval.layout();
    return result;
  });
  ipcMain.handle('desktop:approval-ui', (event, ...args: unknown[]) => {
    validate(event, args, 3);
    const [workspaceId, chatId, suspended] = args;
    if (typeof suspended !== 'boolean') throw new ChatError('Invalid approval display state.');
    const target = { workspaceId: parseRequestId(workspaceId), chatId: parseRequestId(chatId) };
    if (!sameChat(target, library.selectedChat())) return;
    displayedChat = target;
    inlineApproval.suspend(suspended);
  });
  ipcMain.handle('desktop:focus-approval', (event, ...args: unknown[]) => {
    validate(event, args, 0);
    inlineApproval.focus();
  });
  ipcMain.on('desktop:approval-position', (event, ...args: unknown[]) => {
    try { validate(event, args, 1); } catch { return; }
    const [value] = args;
    if (value === null) { inlineApproval.position(null); return; }
    if (!isRecord(value) || Object.keys(value).length !== 7 || !inlinePending || value.id !== inlinePending.review.id || !visibleApproval()) return;
    const { x, y, width, height, top, bottom } = value;
    const coordinate = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 100_000;
    if (!coordinate(x) || !coordinate(y) || !coordinate(width) || !coordinate(height) || !coordinate(top) || !coordinate(bottom) ||
        width <= 0 || height <= 0 || height > 320 || top >= bottom) return;
    inlineApproval.position({ id: inlinePending.review.id, x, y, width, height, top, bottom });
  });
  ipcMain.handle('desktop:app-confirmation-result', (event, ...args: unknown[]) => {
    validate(event, args, 2);
    if (!confirmation || confirmation.id !== parseRequestId(args[0]) || typeof args[1] !== 'boolean') return;
    const { finish } = confirmation;
    confirmation = undefined;
    finish(args[1] && !closing && window.isFocused());
  });
  ipcMain.handle('desktop:drop-attachments', (event, ...args: unknown[]) => {
    validate(event, args, 1);
    return desktopChats.attachments(args[0], false);
  });
  ipcMain.handle('desktop:paste-image', (event, ...args: unknown[]) => {
    validate(event, args, 1);
    return desktopChats.attachments(args[0], true);
  });
  ipcMain.handle('desktop:chat-link', (event, ...args: unknown[]) => {
    validate(event, args, 1);
    return openChatLink(window, args[0], confirmInApp);
  });
  ipcMain.handle('desktop:zoom', (event, ...args: unknown[]) => {
    validate(event, args, 1);
    const direction = args[0];
    if (direction !== -1 && direction !== 0 && direction !== 1) throw new ChatError('Invalid zoom action.');
    const zoom = view.zoom(window, direction);
    inlineApproval.layout();
    return zoom;
  });
  ipcMain.handle('desktop:panel-widths', (event, ...args: unknown[]) => {
    validate(event, args, 1);
    const widths = parsePanelWidths(args[0]);
    if (!widths) throw new ChatError('Invalid panel widths.');
    view.resizePanels(widths);
    inlineApproval.layout();
  });

  ipcMain.handle('desktop:list-project-files', (event, ...args: unknown[]) => {
    validate(event, args, 1);
    return browseWorkspace(() => store.workspacePath(), 'directory', args[0]);
  });

  ipcMain.handle('desktop:preview-project-file', (event, ...args: unknown[]) => {
    validate(event, args, 2);
    return browseWorkspace(() => store.workspacePath(), 'file', args[0], args[1]);
  });

  ipcMain.handle('desktop:coding-history', (event, ...args: unknown[]) => {
    validate(event, args, 0);
    const workspace = currentWorkspace();
    return workspace ? coding.history(workspace) : [];
  });

  ipcMain.handle('desktop:undo-coding', async (event, ...args: unknown[]) => {
    validate(event, args, 0);
    const workspace = currentWorkspace();
    const target = library.selectedChat();
    if (!workspace || !target || choosingWorkspace || savingSettings || closing || runs.identity() || coding.undoing()) {
      throw new ChatError('Open a Workspace and wait for the active request to finish.');
    }
    undoChat = target;
    try {
      const undone = await coding.undo(workspace, currentWorkspace);
      if (undone) recordOperationResult({ status: 'restored' });
      return undone;
    } catch (error) {
      recordOperationResult({ status: 'failed' });
      throw error;
    }
    finally { undoChat = undefined; }
  });
  ipcMain.handle('desktop:revoke-approval', (event, ...args: unknown[]) => {
    validate(event, args, 0);
    policyActivation?.abort();
    policy.revoke();
    approval.cancel();
    return snapshot();
  });
  async function selectWorkspace(selected?: string | null, forget = false): Promise<SelectWorkspaceResult> {
    if (runs.identity()) throw new ChatError('Wait for the active task to finish or stop it before switching Workspace.');
    if (choosingWorkspace || savingSettings || closing || coding.undoing()) return { outcome: 'cancelled' };
    choosingWorkspace = true;
    try {
      if (selected === undefined) {
        const { workspace } = await store.snapshot();
        const result = await dialog.showOpenDialog(window, {
          title: 'Open Workspace Folder', properties: ['openDirectory'],
          defaultPath: workspace.status === 'ready' ? workspace.path : undefined,
        });
        if (result.canceled || result.filePaths[0] === undefined) return { outcome: 'cancelled' };
        selected = result.filePaths[0];
      }

      let path = selected;
      if (selected !== null && !forget) {
        try {
          path = resolve(await checkDirectory(selected));
          await chatRootIdentity(path);
        } catch {
          throw new ChatError('This Workspace folder is unavailable. Choose another folder or General Chats.');
        }
      }
      const previous = currentWorkspace();
      await libraryOpen?.catch(() => undefined);
      if (forget && path !== null) await store.forgetWorkspace(path);
      else await store.setWorkspace(path);
      if (previous !== currentWorkspace() || !forget) {
        chat.workspaceChanged();
        policyActivation?.abort();
        policy.revoke();
        libraryOpen = undefined;
        await ensureLibrary().catch(() => undefined);
      }
      return { outcome: 'selected', state: await snapshot() };
    } finally {
      choosingWorkspace = false;
    }
  }
  ipcMain.handle('desktop:select-workspace', (event, ...args: unknown[]) => {
    validate(event, args, 0);
    return selectWorkspace();
  });
  ipcMain.handle('desktop:switch-workspace', (event, ...args: unknown[]) => {
    validate(event, args, 1);
    return selectWorkspace(args[0] === null ? null : store.recentWorkspace(args[0]));
  });
  ipcMain.handle('desktop:forget-workspace', (event, ...args: unknown[]) => {
    validate(event, args, 1);
    return selectWorkspace(store.recentWorkspace(args[0]), true);
  });
  ipcMain.handle('desktop:drop-workspace', (event, ...args: unknown[]) => {
    validate(event, args, 1);
    const path = args[0];
    if (typeof path !== 'string' || !isAbsolute(path) || path.length > 1024 || path.includes('\0') || !window.isFocused()) {
      throw new ChatError('Drop a local Workspace folder.');
    }
    return selectWorkspace(path);
  });

  const removingProviders = new Set<ProviderId>();
  const providerRefreshes = new Map<ProviderId, AbortController>();
  ipcMain.handle('desktop:save-settings', async (event, ...args: unknown[]) => {
    validate(event, args, 1);
    if (savingSettings || choosingWorkspace) throw new ChatError('Another settings operation is pending.');
    const input = args[0];
    const settings = parseSettings(input);
    const chatSettings = isRecord(input) && input.chat !== undefined ? parseChatSettings(input.chat) : undefined;
    if (chatSettings && (!providerRegistry.get(providerOfModel(chatSettings.model)) || removingProviders.has(providerOfModel(chatSettings.model)))) {
      throw new ChatError('The selected provider is unavailable. Choose another model in Settings.');
    }
    const agentSettings = isRecord(input) && input.agent !== undefined ? parseAgentSettings(input.agent) : undefined;
    const requestedApproval = isRecord(input) && input.approval !== undefined ? parseApprovalSettings(input.approval) : undefined;
    const operating = runs.identity() || coding.undoing();
    if (requestedApproval && operating && policy.changed(requestedApproval)) throw new ChatError('Wait for the active operation to finish.');
    const approvalSettings = operating ? undefined : requestedApproval;
    savingSettings = true;
    try {
      let pending: Awaited<ReturnType<ApprovalPolicyManager['prepare']>> | undefined;
      if (approvalSettings) {
        policyActivation = new AbortController();
        const signal = AbortSignal.any([policyActivation.signal, AbortSignal.timeout(120_000)]);
        const workspace = currentWorkspace();
        let identity: string | undefined;
        if (workspace && (approvalSettings.mode === 'full' ||
            (approvalSettings.mode === 'auto' && Object.values(approvalSettings.automatic).some(Boolean)))) {
          const root = await WorkspaceRoot.open(workspace, signal);
          try { identity = root.identity(); } finally { root.close(); }
        }
        pending = await policy.prepare(approvalSettings, workspace, identity, approval, signal);
      }
      await store.setSettings(settings, chatSettings, agentSettings, approvalSettings);
      nativeTheme.themeSource = store.theme();
      pending?.apply(currentWorkspace());
      return await snapshot();
    } finally {
      policyActivation = undefined;
      savingSettings = false;
    }
  });

  async function syncProviderCatalog(providerId: ProviderId): Promise<void> {
    const target = providerRegistry.get(providerId);
    if (!target || removingProviders.has(providerId)) throw new ChatError('Select a configured AI provider.');
    providerRefreshes.get(providerId)?.abort();
    const refresh = new AbortController();
    providerRefreshes.set(providerId, refresh);
    const isCurrent = () => !refresh.signal.aborted && providerRefreshes.get(providerId) === refresh &&
      !removingProviders.has(providerId) && Boolean(providerRegistry.get(providerId));
    try {
      const key = await credentials.read(target.id, target.name);
      if (!key) throw new ChatError(`Add an ${target.name} API key first.`);
      refresh.signal.throwIfAborted();
      const result = await testProviderConnection(target, key, AbortSignal.any([refresh.signal, AbortSignal.timeout(25_000)]));
      await catalog.saveProvider(target.id, result.models, result.checkedAt, isCurrent);
      if (!isCurrent()) throw new ChatError('This catalog refresh was superseded.');
    } finally {
      if (providerRefreshes.get(providerId) === refresh) providerRefreshes.delete(providerId);
    }
  }

  let changingKey = false;
  async function manageKey(providerId: ProviderId, action: () => Promise<string | undefined>): Promise<NvidiaKeyResult> {
    const target = providerRegistry.get(providerId);
    if (!target) throw new ChatError('Select a configured AI provider.');
    if (removingProviders.has(providerId)) throw new ChatError('This provider is being removed.');
    const keyStore = credentials.for(target.id, target.name);
    const providerName = target.name;
    if (changingKey) return { status: await keyStore.status(), error: 'Another key operation is in progress.' };
    changingKey = true;
    try {
      const warning = await action();
      return { status: await keyStore.status(), state: await snapshot(), ...(warning ? { error: warning } : {}) };
    } catch (error) {
      return {
        status: await keyStore.status(),
        state: await snapshot(),
        error: error instanceof ChatError ? error.message : `Could not update the ${providerName} API key.`,
      };
    } finally {
      changingKey = false;
    }
  }

  async function replaceKeyFor(providerId: ProviderId): Promise<NvidiaKeyResult> {
    const target = providerRegistry.get(providerId);
    if (!target) throw new ChatError('Select a configured AI provider.');
    const keyStore = credentials.for(target.id, target.name);
    const providerName = target.name;
    return manageKey(target.id, async () => {
      if ((await keyStore.status()).availability === 'unavailable') {
        throw new ChatError(`Protected storage is unavailable. The ${providerName} API key cannot be saved.`);
      }
      if (!window.isFocused()) throw new ChatError('Activate AI-Bava-Coder-2 before entering an API key.');
      const key = await promptForProviderKey(window, target);
      if (key !== null) {
        await keyStore.replace(key);
        runs.stop();
        try {
          await syncProviderCatalog(target.id);
        } catch (error) {
          return error instanceof ChatError ? error.message : `Key saved, but could not load ${providerName} models.`;
        }
      }
      return undefined;
    });
  }

  async function removeKeyFor(providerId: ProviderId): Promise<NvidiaKeyResult> {
    const target = providerRegistry.get(providerId);
    if (!target) throw new ChatError('Select a configured AI provider.');
    const keyStore = credentials.for(target.id, target.name);
    const providerName = target.name;
    return manageKey(target.id, async () => {
      const confirmation = await dialog.showMessageBox(window, {
        type: 'question',
        title: `Remove ${providerName} API key`,
        message: `Remove the saved ${providerName} API key?`,
        buttons: ['Cancel', 'Remove'],
        defaultId: 0,
        cancelId: 0,
      });
      if (confirmation.response === 1) {
        providerRefreshes.get(providerId)?.abort();
        await keyStore.remove();
        runs.stop();
      }
      return undefined;
    });
  }

  ipcMain.handle('desktop:replace-nvidia-key', (event, ...args: unknown[]) => {
    validate(event, args, 0);
    return replaceKeyFor('nvidia');
  });

  ipcMain.handle('desktop:remove-nvidia-key', (event, ...args: unknown[]) => {
    validate(event, args, 0);
    return removeKeyFor('nvidia');
  });

  ipcMain.handle('desktop:replace-provider-key', (event, ...args: unknown[]) => {
    validate(event, args, 1);
    const target = providerRegistry.get(args[0]);
    if (!target) throw new ChatError('Select a configured AI provider.');
    return replaceKeyFor(target.id);
  });

  ipcMain.handle('desktop:remove-provider-key', (event, ...args: unknown[]) => {
    validate(event, args, 1);
    const target = providerRegistry.get(args[0]);
    if (!target) throw new ChatError('Select a configured AI provider.');
    return removeKeyFor(target.id);
  });

  ipcMain.handle('desktop:test-provider', async (event, ...args: unknown[]): Promise<ProviderTestResult> => {
    validate(event, args, 1);
    const target = providerRegistry.get(args[0]);
    if (!target) throw new ChatError('Select a configured AI provider.');
    const providerId = target.id;
    try {
      await syncProviderCatalog(providerId);
      const state = await snapshot();
      return { ok: true, status: state.providerConnections[providerId], state };
    } catch (error) {
      return {
        ok: false,
        status: catalog.connections([providerId])[providerId] ?? null,
        error: error instanceof ChatError ? error.message : `Could not connect to ${target.name}.`,
      };
    }
  });

  ipcMain.handle('desktop:add-provider', async (event, ...args: unknown[]): Promise<ProviderMutationResult> => {
    validate(event, args, 1);
    if (changingKey || savingSettings) return { ok: false, error: 'Wait for the pending settings operation to finish.' };
    if (!isRecord(args[0])) return { ok: false, error: 'Invalid provider configuration.' };
    try {
      const added = await providerRegistry.add({
        ...(typeof args[0].presetId === 'string' && { presetId: args[0].presetId }),
        name: typeof args[0].name === 'string' ? args[0].name : '',
        ...(typeof args[0].baseUrl === 'string' && { baseUrl: args[0].baseUrl }),
      });
      const state = await snapshot();
      const summary = state.providers.find((item) => item.id === added.id);
      return { ok: true, ...(summary ? { provider: summary } : {}), state };
    } catch (error) {
      return { ok: false, error: error instanceof ChatError ? error.message : 'Could not add the AI provider.' };
    }
  });

  ipcMain.handle('desktop:remove-provider', async (event, ...args: unknown[]): Promise<ProviderMutationResult> => {
    validate(event, args, 1);
    if (changingKey || savingSettings) return { ok: false, error: 'Wait for the pending settings operation to finish.' };
    const target = providerRegistry.get(args[0]);
    if (!target || target.builtin) {
      return { ok: false, error: 'Built-in NVIDIA and OpenRouter providers cannot be removed.' };
    }
    if (removingProviders.has(target.id)) return { ok: false, error: 'This provider is already being removed.' };
    removingProviders.add(target.id);
    try {
      const confirmation = await dialog.showMessageBox(window, {
        type: 'question',
        title: `Remove ${target.name}`,
        message: `Remove provider "${target.name}"?`,
        detail: 'This deletes the provider entry, its saved API key, and its cached model list.',
        buttons: ['Cancel', 'Remove'],
        defaultId: 0,
        cancelId: 0,
      });
      if (confirmation.response !== 1) return { ok: false };
      if (changingKey || savingSettings) return { ok: false, error: 'Wait for the pending settings operation to finish.' };
      providerRefreshes.get(target.id)?.abort();
      runs.stop();
      await credentials.remove(target.id);
      await catalog.removeProvider(target.id);
      await providerRegistry.remove(target.id);
      await store.resetProviderModel(target.id, defaultAiModel);
      return { ok: true, state: await snapshot() };
    } catch (error) {
      return { ok: false, error: error instanceof ChatError ? error.message : `Could not remove ${target.name}.` };
    } finally {
      removingProviders.delete(target.id);
    }
  });

  ipcMain.handle('desktop:start-chat', async (event, ...args: unknown[]) => {
    validate(event, args, 1);
    const request = parseProjectRequest(args[0]);
    await ensureLibrary();
    if (choosingWorkspace || savingSettings || coding.undoing() || closing) return { error: 'Finish settings, Workspace selection or recovery before sending.' };
    const path = currentWorkspace();
    const identity = { chatId: request.chatId, workspaceId: request.workspaceId, requestId: request.id };
    const preferredApproval = store.approvalSettings();
    if (path && store.chatSettings().mode === 'coding' &&
        (preferredApproval.mode === 'full' ||
          (preferredApproval.mode === 'auto' && Object.values(preferredApproval.automatic).some(Boolean)))) {
      const checkSignal = AbortSignal.timeout(120_000);
      const rootIdentity = await chatRootIdentity(path).catch(() => undefined);
      if (rootIdentity && policy.status(path, rootIdentity).effective !== preferredApproval.mode) {
        try {
          const pending = await policy.prepare(preferredApproval, path, rootIdentity, approval, checkSignal);
          if (currentWorkspace() === path) pending.apply(path);
        } catch {
          // If the user declines policy activation, continue cleanly under the current effective policy.
        }
      }
    }
    const resolveModelSpec = (id: string) => catalog.resolve(id, (providerId) => providerRegistry.get(providerId)?.name);
  return runs.start(request, {
      model: store.chatSettings().model,
      resolveModelSpec,
      path,
      current: currentWorkspace,
      limits: executionLimits(store.agentSettings()),
      async verify() {
        const rootIdentity = path ? await chatRootIdentity(path).catch(() => null) : null;
        if (path !== currentWorkspace()) throw new ChatError('The active Workspace changed. Try again.');
        if (rootIdentity) library.checkRoot(request.workspaceId, rootIdentity);
      },
      demo: () => createDemoReply(path ? { status: 'ready', path, name: basename(path) } : { status: 'empty' }),
      onPhase: phase,
      onDelta: (text) => sendDesktop('desktop:chat-delta', { ...identity, id: request.id, text }),
      onAccepted: (turn, title) => sendDesktop('desktop:chat-accepted', { ...identity, turn, title }),
      onAgent(event) {
        if (event.type === 'llm_request_started') phase('thinking');
        else if (event.type === 'tool_started') phase('workspace');
        const { operation, ...activity } = event;
        if (operation) {
          const { callId, ...result } = operation;
          recordOperationResult(result, callId, request.id);
        }
        sendDesktop('desktop:agent-event', { ...activity, ...identity });
      },
    }).finally(() => { if (acceptedApproval?.record.requestId === request.id) acceptedApproval = undefined; });
  });

  ipcMain.handle('desktop:stop-chat', (event, ...args: unknown[]) => {
    validate(event, args, 1);
    runs.stop(parseRequestId(args[0]));
    const workspace = currentWorkspace();
    if (workspace) void coding.stopServers(workspace);
  });
  ipcMain.handle('desktop:stop-servers', (event, ...args: unknown[]) => {
    validate(event, args, 0);
    return coding.stopServers();
  });
  return approvalWindow;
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
  registerAssets();
  const approvalWindow = registerIpc(window, store, credentials, catalog, providerRegistry, view);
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
