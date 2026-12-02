import type { ExecutionPhase } from '../../../shared/contracts/desktop-api.cjs';
import type { ChatService } from '../../core/adapter.mjs';
import { iconButton, setIcon } from '../../ui/ui-controls.mjs';

export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  const part = (value: number) => String(value).padStart(2, '0');
  const hours = Math.floor(seconds / 3600);
  const clock = part(Math.floor(seconds / 60) % 60) + ':' + part(seconds % 60);
  return hours ? part(hours) + ':' + clock : clock;
}

export function setupChatUx(desktop: Pick<ChatService, 'copyChatText' | 'showContextMenu'>, messages: HTMLElement, notice?: (message: string) => void) {
  const chat = messages.closest<HTMLElement>('.chat')!;
  const jump = document.querySelector<HTMLButtonElement>('#latest-message')!;
  const sources = new WeakMap<HTMLElement, string>();
  const nearBottom = () => messages.scrollHeight - messages.clientHeight - messages.scrollTop <= 24;
  let follow = true;
  let waiting: HTMLElement | undefined;
  let timer: number | undefined;
  let updateClock: (() => void) | undefined;
  const row = document.createElement('div');
  row.className = 'chat-wait';
  row.setAttribute('role', 'status');
  const dots = document.createElement('span');
  dots.className = 'thinking-dots';
  dots.setAttribute('aria-hidden', 'true');
  dots.append(...Array.from({ length: 3 }, () => document.createElement('span')));
  const label = document.createElement('span');
  const clock = document.createElement('span');
  clock.className = 'thinking-time';
  clock.setAttribute('aria-hidden', 'true');
  row.append(dots, label, clock);

  function scrollBottom(): void { messages.scrollTop = messages.scrollHeight; }
  function restoreScroll(position: number): void {
    messages.scrollTop = position === Infinity ? messages.scrollHeight : position;
    follow = nearBottom();
    jump.hidden = follow;
  }
  function mutate(action: () => void): void {
    action();
    if (follow) scrollBottom();
    jump.hidden = follow || nearBottom();
  }
  messages.addEventListener('scroll', () => { follow = nearBottom(); jump.hidden = follow; });
  jump.onclick = () => {
    follow = true;
    scrollBottom();
    if (document.activeElement === jump) messages.focus({ preventScroll: true });
    jump.hidden = true;
  };
  new ResizeObserver(() => {
    chat.style.setProperty('--chat-scrollbar', (messages.offsetWidth - messages.clientWidth) + 'px');
    if (follow) scrollBottom();
    jump.hidden = follow || nearBottom();
  }).observe(messages);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) updateClock?.(); });

  const bar = document.querySelector<HTMLElement>('#chat-status-bar');
  const barLabel = document.querySelector<HTMLElement>('#chat-status-label');
  const barStep = document.querySelector<HTMLElement>('#chat-status-step');
  const barTimer = document.querySelector<HTMLElement>('#chat-status-timer');
  let runStartedAt = 0;

  function stopWaiting(): void {
    if (timer !== undefined) window.clearInterval(timer);
    timer = undefined;
    updateClock = undefined;
    waiting = undefined;
    row.remove();
  }

  function startStatusBar(status: string, startedAt?: number): void {
    if (!bar || !barLabel || !barTimer) return;
    if (timer !== undefined) window.clearInterval(timer);
    bar.hidden = false;
    bar.dataset.state = 'running';
    barLabel.textContent = status;
    const start = startedAt ?? (runStartedAt || (performance.timeOrigin + performance.now()));
    if (!runStartedAt) runStartedAt = start;
    updateClock = () => {
      barTimer.textContent = formatElapsed((performance.timeOrigin + performance.now()) - runStartedAt);
    };
    updateClock();
    timer = window.setInterval(updateClock, 1000);
  }

  function showWaiting(body: HTMLElement, status: string, phase?: ExecutionPhase): void {
    const article = body.closest<HTMLElement>('.message')!;
    article.hidden = !body.textContent;
    waiting = article;
    startStatusBar(status, phase?.startedAt);
  }

  function setStatusStep(step?: number): void {
    if (!barStep) return;
    if (step && step > 0) {
      barStep.hidden = false;
      barStep.textContent = `Step ${step}`;
    } else {
      barStep.hidden = true;
    }
  }

  function setStatusResult(state: 'completed' | 'partial' | 'stopped' | 'error', text: string, elapsedMs?: number): void {
    stopWaiting();
    const totalMs = elapsedMs ?? (runStartedAt ? Math.max(0, (performance.timeOrigin + performance.now()) - runStartedAt) : 0);
    runStartedAt = 0;
    if (!bar || !barLabel || !barTimer) return;
    bar.hidden = false;
    bar.dataset.state = state;
    barLabel.textContent = text;
    if (barStep) barStep.hidden = true;
    barTimer.textContent = formatElapsed(totalMs);
  }

  function clearStatusBar(): void {
    stopWaiting();
    runStartedAt = 0;
    if (bar) {
      bar.hidden = true;
      bar.dataset.state = 'idle';
    }
    if (barStep) barStep.hidden = true;
  }

  function reveal(body: HTMLElement): void {
    const article = body.closest<HTMLElement>('.message')!;
    article.hidden = false;
  }

  function copy(text: string, button?: HTMLButtonElement): void {
    void desktop.copyChatText(text).then(() => {
      const feedback = button?.parentElement?.querySelector<HTMLElement>('.copy-feedback');
      if (button) {
        setIcon(button, 'check');
        if (feedback) feedback.textContent = 'Copied';
        window.setTimeout(() => {
          setIcon(button, 'copy');
          if (feedback) feedback.textContent = '';
        }, 1200);
      }
      if (!feedback) notice?.('Copied to clipboard.');
    }, () => {
      notice?.('This text could not be copied.');
    });
  }

  function copyButton(name: string, value: () => string): HTMLButtonElement {
    const button = iconButton('copy', name);
    button.classList.add('copy-action');
    button.onclick = () => copy(value(), button);
    return button;
  }

  function setSource(body: HTMLElement, source: string): void {
    sources.set(body, source);
    for (const block of body.querySelectorAll('pre')) {
      const code = block.querySelector('code');
      if (code) block.prepend(copyButton('Copy Code Block', () => code.textContent ?? ''));
    }
  }

  function setLiveSource(body: HTMLElement, source: string): void { sources.set(body, source); }

  function createActions(body: HTMLElement, role: 'user' | 'demo' | 'ai'): HTMLElement {
    const actions = document.createElement('span');
    actions.className = 'message-actions';
    const copyControl = copyButton(role === 'user' ? 'Copy Message' : 'Copy Response', () => body.innerText);
    copyControl.disabled = !body.textContent;
    const feedback = document.createElement('span');
    feedback.className = 'copy-feedback';
    feedback.setAttribute('role', 'status');
    actions.append(copyControl, feedback);
    return actions;
  }

  function updateActions(body: HTMLElement): void {
    for (const button of body.closest('.message')?.querySelectorAll<HTMLButtonElement>('.message-actions .copy-action') ?? []) {
      button.disabled = !body.textContent;
    }
  }

  messages.addEventListener('contextmenu', async (event) => {
    if (!(event.target instanceof Element)) return;
    const message = event.target.closest<HTMLElement>('.message');
    const body = event.target.closest<HTMLElement>('.message-body') ?? message?.querySelector<HTMLElement>('.message-body');
    if (!message || !body) return;
    event.preventDefault();
    const selection = window.getSelection();
    const code = event.target.closest('pre')?.querySelector('code')?.textContent;
    try {
      const action = await desktop.showContextMenu({ kind: 'chat', role: message.classList.contains('message--user') ? 'user' : 'assistant',
        selection: selection?.toString() ?? '',
        plain: body.innerText, markdown: sources.get(body) || body.textContent || '', code: code ?? undefined });
      if (action === 'select' && selection && body.isConnected) {
        const range = document.createRange();
        range.selectNodeContents(body);
        selection.removeAllRanges();
        selection.addRange(range);
      }
    } catch { /* A focus or navigation change can invalidate the menu. */ }
  });

  return { mutate, startStatusBar, showWaiting, reveal, stopWaiting, setStatusStep, setStatusResult, clearStatusBar,
    createActions, setSource, setLiveSource, updateActions, restoreScroll,
    copyMarkdown: (body: HTMLElement) => copy(sources.get(body) || body.textContent || '') };
}
