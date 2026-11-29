import type {
  ApplicationSettings, ChatSettings, DesktopApi, DesktopState, WorkspaceState,
} from '../shared/contracts/desktop-api.cjs';
import type { AgentUsage } from '../shared/types/agent.cjs';
import type { AiModel } from '../shared/types/provider.cjs';
import type { ChatApproval, ChatAttempt, ChatIdentity, ChatLibrary, ChatMode, ChatTarget, ChatTurnRecord, ContextSource,
  ProjectChatRequest } from '../shared/types/chat.cjs';
import type { ExecutionPhase } from '../shared/contracts/desktop-api.cjs';
import { setupLibraryUi } from './chat-library-ui.mjs';
import { closeMenu, showMenu, type MenuItem } from './popup-menu.mjs';
import { setupProjectExplorer } from './project-explorer.mjs';
import { setupCodingReview } from './coding-review.mjs';
import { renderChatMarkdown } from './chat-markdown.mjs';
import { setupSettingsCenter } from './settings-center.mjs';
import { cleanModelLabel, providerOfModelId, resolveProviderHealth } from './provider-settings.mjs';
import { setupChatUx } from './chat-ux.mjs';
import { installShortcuts, sendShortcut, setupPanelResize } from './desktop-ux.mjs';
import { confirmDialog, iconButton, setIcon, setIconLabel, setupIcons } from './ui-controls.mjs';

declare global {
  interface Window {
    desktop: DesktopApi;
  }
}

const desktop = window.desktop;
setupIcons();
const preferredDark = window.matchMedia('(prefers-color-scheme: dark)');
const themeToggle = document.querySelector<HTMLButtonElement>('#toggle-theme')!;
const stopServers = document.querySelector<HTMLButtonElement>('#stop-servers')!;
function renderThemeToggle(): void {
  setIcon(themeToggle, preferredDark.matches ? 'sun' : 'moon');
  setIconLabel(themeToggle, preferredDark.matches ? 'Switch to Light' : 'Switch to Dark');
}
preferredDark.addEventListener('change', renderThemeToggle);
renderThemeToggle();
desktop.onServersChanged((running) => { stopServers.disabled = !running; });
desktop.onAppConfirmation(confirmDialog);
const updateExplorer = setupProjectExplorer(desktop);
const codingReview = setupCodingReview(desktop, (identity) => isVisible(identity),
  (message) => { chatNotice.textContent = message; });

function element<T extends HTMLElement = HTMLElement>(id: string): T {
  const match = document.getElementById(id);
  if (!match) throw new Error(`Missing interface element: ${id}`);
  return match as T;
}

const workspaceButton = element<HTMLButtonElement>('open-folder');
const workspacePicker = element<HTMLButtonElement>('workspace-picker');
const workspaceNotice = element('workspace-notice');
const appStatus = element('app-state');
const settingsButton = element<HTMLButtonElement>('open-settings');
const approvalIndicator = element<HTMLButtonElement>('approval-indicator');
const composer = element<HTMLFormElement>('composer');
const messageInput = element<HTMLTextAreaElement>('message-input');
const sendMessage = element<HTMLButtonElement>('send-message');
const stopGeneration = element<HTMLButtonElement>('stop-generation');
const clearInput = element<HTMLButtonElement>('clear-input');
const chatNotice = element('chat-notice');
const agentState = element('agent-state');
const modePicker = element<HTMLSelectElement>('chat-run-mode');
const modelPicker = element<HTMLButtonElement>('model-picker');
const activeModelDot = element('active-model-dot');
const activeProviderLabel = element('active-provider-label');
const activeModelLabel = element('active-model');
const chatModelPopover = element<HTMLElement>('chat-model-popover');
const chatPopoverProvider = element('chat-popover-provider');
const chatPopoverSettings = element<HTMLButtonElement>('chat-popover-settings');
const chatModelSearch = element<HTMLInputElement>('chat-model-search');
const chatModelFreeOnly = element<HTMLInputElement>('chat-model-free-only');
const chatPopoverList = element('chat-popover-list');
const modelPickerWrap = modelPicker.closest<HTMLElement>('.model-picker-wrap')!;
const messages = element('messages');
const empty = element('chat-empty');
const events = element('events');
const activityScroller = events.closest<HTMLElement>('.activity-content')!;
const chatUx = setupChatUx(desktop, messages, (text) => { chatNotice.textContent = text; });
const updatePanels = setupPanelResize(desktop);
installShortcuts(desktop);
const clock = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium' });

let workspace: WorkspaceState = { status: 'empty' };
let settings: ApplicationSettings = { compactLayout: false, sendWithEnter: true };
let chatSettings: ChatSettings | undefined;
let desktopState: DesktopState | undefined;
let latestUsage: AgentUsage | undefined;
let choosingWorkspace = false;
let stateRevision = 0;
const modeLabels: Record<ChatMode, string> = { demo: 'Demo', chat: 'AI Chat', inspect: 'Inspect Workspace', coding: 'Coding Agent' };
const scrollPositions = new Map<string, number>();
const activityByChat = new Map<string, { entries: HTMLElement[]; usage?: AgentUsage; state?: string; scroll?: number }>();
let library: ChatLibrary | undefined;
let libraryRevision = 0;
let draftTimer: number | undefined;
let draftWrite: Promise<void> = Promise.resolve();
let olderTurns: ChatTurnRecord[] = [];
const pendingDrafts = new Map<string, { target: ChatTarget; text: string }>();
type NewRequest = { action: 'send'; content: string } |
  { action: 'retry' | 'regenerate' | 'rerun'; turnId: string; attemptId: string };
interface ActiveChat extends ChatIdentity {
  request: NewRequest;
  mode: ChatMode;
  model?: ChatAttempt['model'];
  text: string;
  stopping: boolean;
  accepted: boolean;
  body?: HTMLElement;
  phase?: ExecutionPhase;
}
let activeChat: ActiveChat | undefined;
const focusApproval = element<HTMLButtonElement>('focus-approval');
const pendingAnchor = () => messages.querySelector<HTMLElement>('.approval-anchor');
let geometryFrame = 0;
function positionApproval(): void {
  if (geometryFrame) return;
  geometryFrame = requestAnimationFrame(() => {
    geometryFrame = 0;
    const anchor = pendingAnchor();
    if (!anchor?.dataset.approvalId) { desktop.positionApproval(null); return; }
    const { x, y, width, height } = anchor.getBoundingClientRect();
    const { top, bottom } = messages.getBoundingClientRect();
    desktop.positionApproval({ id: anchor.dataset.approvalId, x, y, width, height, top, bottom });
  });
}
messages.addEventListener('scroll', positionApproval, { passive: true });
new ResizeObserver(positionApproval).observe(messages);
new MutationObserver(() => { if (pendingAnchor()) positionApproval(); }).observe(messages, { childList: true, subtree: true, characterData: true });
window.addEventListener('resize', positionApproval);
focusApproval.onclick = () => {
  pendingAnchor()?.scrollIntoView({ block: 'nearest' });
  positionApproval();
  requestAnimationFrame(() => void desktop.focusApproval().catch(() => undefined));
};
desktop.onApprovalScroll((delta) => { messages.scrollTop += delta; });
desktop.onApprovalStorageWarning((message) => { chatNotice.textContent = message; });
desktop.onApprovalRecord(({ target, record }) => {
  const current = library?.current;
  if (!current || current.id !== target.chatId || current.workspaceId !== target.workspaceId) return;
  current.approvals = [...(current.approvals ?? []).filter(({ id }) => id !== record.id), record].sort((a, b) => a.at - b.at);
  renderMessages();
});
let previousApprovalDisplay = '';
function reportApprovalDisplay(): void {
  const target = scope();
  if (!target) { previousApprovalDisplay = ''; return; }
  const suspended = Boolean(document.querySelector('dialog[open]'));
  const key = target.workspaceId + ':' + target.chatId + ':' + suspended;
  if (key === previousApprovalDisplay) return;
  previousApprovalDisplay = key;
  void desktop.showApprovalFor(target, suspended).then(positionApproval).catch(() => { if (previousApprovalDisplay === key) previousApprovalDisplay = ''; });
}
new MutationObserver(reportApprovalDisplay).observe(document.body, { attributes: true, attributeFilter: ['open'], subtree: true });
const libraryUi = setupLibraryUi(desktop, {
  get: () => library, apply: applyLibrary, flush: flushDrafts, notice: (text) => { chatNotice.textContent = text; },
  revealMessage,
});
const settingsCenter = setupSettingsCenter(desktop, (state) => {
  stateRevision++;
  renderDesktopState(state);
}, { read: () => library, applied: (view) => {
  if (view.workspaceId === library?.workspaceId) applyLibrary(view, false, true);
} });
settingsButton.addEventListener('click', () => settingsCenter.open());
approvalIndicator.addEventListener('click', () => settingsCenter.open('settings-security'));
desktop.onApprovalActivity((entry, identity) => {
  if (!identity || isVisible(identity)) addActivity('Approval', entry);
  else addBackgroundActivity(identity.chatId, 'Approval', entry);
  void refreshDesktopState();
});

function setAppStatus(status: string, warning = false): void {
  appStatus.textContent = status;
  appStatus.parentElement?.classList.toggle('has-warning', warning);
}

function renderDesktopState(state: DesktopState, focusChat = false): void {
  stopServers.disabled = !state.serversRunning;
  element('app-version').textContent = state.configuration.version;
  const previous = workspace.status === 'empty' ? null : workspace.path;
  const next = state.workspace.status === 'empty' ? null : state.workspace.path;
  if (workspace.status !== 'empty' && (state.workspace.status === 'empty' || workspace.path !== state.workspace.path)) {
    element('test-run-output').hidden = true;
  }
  workspace = state.workspace;
  updateExplorer(workspace);
  updatePanels(state.panels);
  element('open-coding-history').hidden = workspace.status !== 'ready';
  settings = state.settings;
  desktopState = state;
  chatSettings = state.chat;
  settingsCenter.sync(state);
  if (previous !== next || !library || focusChat) {
    if (previous !== next) {
      rememberView();
      library = undefined;
      messages.replaceChildren(empty);
      messageInput.value = '';
      chatNotice.textContent = '';
      events.replaceChildren();
      element('agent-usage').hidden = true;
    }
    void loadLibrary(focusChat || !library && document.activeElement === document.body);
  }
  renderChatControls();
  const details = workspace.status === 'empty' ? undefined : workspace;
  element('workspace-name').textContent = details?.name ?? 'General Chats';
  const pathLabel = element('workspace-path');
  pathLabel.textContent = details?.path ?? '';
  pathLabel.title = details?.path ?? '';
  pathLabel.hidden = !details;
  element('status-workspace').textContent = details?.name ?? 'No Workspace';
  element('status-workspace').title = details?.path ?? '';

  const workspaceWarning = workspace.status === 'unavailable' ? 'This folder is unavailable. Choose another folder.' : '';
  workspaceNotice.textContent = [workspaceWarning, state.storageWarning].filter(Boolean).join(' ');
  if (state.storageWarning) {
    setAppStatus('Storage warning', true);
  } else if (workspaceWarning) {
    setAppStatus('Workspace unavailable', true);
  } else {
    setAppStatus('Ready');
  }

  document.documentElement.classList.toggle('compact', settings.compactLayout);
}

async function refreshDesktopState(): Promise<void> {
  if (choosingWorkspace || settingsCenter.busy()) return;
  const revision = ++stateRevision;
  try {
    const state = await desktop.getState();
    if (revision === stateRevision && !settingsCenter.busy()) renderDesktopState(state);
  } catch (error: unknown) {
    console.error('Could not read desktop state:', error);
    if (revision === stateRevision) setAppStatus('Desktop connection unavailable', true);
  }
}

async function changeWorkspace(change: () => ReturnType<DesktopApi['selectWorkspace']>): Promise<void> {
  if (choosingWorkspace || activeChat) return;
  choosingWorkspace = true;
  stateRevision++;
  workspaceButton.disabled = true;
  workspacePicker.disabled = true;
  try {
    await flushDrafts();
    const result = await change();
    if (result.outcome === 'selected') renderDesktopState(result.state, result.state.workspace.status !== workspace.status ||
      (result.state.workspace.status !== 'empty' && (workspace.status === 'empty' || result.state.workspace.path !== workspace.path)));
  } catch (error: unknown) {
    console.error('Could not open Workspace:', error);
    setAppStatus('Workspace error', true);
    workspaceNotice.textContent = errorText(error);
  } finally {
    choosingWorkspace = false;
    renderChatControls();
  }
}
workspaceButton.addEventListener('click', () => void changeWorkspace(() => desktop.selectWorkspace()));
workspacePicker.addEventListener('click', () => {
  if (!desktopState || choosingWorkspace || activeChat) return;
  const recent = desktopState.recentWorkspaces;
  const active = workspace.status === 'ready' ? workspace.path : null;
  showMenu(workspacePicker, [
    ...recent.map(({ name, path }) => ({
      label: name, title: path, disabled: active === path, action: () => void changeWorkspace(() => desktop.switchWorkspace(path)),
    })),
    { label: 'General Chats', disabled: workspace.status === 'empty', action: () => void changeWorkspace(() => desktop.switchWorkspace(null)) },
    { label: 'Open Folder…', action: () => void changeWorkspace(() => desktop.selectWorkspace()) },
    ...(recent.length ? [{ label: 'Remove from Recent', children: recent.map(({ name, path }) => ({
      label: name, title: path, action: () => void changeWorkspace(() => desktop.forgetWorkspace(path)),
    })) }] : []),
  ], 'Switch Workspace');
});
desktop.onWorkspaceDropped((result) => {
  if (result?.outcome === 'selected') {
    stateRevision++;
    renderDesktopState(result.state, true);
  } else if (result === null) {
    workspaceNotice.textContent = 'Drop a local NTFS folder on Workspace.';
  }
}, flushDrafts);

function errorText(error: unknown): string {
  return error instanceof Error ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '') : 'Could not complete the chat action.';
}

function isVisible(identity: ChatIdentity): boolean {
  return identity.workspaceId === library?.workspaceId && identity.chatId === library.current.id;
}

function scope(): ChatTarget | undefined {
  const chat = library?.current;
  return chat && { workspaceId: chat.workspaceId, chatId: chat.id };
}

function rememberView(): void {
  const id = library?.current.id;
  if (!id) return;
  const atBottom = messages.scrollHeight - messages.clientHeight - messages.scrollTop <= 24;
  scrollPositions.set(id, atBottom ? Infinity : messages.scrollTop);
  activityByChat.set(id, { entries: [...events.children] as HTMLElement[], usage: latestUsage, state: agentState.textContent ?? '',
    scroll: activityScroller.scrollTop });
}

async function loadLibrary(focus = false): Promise<void> {
  const revision = ++libraryRevision;
  try {
    const loaded = await desktop.chatLibrary({ type: 'load' }) as ChatLibrary;
    if (revision === libraryRevision) applyLibrary(loaded, focus);
  } catch (error) {
    if (revision === libraryRevision) chatNotice.textContent = errorText(error);
  }
}

function applyLibrary(value: ChatLibrary, focus = false, preserveDraft = false): void {
  const switched = value.current.id !== library?.current.id;
  if (switched) {
    rememberView();
    olderTurns = [];
    chatNotice.textContent = '';
  }
  library = value;
  reportApprovalDisplay();
  const unsaved = pendingDrafts.get(value.current.id);
  if (switched || (!preserveDraft && !unsaved && messageInput.value !== value.current.draft)) {
    messageInput.value = unsaved?.text ?? value.current.draft;
  }
  if (switched) {
    latestUsage = undefined;
    element('agent-usage').hidden = true;
    const activity = activityByChat.get(value.current.id);
    events.replaceChildren(...(activity?.entries ?? []));
    if (activity?.usage) renderUsage(activity.usage);
    activityScroller.scrollTop = activity?.scroll ?? 0;
    codingReview.show(value.current.id);
    agentState.textContent = activeChat?.chatId === value.current.id ? activity?.state || 'Generating…' : 'Ready';
  }
  if (value.warning) chatNotice.textContent = value.warning;
  if (olderTurns.length && !value.current.turns.length) olderTurns = [];
  renderMessages(switched);
  libraryUi.render();
  if (focus) messageInput.focus({ preventScroll: true });
  renderChatControls();
}

function onDraftEdit(): void {
  const target = scope();
  if (!target) return;
  pendingDrafts.set(target.chatId, { target, text: messageInput.value });
  window.clearTimeout(draftTimer);
  draftTimer = window.setTimeout(() => { void flushDrafts().catch(() => undefined); }, 350);
  renderChatControls();
}

function flushDrafts(): Promise<void> {
  window.clearTimeout(draftTimer);
  draftWrite = draftWrite.catch(() => undefined).then(async () => {
    for (const [id, draft] of pendingDrafts) {
      try {
        await desktop.chatLibrary({ type: 'draft', ...draft.target, text: draft.text });
        if (pendingDrafts.get(id) === draft) pendingDrafts.delete(id);
      } catch (error) {
        chatNotice.textContent = errorText(error);
        throw error;
      }
    }
  });
  return draftWrite;
}
desktop.onFlushDraft(flushDrafts);

function addBackgroundActivity(chatId: string, title: string, detail: string, time?: number): void {
  const activity = activityByChat.get(chatId) ?? { entries: [] };
  activity.entries.unshift(activityEntry(title, detail, time));
  activity.entries.splice(150);
  activityByChat.set(chatId, activity);
}

function appendMessage(role: 'user' | 'demo' | 'ai', content: string): HTMLElement {
  const article = document.createElement('article');
  article.className = `message message--${role}`;
  const heading = document.createElement('h3');
  heading.textContent = { user: 'You', demo: 'Demo reply', ai: 'Assistant' }[role];
  const body = document.createElement(role === 'ai' ? 'div' : 'p');
  body.className = 'message-body';
  body.textContent = content;
  chatUx.setSource(body, content);
  const actions = chatUx.createActions(body, role);
  if (role === 'user') heading.append(actions);
  article.append(heading, body);
  if (role !== 'user') article.append(actions);
  chatUx.mutate(() => messages.append(article));
  return body;
}

function activityEntry(title: string, description: string, at = Date.now()): HTMLElement {
  const entry = document.createElement('li');
  const now = new Date(at);
  const time = document.createElement('time');
  time.dateTime = now.toISOString();
  time.textContent = clock.format(now);
  const heading = document.createElement('strong');
  heading.textContent = title;
  const detail = document.createElement('p');
  detail.textContent = description;
  entry.append(time, heading);
  if (description.includes('\n') || description.length > 200) {
    const disclosure = document.createElement('details');
    const summary = document.createElement('summary');
    const firstLine = description.split('\n')[0] ?? '';
    summary.textContent = firstLine.length > 175 ? firstLine.slice(0, 172) + '…' : firstLine;
    disclosure.append(summary, detail);
    entry.append(disclosure);
  } else entry.append(detail);
  return entry;
}

const copyActivity = element<HTMLButtonElement>('copy-activity');
themeToggle.onclick = async () => {
  themeToggle.disabled = true;
  try { renderDesktopState(await desktop.setTheme(preferredDark.matches ? 'light' : 'dark')); }
  catch { chatNotice.textContent = 'Could not save the appearance setting.'; }
  finally { themeToggle.disabled = false; }
};
stopServers.onclick = () => {
  void desktop.stopServers().then(() => addActivity('Development servers', 'Tracked servers stopped.'),
    () => addActivity('Development servers', 'Could not stop tracked servers.'));
};
let copyActivityTimer: number | undefined;
let copyActivityRequest = 0;
copyActivity.onclick = async () => {
  const request = ++copyActivityRequest;
  window.clearTimeout(copyActivityTimer);
  setIcon(copyActivity, 'copy');
  const status = element('copy-activity-status');
  const tests = library ? codingReview.diagnostics(library.current.id) : '';
  const notes = [...events.children].map((entry) =>
    [...entry.querySelectorAll('time, strong, p')].map((part) => part.textContent).join(' ')).join('\n');
  const text = [tests && 'Latest Node test\n' + tests, notes].filter(Boolean).join('\n\n');
  if (!text) { status.textContent = 'No diagnostics to copy.'; return; }
  try {
    await desktop.copyChatText(text.slice(0, 128 * 1024));
    if (request !== copyActivityRequest) return;
    status.textContent = '';
    setIcon(copyActivity, 'check');
    copyActivityTimer = window.setTimeout(() => setIcon(copyActivity, 'copy'), 1000);
  } catch {
    if (request === copyActivityRequest) status.textContent = 'Could not copy diagnostics.';
  }
};

function addActivity(title: string, description: string, at = Date.now()): void {
  const entry = activityEntry(title, description, at);
  const anchor = events.firstElementChild;
  const before = anchor?.getBoundingClientRect().top;
  const preserve = activityScroller.scrollTop > 4;
  events.prepend(entry);
  if (events.childElementCount > 150) events.lastElementChild?.remove();
  if (preserve && anchor && before !== undefined) activityScroller.scrollTop += anchor.getBoundingClientRect().top - before;
  else activityScroller.scrollTop = 0;
}

function renderChatControls(): void {
  const generating = Boolean(activeChat);
  const current = library?.current;
  const ownRun = current?.id === activeChat?.chatId && generating;
  workspaceButton.disabled = generating || choosingWorkspace;
  workspacePicker.disabled = generating || choosingWorkspace;
  sendMessage.disabled = !current || generating || choosingWorkspace || (!messageInput.value.trim() && !current.attachments.length);
  sendMessage.hidden = generating;
  settingsButton.disabled = !chatSettings || generating;
  approvalIndicator.disabled = !chatSettings;
  const approvalMode = desktopState?.approval.effective ?? 'manual';
  const approvalLabel = { manual: 'Manual', session: 'Session', auto: 'Auto', full: 'Full Access' }[approvalMode];
  setIconLabel(approvalIndicator, 'Approval settings — ' + approvalLabel);
  approvalIndicator.dataset.policy = approvalMode;
  stopGeneration.hidden = !generating;
  if (activeChat) {
    const title = library?.chats.find(({ id }) => id === activeChat?.chatId)?.title;
    stopGeneration.title = ownRun || !title ? 'Stop generation' : 'Stop generation in ' + title;
    stopGeneration.setAttribute('aria-label', stopGeneration.title);
  }
  stopGeneration.disabled = Boolean(activeChat?.stopping);
  modePicker.disabled = !current || ownRun;
  for (const item of modePicker.options) item.disabled = item.value === 'inspect' && workspace.status !== 'ready';
  messageInput.readOnly = !current || Boolean(ownRun && activeChat?.request.action === 'send' && !activeChat.accepted);
  clearInput.disabled = messageInput.readOnly || !messageInput.value;
  const sendControls = ['attach-files'];
  for (const control of sendControls) element<HTMLButtonElement>(control).disabled = !current || ownRun;
  if (!current) return;
  const mode = ownRun && activeChat ? activeChat.mode : current.mode;
  modePicker.value = mode;
  element('chat-title').textContent = current.title;
  element('chat-mode-badge').textContent = modeLabels[mode];
  element('status-mode').textContent = modeLabels[mode];
  element('chat-empty-hint').textContent = mode === 'demo' ? 'Demo replies are generated locally.' : 'Send a message to the selected AI model.';
  const state = desktopState;
  const locked = Boolean(ownRun || activeChat || !state || mode === 'demo');
  modelPicker.disabled = locked;
  if (locked) closeChatModelPopover();
  if (!state || mode === 'demo') {
    activeModelDot.dataset.status = 'idle';
    activeProviderLabel.hidden = true;
    activeProviderLabel.textContent = '';
    activeModelLabel.textContent = 'Demo';
  } else {
    const model = displayedChatModel(state, mode, ownRun);
    const providerId = providerOfModelId(model, state);
    const providerName = state.providers.find((p) => p.id === providerId)?.name ?? providerId;
    const keySaved = Boolean(state.providerKeys?.[providerId]?.saved);
    const health = resolveProviderHealth(state, providerId);
    activeModelDot.dataset.status = keySaved ? health.status : 'idle';
    activeProviderLabel.hidden = false;
    activeProviderLabel.textContent = providerName;
    activeModelLabel.textContent = cleanModelLabel(state.configuration.modelLabels[model] ?? model, providerName);
    if (!chatModelPopover.hidden) renderChatModelPopover();
  }
}

function displayedChatModel(state: DesktopState, mode: ChatMode, ownRun = false): string {
  return ownRun && activeChat?.model ? activeChat.model :
    mode === 'inspect' || mode === 'coding' ? state.configuration.workspaceModel : state.chat.model;
}

function closeChatModelPopover(): void {
  if (chatModelPopover.hidden) return;
  chatModelPopover.hidden = true;
  modelPicker.setAttribute('aria-expanded', 'false');
}

function openChatModelPopover(): void {
  if (!desktopState || modelPicker.disabled) return;
  chatModelSearch.value = '';
  chatModelFreeOnly.checked = false;
  chatModelPopover.hidden = false;
  modelPicker.setAttribute('aria-expanded', 'true');
  renderChatModelPopover();
  chatModelSearch.focus();
}

function renderChatModelPopover(): void {
  const state = desktopState;
  const current = library?.current;
  if (!state || !current || current.mode === 'demo') {
    closeChatModelPopover();
    return;
  }
  const activeModel = displayedChatModel(state, current.mode);
  const providerId = providerOfModelId(activeModel, state);
  const providerName = state.providers.find((p) => p.id === providerId)?.name ?? providerId;
  const providerModels = state.modelCatalog.filter((item) => item.provider === providerId);
  const query = chatModelSearch.value.trim().toLowerCase();
  const freeOnly = chatModelFreeOnly.checked;
  const filtered = providerModels.filter((item) => {
    if (freeOnly && !item.free) return false;
    if (query && !item.label.toLowerCase().includes(query) && !item.id.toLowerCase().includes(query)) return false;
    return true;
  });

  chatPopoverProvider.textContent = filtered.length === providerModels.length
    ? `${providerName} · ${providerModels.length} models`
    : `${providerName} · ${filtered.length} / ${providerModels.length}`;

  chatPopoverList.textContent = '';
  if (!filtered.length) {
    const emptyMsg = document.createElement('p');
    emptyMsg.className = 'model-empty';
    emptyMsg.textContent = 'No models match this filter.';
    chatPopoverList.append(emptyMsg);
    return;
  }

  for (const item of filtered) {
    const option = document.createElement('button');
    option.type = 'button';
    option.className = item.free ? 'model-option model-option--free' : 'model-option';
    option.setAttribute('role', 'option');
    option.setAttribute('aria-selected', String(item.id === activeModel));
    option.title = item.id;

    const name = document.createElement('span');
    name.className = 'model-option-name';
    name.textContent = cleanModelLabel(item.label, providerName);

    const badges = document.createElement('span');
    badges.className = 'model-badges';
    if (item.free) {
      const freeBadge = document.createElement('span');
      freeBadge.className = 'model-badge model-badge--free';
      freeBadge.textContent = 'FREE';
      badges.append(freeBadge);
    }

    option.append(name, badges);
    option.onclick = async () => {
      closeChatModelPopover();
      try {
        renderDesktopState(await desktop.selectModel(item.id as AiModel));
      } catch (error) {
        chatNotice.textContent = errorText(error);
      }
    };
    chatPopoverList.append(option);
  }
}

function profileName(profile: string): string {
  return profile.charAt(0).toUpperCase() + profile.slice(1);
}

function renderUsage(usage: AgentUsage): void {
  const before = events.getBoundingClientRect().top;
  const reviewing = activityScroller.scrollTop > 4;
  latestUsage = usage;
  element('agent-usage').hidden = false;
  element('usage-profile').textContent = profileName(usage.profile);
  const seconds = Math.round(Math.min(usage.elapsedMs, usage.timeoutMs) / 100) / 10;
  const read = usage.readBytes > 0 && usage.readBytes < 1024 ? `${usage.readBytes} B` : String(+(usage.readBytes / 1024).toFixed(1));
  for (const { id, value, max, text } of [
    { id: 'steps', value: usage.steps, max: usage.maxSteps, text: `${usage.steps} / ${usage.maxSteps}` },
    { id: 'calls', value: usage.calls, max: usage.maxCalls, text: `${usage.calls} / ${usage.maxCalls}` },
    { id: 'time', value: usage.elapsedMs, max: usage.timeoutMs, text: `${seconds} / ${usage.timeoutMs / 1000} sec` },
    { id: 'read', value: usage.readBytes, max: usage.maxReadBytes, text: `${read} / ${usage.maxReadBytes / 1024} KiB` },
  ]) {
    const meter = element<HTMLProgressElement>('usage-' + id + '-meter');
    meter.max = max;
    meter.value = value;
    element('usage-' + id).textContent = text;
  }
  if (reviewing) activityScroller.scrollTop += events.getBoundingClientRect().top - before;
}

function finishResponse(body: HTMLElement, text: string): void {
  renderChatMarkdown(body, text, (url) => { void desktop.openChatLink(url).catch((error: unknown) => { chatNotice.textContent = errorText(error); }); });
  chatUx.setSource(body, text);
  chatUx.updateActions(body);
  chatUx.reveal(body);
}

function canRetry(attempt: ChatAttempt): boolean {
  return ['error', 'partial', 'stopped', 'interrupted'].includes(attempt.status) && !attempt.toolsStarted &&
    !((attempt.mode === 'coding' || attempt.mode === 'inspect') && attempt.status === 'interrupted');
}

function responseStatus(body: HTMLElement, text: string): void {
  const status = document.createElement('p');
  status.className = 'message-status';
  status.textContent = text;
  body.after(status);
}

function compactStatus(attempt: ChatAttempt): string {
  if (attempt.noticeCode === 'provider_output_limit' || /response length limit/i.test(attempt.notice ?? '')) {
    return 'Response incomplete — output limit reached.';
  }
  if (attempt.noticeCode === 'provider_tool_call') return 'The model could not produce a valid tool call after retrying.';
  if (attempt.status === 'interrupted') return 'Response interrupted before completion.';
  if (attempt.status === 'stopped') return 'Generation stopped.';
  const label = attempt.noticeCode === 'task_blocked' ? 'Task blocked' :
    attempt.noticeCode === 'task_incomplete' ? 'Task incomplete' : attempt.status === 'partial' ? 'Response incomplete' : 'Request failed';
  const detail = (attempt.notice ?? '').replace(/\s+/g, ' ').trim();
  return detail ? label + ' — ' + (detail.length > 145 ? detail.slice(0, 142).trimEnd() + '…' : detail) : label + '.';
}

function attemptDiagnostics(attempt: ChatAttempt): string {
  return [
    attempt.noticeCode ? 'Code: ' + attempt.noticeCode : '',
    attempt.notice ?? '',
    attempt.mode === 'coding' ? 'File changes: ' + (attempt.files ?? 'not proposed') + '\nTests: ' + (attempt.tests ?? 'not run') : '',
    attempt.summary ? 'Partial findings\n' + attempt.summary : '',
    attempt.updates?.length ? 'Earlier streamed text\n' + attempt.updates.join('\n\n') : '',
  ].filter(Boolean).join('\n\n');
}

function addSources(card: HTMLElement, sources: ContextSource[]): void {
  if (!sources.length) return;
  const details = document.createElement('details');
  details.className = 'context-sources';
  const summary = document.createElement('summary');
  summary.textContent = 'Context sources (' + sources.length + ')';
  details.append(summary);
  const list = document.createElement('ul');
  for (const source of sources) {
    const entry = document.createElement('li');
    const type = source.kind === 'history' || source.chatId ? 'Chat history' : 'Project memory';
    const title = document.createElement('strong');
    title.textContent = source.title;
    title.title = source.title;
    const kind = document.createElement('span');
    kind.className = 'source-type';
    kind.textContent = type;
    const brief = document.createElement('small');
    const text = source.text.replace(/```[\s\S]*?(?:```|$)/g, ' [code] ')
      .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/[#>*_`~]+/g, ' ').replace(/\s+/g, ' ').trim();
    brief.textContent = text.length > 90 ? text.slice(0, 87).trimEnd() + '…' : text || 'Open the saved source excerpt.';
    const button = iconButton('external', 'View source: ' + source.title);
    button.classList.add('icon-small');
    button.onclick = () => {
      const dialog = element<HTMLDialogElement>('context-source-dialog');
      element('context-source-title').textContent = type + ' · ' + source.title;
      const content = element('context-source-text');
      content.textContent = source.text;
      const link = element<HTMLButtonElement>('context-source-open');
      const sourceChat = source.chatId;
      link.hidden = !sourceChat || !library?.chats.some((chat) => chat.id === sourceChat);
      link.onclick = async () => {
        dialog.close();
        if (!sourceChat) return;
        await libraryUi.run({ type: 'select' }, { chatId: sourceChat, flush: true });
        if (source.messageId && library?.current.id === sourceChat) await revealMessage(source.messageId);
      };
      dialog.showModal();
      content.scrollTop = 0;
    };
    entry.append(kind, title, brief, button);
    list.append(entry);
  }
  details.append(list);
  card.append(details);
}

function renderAttempt(turn: ChatTurnRecord, attempt: ChatAttempt): void {
  const live = activeChat?.requestId === attempt.id ? activeChat : undefined;
  const body = appendMessage(attempt.mode === 'demo' ? 'demo' : 'ai', '');
  const card = body.closest<HTMLElement>('.message')!;
  card.dataset.requestId = attempt.id;
  const label = card.querySelector('h3');
  if (label?.firstChild) label.firstChild.textContent = attempt.mode === 'demo' ? 'Demo reply' :
    desktopState?.configuration.modelLabels[attempt.model] ?? 'Assistant';
  if (live) {
    live.body = body;
    body.textContent = live.text || attempt.text;
    chatUx.updateActions(body);
    showLivePhase(live);
    return;
  }
  finishResponse(body, attempt.text || (attempt.status !== 'completed' ? attempt.summary ?? '' : ''));
  if (attempt.status !== 'completed') responseStatus(body, compactStatus(attempt));
  if (attempt.mode === 'coding') {
    const outcome = document.createElement('p');
    outcome.className = 'message-status file-outcome';
    const files = attempt.files ?? 'not proposed';
    const tests = attempt.tests ?? 'not run';
    outcome.textContent = files === 'not proposed' || files === 'rejected'
      ? 'No files changed.' + (tests !== 'not run' ? ' Tests: ' + tests + '.' : '')
      : 'File changes: ' + files + '. Tests: ' + tests + '.';
    card.append(outcome);
  }
  addSources(card, attempt.sources);
  const actions = card.querySelector<HTMLElement>('.message-actions')!;
  card.append(actions);
  const options: MenuItem[] = [];
  if (attempt.text) options.push({ label: 'Copy Markdown', action: () => chatUx.copyMarkdown(body) });
  const retryable = canRetry(attempt);
  const last = library?.current.turns.at(-1)?.attempts.at(-1)?.id === attempt.id;
  if (!activeChat && retryable) options.push({ label: 'Retry', action: () => void generate({ action: 'retry', turnId: turn.id, attemptId: attempt.id }) });
  if (!activeChat && last && attempt.status === 'completed' && attempt.mode !== 'demo') {
    const regenerate = iconButton('regenerate', 'Regenerate');
    regenerate.onclick = () => void generate({ action: 'regenerate', turnId: turn.id, attemptId: attempt.id });
    actions.querySelector('.copy-feedback')?.before(regenerate);
  }
  if (!activeChat && attempt.status !== 'completed' && attempt.status !== 'running' && turn.text) {
    options.push({ label: 'Restore Prompt', action: async () => {
      const current = scope();
      if (messageInput.value && !await confirmDialog({ title: 'Replace the draft?',
        message: 'The text in the composer will be replaced with the original prompt.',
        confirmLabel: 'Replace draft', destructive: true })) return;
      if (!current || current.chatId !== scope()?.chatId || current.workspaceId !== scope()?.workspaceId) return;
      messageInput.value = turn.text;
      onDraftEdit();
      messageInput.focus({ preventScroll: true });
    } });
  }
  if (!activeChat && (attempt.mode === 'inspect' || attempt.mode === 'coding') && attempt.status !== 'running') {
    options.push({ label: 'Run Agent Task Again', action: async () => {
      const current = scope();
      if (await confirmDialog({ title: 'Run the agent task again?',
        message: 'This is a new agent run in the current Workspace. Its existing approval rules apply.',
        confirmLabel: 'Run again' }) && current?.chatId === scope()?.chatId && current?.workspaceId === scope()?.workspaceId) {
        void generate({ action: 'rerun', turnId: turn.id, attemptId: attempt.id });
      }
    } });
  }
  const diagnostics = attemptDiagnostics(attempt);
  if (diagnostics) options.push({ label: 'Show in Activity', action: () => {
    addActivity('Request details', diagnostics);
    events.firstElementChild?.scrollIntoView({ block: 'nearest' });
    activityScroller.scrollTop = 0;
  } });
  if (options.length) {
    const more = iconButton('more', 'Response actions');
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-expanded', 'false');
    more.onclick = () => showMenu(more, options, 'Response actions');
    actions.querySelector('.copy-feedback')?.before(more);
  }
}


function renderMessages(switched = false): void {
  closeMenu();
  const ownRun = activeChat && isVisible(activeChat) ? activeChat : undefined;
  const turns = [...olderTurns, ...(library?.current.turns ?? [])];
  const history = library?.current.approvals ?? [];
  const lastPosition = switched ? scrollPositions.get(library?.current.id ?? '') ?? Infinity :
    messages.scrollHeight - messages.clientHeight - messages.scrollTop <= 24 ? Infinity : messages.scrollTop;
  chatUx.stopWaiting();
  if (activeChat) activeChat.body = undefined;
  messages.replaceChildren(empty);
  empty.hidden = Boolean(turns.length || ownRun || history.length);
  if (library?.earlier && olderTurns.length < library.earlier) {
    const load = document.createElement('button');
    load.type = 'button';
    load.className = 'button button-quiet';
    load.textContent = 'Load earlier messages';
    load.onclick = () => void loadEarlier();
    messages.append(load);
  }
  for (const turn of turns) {
    const body = appendMessage('user', turn.text);
    const card = body.closest<HTMLElement>('.message')!;
    card.dataset.messageId = turn.id;
    if (turn.attachments.length) {
      const files = document.createElement('div');
      files.className = 'attachment-strip';
      libraryUi.attachments(files, turn.attachments);
      card.append(files);
    }
    for (const attempt of turn.attempts) {
      const live = ownRun?.requestId === attempt.id;
      if (live) renderAttempt(turn, attempt);
      for (const review of history.filter(({ requestId }) => requestId === attempt.id)) appendApprovalHistory(review);
      if (!live) renderAttempt(turn, attempt);
    }
  }
  for (const review of history) if (!review.requestId) appendApprovalHistory(review);
  if (ownRun && !ownRun.body) {
    ownRun.body = appendMessage(ownRun.mode === 'demo' ? 'demo' : 'ai', ownRun.text);
    showLivePhase(ownRun);
  }
  chatUx.restoreScroll(lastPosition);
  focusApproval.hidden = !pendingAnchor();
  positionApproval();
}

function appendApprovalHistory(review: ChatApproval): void {
  const labels = { command: 'Command approval', changes: 'File changes approval', test: 'Test approval', undo: 'Undo approval' };
  const statuses = { pending: 'Pending', approved: 'Approved', rejected: 'Rejected', cancelled: 'Cancelled', interrupted: 'Interrupted' };
  const article = document.createElement('article');
  article.dataset.approvalId = review.id;
  if (review.status === 'pending') {
    article.className = 'message approval-anchor';
    article.textContent = 'Waiting for approval…';
    messages.append(article);
    return;
  }
  article.className = 'message approval-history';
  article.dataset.status = review.status;
  const heading = document.createElement('h3');
  heading.textContent = labels[review.kind];
  const status = document.createElement('span');
  status.className = 'badge';
  status.textContent = statuses[review.status];
  const time = document.createElement('time');
  time.dateTime = new Date(review.at).toISOString();
  time.textContent = clock.format(review.at);
  if (!review.details && !review.result) article.append(heading, status, time);
  else {
    heading.textContent = review.details?.title ?? heading.textContent;
    const details = document.createElement('details');
    const summary = document.createElement('summary');
    summary.className = 'approval-summary';
    summary.append(heading, status, time);
    details.append(summary);
    const facts = document.createElement('pre');
    facts.textContent = [labels[review.kind], ...(review.details?.lines ?? []), ...(review.result ?
      ['Execution: ' + review.result.status + (review.result.exitCode === undefined ? '' : ' · exit ' + review.result.exitCode)] : [])].join('\n');
    details.append(facts);
    for (const file of review.details?.files ?? []) {
      const fileDetails = document.createElement('details');
      const label = document.createElement('summary');
      label.textContent = file.operation + ' · ' + file.path;
      const diff = document.createElement('pre');
      for (const line of file.diff) {
        const row = document.createElement('span');
        row.className = 'diff-line diff-' + line.kind;
        row.textContent = ({ added: '+ ', removed: '− ', same: '  ' })[line.kind] + line.text;
        diff.append(row);
      }
      fileDetails.append(label, diff);
      details.append(fileDetails);
    }
    article.append(details);
  }
  messages.append(article);
}

async function loadEarlier(): Promise<boolean> {
  const target = scope();
  const before = olderTurns[0]?.id ?? library?.current.turns[0]?.id;
  if (!target || !before) return false;
  try {
    const incoming = await desktop.chatLibrary({ type: 'earlier', ...target, before }) as ChatTurnRecord[];
    if (target.chatId !== scope()?.chatId || !incoming.length) return false;
    const anchor = messages.querySelector<HTMLElement>('[data-message-id="' + before + '"]');
    const offset = anchor?.offsetTop;
    olderTurns = [...incoming.filter((turn) => !olderTurns.some(({ id }) => id === turn.id)), ...olderTurns];
    renderMessages();
    const now = messages.querySelector<HTMLElement>('[data-message-id="' + before + '"]');
    if (now && offset !== undefined) chatUx.restoreScroll(messages.scrollTop + now.offsetTop - offset);
    return true;
  } catch (error) { chatNotice.textContent = errorText(error); return false; }
}

async function revealMessage(id: string): Promise<void> {
  const selected = scope()?.chatId;
  const selector = '[data-message-id="' + id + '"]';
  while (selected === scope()?.chatId && !messages.querySelector(selector) && await loadEarlier()) { /* Keep loading toward the result. */ }
  if (selected === scope()?.chatId) {
    const card = messages.querySelector<HTMLElement>(selector);
    if (!card) return;
    card.tabIndex = -1;
    card.focus({ preventScroll: true });
    card.scrollIntoView({ block: 'center' });
  }
}

function showLivePhase(run: ActiveChat): void {
  if (!run.body) return;
  if (run.stopping) { chatUx.showWaiting(run.body, 'Stopping…'); return; }
  if (run.phase) {
    const labels = { thinking: 'Thinking…', workspace: 'Working in Workspace…', approval: 'Waiting for approval…', tests: 'Running tests…' };
    chatUx.showWaiting(run.body, labels[run.phase.phase], run.phase);
  } else if (!run.text) chatUx.showWaiting(run.body, 'Starting…');
}

async function generate(request: NewRequest): Promise<void> {
  const target = scope();
  if (!target || !library || activeChat || choosingWorkspace || !desktopState) return;
  if (request.action === 'send' && new TextEncoder().encode(request.content).byteLength > 128 * 1024) {
    chatNotice.textContent = 'This message exceeds the 128 KiB request limit. Your draft is intact. Use a text attachment and select a part.';
    return;
  }
  const original = request.action === 'send' ? undefined :
    [...olderTurns, ...library.current.turns].find(({ id }) => id === request.turnId)?.attempts.find(({ id }) => id === request.attemptId);
  const mode = original?.mode ?? library.current.mode;
  const restoreFocus = composer.contains(document.activeElement) || document.activeElement === document.body;
  const run: ActiveChat = { ...target, requestId: crypto.randomUUID(), mode, model: original?.model, request, text: '', stopping: false, accepted: false };
  activeChat = run;
  chatNotice.textContent = '';
  agentState.textContent = 'Generating…';
  renderMessages();
  renderChatControls();
  if (mode === 'coding') codingReview.clear(target.chatId);
  if (restoreFocus) messageInput.focus({ preventScroll: true });
  let finalTurn: ChatTurnRecord | undefined;
  let failure: string | undefined;
  try {
    await flushDrafts();
    if (run.stopping) failure = 'Generation stopped before the request was accepted.';
    else {
      const result = await desktop.startChat({ ...target, id: run.requestId, ...request } as ProjectChatRequest);
      finalTurn = result.turn;
      failure = result.error;
    }
  } catch (error) { failure = errorText(error); }
  finally {
    activeChat = undefined;
    if (isVisible(run)) {
      if (finalTurn && !run.accepted && request.action === 'send' && messageInput.value === request.content) messageInput.value = '';
      agentState.textContent = 'Ready';
      if (failure) chatNotice.textContent = failure;
    } else {
      const activity = activityByChat.get(run.chatId);
      if (activity) activity.state = 'Ready';
    }
    const final = finalTurn?.attempts.at(-1);
    if (final && final.mode !== 'demo') {
      const title = final.mode === 'coding'
        ? (final.status === 'completed' ? 'Task completed' : final.noticeCode === 'task_blocked' ? 'Task blocked' : final.status === 'stopped' ? 'Task stopped' : 'Task incomplete')
        : final.status === 'completed' ? 'Response completed' : 'Request ' + final.status;
      const diagnostic = [final.notice, final.noticeCode ? 'Code: ' + final.noticeCode : '',
        final.mode === 'coding' ? 'Files: ' + (final.files ?? 'not proposed') + ' · Tests: ' + (final.tests ?? 'not run') : '',
        final.mode === 'coding' ? final.summary : '']
        .filter(Boolean).join('\n') || 'AI provider completed the response.';
      if (isVisible(run)) addActivity(title, diagnostic);
      else addBackgroundActivity(run.chatId, title, diagnostic);
    }
    try {
      const next = await desktop.chatLibrary({ type: 'load' }) as ChatLibrary;
      if (library?.workspaceId === next.workspaceId) {
        const saved = next.current.turns.find((turn) => turn.id === finalTurn?.id);
        if (finalTurn && next.current.id === run.chatId && (failure || !saved)) {
          next.current.turns = [...next.current.turns.filter((turn) => turn.id !== finalTurn!.id), finalTurn].sort((a, b) => a.at - b.at);
        }
        // A stale completion must not move the user out of the chat they just selected.
        if (next.current.id === library.current.id) applyLibrary(next, false, true);
      }
    } catch (error) { if (isVisible(run) && !failure) chatNotice.textContent = errorText(error); }
    renderChatControls();
  }
}

desktop.onChatAccepted((accepted) => {
  const run = activeChat;
  if (!run || run.requestId !== accepted.requestId || run.chatId !== accepted.chatId ||
      run.workspaceId !== accepted.workspaceId || run.accepted) return;
  run.accepted = true;
  if (!isVisible(accepted) || !library) return;
  const header = { title: accepted.title, updatedAt: accepted.turn.at };
  const current = { ...library.current, ...header, draft: '', attachments: [],
    turns: [...library.current.turns.filter((turn) => turn.id !== accepted.turn.id), accepted.turn] };
  messageInput.value = '';
  applyLibrary({ ...library, current, chats: library.chats.map((chat) => chat.id === current.id ? { ...chat, ...header } : chat) });
});

desktop.onChatDelta((delta) => {
  const run = activeChat;
  if (!run || run.requestId !== delta.id || run.chatId !== delta.chatId || run.workspaceId !== delta.workspaceId || !delta.text) return;
  run.text += delta.text;
  run.phase = undefined;
  const body = run.body;
  if (!body || !isVisible(delta)) return;
  chatUx.mutate(() => { body.append(delta.text); chatUx.setLiveSource(body, run.text); chatUx.updateActions(body); chatUx.reveal(body); });
});

desktop.onExecutionPhase((phase) => {
  const run = activeChat;
  if (!run || run.requestId !== phase.id || run.stopping) return;
  run.phase = phase;
  if (run.mode === 'chat' && phase.phase === 'thinking') {
    if (isVisible(phase)) addActivity('AI request started', 'Waiting for the first response fragment.');
    else addBackgroundActivity(run.chatId, 'AI request started', 'Waiting for the first response fragment.');
  }
  if (phase.phase === 'tests') {
    if (isVisible(phase)) addActivity('Node tests started', 'Running the approved test command in the current Workspace.');
    else addBackgroundActivity(run.chatId, 'Node tests started', 'Running the approved test command in the current Workspace.');
  }
  if (isVisible(phase)) showLivePhase(run);
});

desktop.onAgentEvent((event) => {
  const { id, time, type, state, step, tool, detail, usage, chatId } = event;
  if (activeChat?.requestId !== id) return;
  const visible = isVisible(event);
  if (usage && visible) renderUsage(usage);
  if (!visible) {
    const activity = activityByChat.get(chatId) ?? { entries: [] };
    activity.state = step ? state + ' · step ' + step : state;
    if (usage) activity.usage = usage;
    activityByChat.set(chatId, activity);
  }
  if (type === 'agent_usage' || type === 'agent_completed' || type === 'agent_cancelled' || type === 'agent_failed') return;
  const brief = detail ? detail.split('\n')[0]!.trim().slice(0, 80) : '';
  const liveLabel = step ? state + ' · step ' + step : state;
  if (visible) agentState.textContent = (type === 'agent_responding' || type === 'tool_started' || type === 'tool_status') && brief
    ? liveLabel + ' — ' + brief : liveLabel;
  if (type === 'agent_responding' || type === 'tool_requested' || type === 'tool_started') return;
  if (type === 'tool_completed' && (tool === 'propose_changes' || tool === 'write_file' || tool === 'edit_file' || tool === 'delete_file') &&
      detail.startsWith('Applied ')) codingReview.markChanged(chatId, visible);
  const label = {
    agent_started: activeChat.mode === 'coding' ? 'Coding Agent started' : 'Inspection started', llm_request_started: 'AI request',
    tool_status: 'Command', tool_completed: 'Completed', tool_reused: 'Reused', tool_failed: 'Failed',
  }[type];
  const title = tool ? label + ' · ' + tool : label;
  if (visible) addActivity(title, detail, time);
  else addBackgroundActivity(chatId, title, detail, time);
});

stopGeneration.onclick = async () => {
  const run = activeChat;
  if (!run) return;
  run.stopping = true;
  if (isVisible(run)) showLivePhase(run);
  renderChatControls();
  try { await desktop.stopChat(run.requestId); }
  catch (error) {
    if (activeChat === run) { run.stopping = false; chatNotice.textContent = errorText(error); renderChatControls(); }
  }
};

clearInput.onclick = () => {
  messageInput.value = '';
  onDraftEdit();
  messageInput.focus({ preventScroll: true });
  void flushDrafts().catch(() => undefined);
};
modePicker.onchange = () => void libraryUi.run({ type: 'mode', mode: modePicker.value as ChatMode }, { flush: true });
modelPicker.onclick = () => {
  if (chatModelPopover.hidden) openChatModelPopover();
  else closeChatModelPopover();
};
chatPopoverSettings.onclick = () => {
  closeChatModelPopover();
  settingsCenter.open('settings-providers');
};
chatModelSearch.oninput = () => renderChatModelPopover();
chatModelFreeOnly.onchange = () => renderChatModelPopover();
document.addEventListener('pointerdown', (event) => {
  if (!chatModelPopover.hidden && event.target instanceof Node && !modelPickerWrap.contains(event.target)) {
    closeChatModelPopover();
  }
});
document.addEventListener('keydown', (event) => {
  if (event.key === 'Escape' && !chatModelPopover.hidden) {
    event.preventDefault();
    closeChatModelPopover();
    modelPicker.focus();
  }
});
desktop.onProviderHealthChanged((state) => {
  if (!settingsCenter.busy() && !choosingWorkspace) renderDesktopState(state);
});
messageInput.addEventListener('input', onDraftEdit);
messageInput.addEventListener('keydown', (event) => {
  if (!sendShortcut(event, settings.sendWithEnter)) return;
  event.preventDefault();
  if (!sendMessage.disabled) composer.requestSubmit(sendMessage);
});
composer.addEventListener('submit', (event) => {
  event.preventDefault();
  if (!sendMessage.disabled) void generate({ action: 'send', content: messageInput.value });
});

renderChatControls();
window.addEventListener('focus', () => void refreshDesktopState());
void refreshDesktopState();
