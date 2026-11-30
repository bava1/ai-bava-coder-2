import type { ApprovalService, ChatService } from '../../core/adapter.mjs';
import { errorText, type StateHub } from '../../core/state-hub.mjs';
import type { AttachmentInfo, ChatApproval, ChatAttempt, ChatIdentity, ChatTarget, ChatTurnRecord, ContextSource } from '../../../shared/types/chat.cjs';
import { renderChatMarkdown } from '../../ui/chat-markdown.mjs';
import { closeMenu, showMenu, type MenuItem } from '../../ui/popup-menu.mjs';
import { confirmDialog, iconButton } from '../../ui/ui-controls.mjs';
import type { setupChatUx } from './chat-ux.mjs';
import type { ActiveChat, NewRequest } from './chat-runner.mjs';

export interface ChatFeedApi {
  renderMessages: (switched?: boolean) => void;
  showLivePhase: (run: ActiveChat) => void;
  rememberScroll: (chatId: string) => void;
  clearForWorkspaceSwitch: () => void;
  resetOlderTurns: () => void;
  hasOlderTurns: () => boolean;
  allLoadedTurns: () => ChatTurnRecord[];
  revealMessage: (id: string) => Promise<void>;
  reportApprovalDisplay: () => void;
  dispose: () => void;
}

export function setupChatFeed(
  chatApi: ChatService,
  approvalApi: ApprovalService,
  hub: StateHub,
  chatUx: ReturnType<typeof setupChatUx>,
  hooks: {
    getActiveRun: () => ActiveChat | undefined;
    isVisible: (identity: ChatIdentity) => boolean;
    scope: () => ChatTarget | undefined;
    getInputValue: () => string;
    setInputWithDraft: (text: string) => void;
    focusInput: () => void;
    setNotice: (text: string) => void;
    onGenerate: (request: NewRequest) => Promise<void>;
    onSelectSourceChat: (chatId: string) => Promise<void>;
    renderAttachments: (container: HTMLElement, attachments: AttachmentInfo[]) => void;
  },
): ChatFeedApi {
  const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id)! as T;
  const messages = el('messages');
  const empty = el('chat-empty');
  const focusApproval = el<HTMLButtonElement>('focus-approval');
  const clock = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium' });

  const scrollPositions = new Map<string, number>();
  let olderTurns: ChatTurnRecord[] = [];
  let geometryFrame = 0;
  let previousApprovalDisplay = '';

  const pendingAnchor = () => messages.querySelector<HTMLElement>('.approval-anchor');

  function positionApproval(): void {
    if (geometryFrame) return;
    geometryFrame = requestAnimationFrame(() => {
      geometryFrame = 0;
      const anchor = pendingAnchor();
      if (!anchor?.dataset.approvalId) {
        approvalApi.positionApproval(null);
        return;
      }
      const { x, y, width, height } = anchor.getBoundingClientRect();
      const { top, bottom } = messages.getBoundingClientRect();
      approvalApi.positionApproval({ id: anchor.dataset.approvalId, x, y, width, height, top, bottom });
    });
  }

  function reportApprovalDisplay(): void {
    const target = hooks.scope();
    if (!target) { previousApprovalDisplay = ''; return; }
    const suspended = Boolean(document.querySelector('dialog[open]'));
    const key = target.workspaceId + ':' + target.chatId + ':' + suspended;
    if (key === previousApprovalDisplay) return;
    previousApprovalDisplay = key;
    void approvalApi.showApprovalFor(target, suspended).then(positionApproval).catch(() => {
      if (previousApprovalDisplay === key) previousApprovalDisplay = '';
    });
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

  function finishResponse(body: HTMLElement, text: string): void {
    renderChatMarkdown(body, text, (url) => {
      void chatApi.openChatLink(url).catch((error: unknown) => hooks.setNotice(errorText(error)));
    });
    chatUx.setSource(body, text);
    chatUx.updateActions(body);
    chatUx.reveal(body);
  }

  function canRetry(attempt: ChatAttempt): boolean {
    return ['error', 'partial', 'stopped', 'interrupted'].includes(attempt.status) && !attempt.toolsStarted &&
      !((attempt.mode === 'coding' || attempt.mode === 'inspect') && attempt.status === 'interrupted');
  }

  function compactStatus(attempt: ChatAttempt): string {
    if (attempt.noticeCode === 'provider_output_limit' || /response length limit/i.test(attempt.notice ?? '')) {
      return 'Response incomplete — output limit reached.';
    }
    if (attempt.noticeCode === 'provider_tool_call') return 'The model could not produce a valid tool call after retrying.';
    if (attempt.status === 'interrupted') return 'Response interrupted before completion.';
    if (attempt.status === 'stopped') return 'Generation stopped.';
    const label = attempt.noticeCode === 'task_blocked' ? 'Task blocked'
      : attempt.noticeCode === 'task_incomplete' ? 'Task incomplete'
      : attempt.status === 'partial' ? 'Response incomplete' : 'Request failed';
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

  function showLivePhase(run: ActiveChat): void {
    if (!run.body) return;
    if (run.stopping) { chatUx.showWaiting(run.body, 'Stopping…'); return; }
    if (run.phase) {
      const labels = { thinking: 'Thinking…', workspace: 'Working in Workspace…', approval: 'Waiting for approval…', tests: 'Running tests…' };
      chatUx.showWaiting(run.body, labels[run.phase.phase], run.phase);
    } else if (!run.text) {
      chatUx.showWaiting(run.body, 'Starting…');
    }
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
        const dialog = el<HTMLDialogElement>('context-source-dialog');
        el('context-source-title').textContent = type + ' · ' + source.title;
        const content = el('context-source-text');
        content.textContent = source.text;
        const link = el<HTMLButtonElement>('context-source-open');
        const sourceChat = source.chatId;
        link.hidden = !sourceChat || !hub.library()?.chats.some((chat) => chat.id === sourceChat);
        link.onclick = async () => {
          dialog.close();
          if (!sourceChat) return;
          await hooks.onSelectSourceChat(sourceChat);
          if (source.messageId && hub.library()?.current.id === sourceChat) await revealMessage(source.messageId);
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
    if (!review.details && !review.result) {
      article.append(heading, status, time);
    } else {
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

  function renderAttempt(turn: ChatTurnRecord, attempt: ChatAttempt): void {
    const activeRun = hooks.getActiveRun();
    const live = activeRun?.requestId === attempt.id ? activeRun : undefined;
    const body = appendMessage(attempt.mode === 'demo' ? 'demo' : 'ai', '');
    const card = body.closest<HTMLElement>('.message')!;
    card.dataset.requestId = attempt.id;
    const label = card.querySelector('h3');
    if (label?.firstChild) {
      label.firstChild.textContent = attempt.mode === 'demo'
        ? 'Demo reply'
        : hub.desktopState()?.configuration.modelLabels[attempt.model] ?? 'Assistant';
    }
    if (live) {
      live.body = body;
      body.textContent = live.text || attempt.text;
      chatUx.updateActions(body);
      showLivePhase(live);
      return;
    }
    finishResponse(body, attempt.text || (attempt.status !== 'completed' ? attempt.summary ?? '' : ''));
    if (attempt.status !== 'completed') {
      const status = document.createElement('p');
      status.className = 'message-status';
      status.textContent = compactStatus(attempt);
      body.after(status);
    }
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
    const lib = hub.library();
    const last = lib?.current.turns.at(-1)?.attempts.at(-1)?.id === attempt.id;
    if (!activeRun && retryable) {
      options.push({ label: 'Retry', action: () => void hooks.onGenerate({ action: 'retry', turnId: turn.id, attemptId: attempt.id }) });
    }
    if (!activeRun && last && attempt.status === 'completed' && attempt.mode !== 'demo') {
      const regenerate = iconButton('regenerate', 'Regenerate');
      regenerate.onclick = () => void hooks.onGenerate({ action: 'regenerate', turnId: turn.id, attemptId: attempt.id });
      actions.querySelector('.copy-feedback')?.before(regenerate);
    }
    if (!activeRun && attempt.status !== 'completed' && attempt.status !== 'running' && turn.text) {
      options.push({
        label: 'Restore Prompt',
        action: async () => {
          const current = hooks.scope();
          if (hooks.getInputValue() && !await confirmDialog({
            title: 'Replace the draft?',
            message: 'The text in the composer will be replaced with the original prompt.',
            confirmLabel: 'Replace draft',
            destructive: true,
          })) return;
          if (!current || current.chatId !== hooks.scope()?.chatId || current.workspaceId !== hooks.scope()?.workspaceId) return;
          hooks.setInputWithDraft(turn.text);
          hooks.focusInput();
        },
      });
    }
    if (!activeRun && (attempt.mode === 'inspect' || attempt.mode === 'coding') && attempt.status !== 'running') {
      options.push({
        label: 'Run Agent Task Again',
        action: async () => {
          const current = hooks.scope();
          if (await confirmDialog({
            title: 'Run the agent task again?',
            message: 'This is a new agent run in the current Workspace. Its existing approval rules apply.',
            confirmLabel: 'Run again',
          }) && current?.chatId === hooks.scope()?.chatId && current?.workspaceId === hooks.scope()?.workspaceId) {
            void hooks.onGenerate({ action: 'rerun', turnId: turn.id, attemptId: attempt.id });
          }
        },
      });
    }
    const diagnostics = attemptDiagnostics(attempt);
    if (diagnostics) {
      options.push({
        label: 'Show in Activity',
        action: () => { hub.emitActivity('Request details', diagnostics, lib?.current.id); },
      });
    }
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
    const activeRun = hooks.getActiveRun();
    const ownRun = activeRun && hooks.isVisible(activeRun) ? activeRun : undefined;
    const lib = hub.library();
    const turns = [...olderTurns, ...(lib?.current.turns ?? [])];
    const history = lib?.current.approvals ?? [];
    const lastPosition = switched ? scrollPositions.get(lib?.current.id ?? '') ?? Infinity
      : messages.scrollHeight - messages.clientHeight - messages.scrollTop <= 24 ? Infinity : messages.scrollTop;
    chatUx.stopWaiting();
    if (activeRun) activeRun.body = undefined;
    messages.replaceChildren(empty);
    empty.hidden = Boolean(turns.length || ownRun || history.length);
    if (lib?.earlier && olderTurns.length < lib.earlier) {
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
        hooks.renderAttachments(files, turn.attachments);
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

  async function loadEarlier(): Promise<boolean> {
    const target = hooks.scope();
    const lib = hub.library();
    const before = olderTurns[0]?.id ?? lib?.current.turns[0]?.id;
    if (!target || !before) return false;
    try {
      const incoming = await chatApi.chatLibrary({ type: 'earlier', ...target, before }) as ChatTurnRecord[];
      if (target.chatId !== hooks.scope()?.chatId || !incoming.length) return false;
      const anchor = messages.querySelector<HTMLElement>('[data-message-id="' + before + '"]');
      const offset = anchor?.offsetTop;
      olderTurns = [...incoming.filter((turn) => !olderTurns.some(({ id }) => id === turn.id)), ...olderTurns];
      renderMessages();
      const now = messages.querySelector<HTMLElement>('[data-message-id="' + before + '"]');
      if (now && offset !== undefined) chatUx.restoreScroll(messages.scrollTop + now.offsetTop - offset);
      return true;
    } catch (error) {
      hooks.setNotice(errorText(error));
      return false;
    }
  }

  async function revealMessage(id: string): Promise<void> {
    const selected = hooks.scope()?.chatId;
    const selector = '[data-message-id="' + id + '"]';
    while (selected === hooks.scope()?.chatId && !messages.querySelector(selector) && await loadEarlier()) {
      /* Keep loading toward the result. */
    }
    if (selected === hooks.scope()?.chatId) {
      const card = messages.querySelector<HTMLElement>(selector);
      if (!card) return;
      card.tabIndex = -1;
      card.focus({ preventScroll: true });
      card.scrollIntoView({ block: 'center' });
    }
  }

  messages.addEventListener('scroll', positionApproval, { passive: true });
  const resizeObs = new ResizeObserver(positionApproval);
  resizeObs.observe(messages);
  const messageObs = new MutationObserver(() => { if (pendingAnchor()) positionApproval(); });
  messageObs.observe(messages, { childList: true, subtree: true, characterData: true });
  const dialogObs = new MutationObserver(reportApprovalDisplay);
  dialogObs.observe(document.body, { attributes: true, attributeFilter: ['open'], subtree: true });
  window.addEventListener('resize', positionApproval);
  focusApproval.onclick = () => {
    pendingAnchor()?.scrollIntoView({ block: 'nearest' });
    positionApproval();
    requestAnimationFrame(() => void approvalApi.focusApproval().catch(() => undefined));
  };

  approvalApi.onApprovalScroll((delta) => { messages.scrollTop += delta; });
  approvalApi.onApprovalStorageWarning((message) => hooks.setNotice(message));
  approvalApi.onApprovalRecord(({ target, record }) => {
    const current = hub.library()?.current;
    if (!current || current.id !== target.chatId || current.workspaceId !== target.workspaceId) return;
    current.approvals = [...(current.approvals ?? []).filter(({ id }) => id !== record.id), record].sort((a, b) => a.at - b.at);
    renderMessages();
  });

  return {
    renderMessages,
    showLivePhase,
    rememberScroll: (chatId) => {
      const atBottom = messages.scrollHeight - messages.clientHeight - messages.scrollTop <= 24;
      scrollPositions.set(chatId, atBottom ? Infinity : messages.scrollTop);
    },
    clearForWorkspaceSwitch: () => { messages.replaceChildren(empty); },
    resetOlderTurns: () => { olderTurns = []; },
    hasOlderTurns: () => olderTurns.length > 0,
    allLoadedTurns: () => [...olderTurns, ...(hub.library()?.current.turns ?? [])],
    revealMessage,
    reportApprovalDisplay,
    dispose() {
      messages.removeEventListener('scroll', positionApproval);
      window.removeEventListener('resize', positionApproval);
      resizeObs.disconnect();
      messageObs.disconnect();
      dialogObs.disconnect();
    },
  };
}
