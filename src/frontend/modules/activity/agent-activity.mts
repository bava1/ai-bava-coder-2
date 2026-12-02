import type { ChatService } from '../../core/adapter.mjs';
import type { FeatureModule } from '../../core/module-contract.mjs';
import type { StateHub } from '../../core/state-hub.mjs';
import type { AgentUsage } from '../../../shared/types/agent/index.cjs';
import type { ChatMetrics } from '../../../shared/utils/metrics.cjs';
import { setIcon } from '../../ui/ui-controls.mjs';
import {
  buildMetricsReport,
  formatCostUsd,
  formatDurationMs,
  formatTokenCount,
  mergeChatMetrics,
  type MetricsReportAttempt,
} from './activity-metrics.mjs';

export interface AgentActivityApi {
  add: (title: string, description: string, at?: number) => void;
  addBackground: (chatId: string, title: string, detail: string, time?: number) => void;
  setState: (text: string) => void;
  setBackgroundState: (chatId: string, state: string, usage?: AgentUsage) => void;
  renderUsage: (usage: AgentUsage) => void;
  hideUsage: () => void;
  rememberFor: (chatId: string) => void;
  restoreFor: (chatId: string, isActiveRun: boolean) => void;
  clearView: () => void;
  scrollToTop: () => void;
}

function profileName(profile: string): string {
  return profile.charAt(0).toUpperCase() + profile.slice(1);
}

function eventKind(title: string): 'success' | 'warn' | 'run' | 'info' {
  const lower = title.toLowerCase();
  if (/(completed|applied|passed|verified|approved|restored|undone)/.test(lower)) return 'success';
  if (/(failed|error|stopped|rejected|cancelled|incomplete|blocked|unavailable|could not|warning)/.test(lower)) return 'warn';
  if (/(started|request|generating|running|inspect|coding|sending)/.test(lower)) return 'run';
  return 'info';
}

/**
 * Right-panel activity feed, resource usage meters, and diagnostics copy control.
 */
export function createActivityModule(
  getReviewDiagnostics?: (chatId: string) => string,
): FeatureModule<AgentActivityApi> {
  return {
    id: 'activity',
    slot: 'right-panel',
    mount({ container, adapter, hub }: { container: HTMLElement; adapter: { chat: ChatService }; hub: StateHub }) {
      const el = <T extends HTMLElement = HTMLElement>(id: string) => container.querySelector<T>('#' + id)!;
      const agentState = container.querySelector<HTMLElement>('#agent-state');
      const stateCard = agentState?.closest<HTMLElement>('.agent-state') ?? null;
      const eventCount = container.querySelector<HTMLElement>('#activity-event-count');
      const emptyState = container.querySelector<HTMLElement>('#activity-empty');
      const usageSection = el('agent-usage');
      const usageProfile = el('usage-profile');
      const runUsageMeters = container.querySelector<HTMLElement>('#run-usage-meters');
      const exportTxtButton = container.querySelector<HTMLButtonElement>('#export-metrics-txt');
      const exportJsonButton = container.querySelector<HTMLButtonElement>('#export-metrics-json');
      const events = el('events');
      const scroller = container.querySelector<HTMLElement>('.activity-content')!;
      const copyButton = el<HTMLButtonElement>('copy-activity');
      const clearButton = container.querySelector<HTMLButtonElement>('#clear-activity');
      const copyStatus = el('copy-activity-status');

      const clock = new Intl.DateTimeFormat(undefined, { timeStyle: 'medium' });
      const byChat = new Map<string, { entries: HTMLElement[]; usage?: AgentUsage; state?: string; scroll?: number }>();
      let latestUsage: AgentUsage | undefined;
      let latestMetrics: ChatMetrics | undefined;
      let copyTimer: number | undefined;
      let copyRequest = 0;

      function syncMetricsVisibility(): void {
        const hasRun = Boolean(latestUsage);
        const hasChat = Boolean(latestMetrics && (latestMetrics.requests > 0 || latestMetrics.activeMs > 0));
        usageSection.hidden = !hasRun && !hasChat;
        usageProfile.hidden = !hasRun;
        if (runUsageMeters) runUsageMeters.hidden = !hasRun;
      }

      function renderChatMetrics(metrics?: ChatMetrics, lastRunMs?: number): void {
        latestMetrics = metrics;
        syncMetricsVisibility();
        if (!metrics || (metrics.requests === 0 && metrics.activeMs === 0)) return;
        el('metrics-active-time').textContent = formatDurationMs(metrics.activeMs);
        el('metrics-last-run-time').textContent = formatDurationMs(lastRunMs ?? metrics.activeMs);
        el('metrics-requests').textContent = String(metrics.requests);
        el('metrics-cost').textContent = formatCostUsd(metrics);
        el('metrics-input-tokens').textContent = formatTokenCount(metrics.inputTokens, metrics.hasTokenUsage);
        el('metrics-output-tokens').textContent = formatTokenCount(metrics.outputTokens, metrics.hasTokenUsage);
        el('metrics-total-tokens').textContent = formatTokenCount(metrics.totalTokens, metrics.hasTokenUsage);
        el('metrics-in-out-tokens').textContent = metrics.hasTokenUsage
          ? `${formatTokenCount(metrics.inputTokens, true)} / ${formatTokenCount(metrics.outputTokens, true)}`
          : 'N/A';
        el('metrics-llm-time').textContent = formatDurationMs(metrics.llmMs);
        el('metrics-tool-time').textContent = formatDurationMs(metrics.toolMs);
        el('metrics-cached-tokens').textContent = formatTokenCount(metrics.cachedTokens, metrics.hasTokenUsage);
        el('metrics-outcomes').textContent = `${metrics.succeeded} / ${metrics.errors} / ${metrics.retries}`;
        el('metrics-models').textContent = metrics.models.length ? metrics.models.join(', ') : '—';
      }

      function syncFeedMeta(): void {
        const count = events.childElementCount;
        if (emptyState) emptyState.hidden = count > 0;
        if (eventCount) {
          eventCount.hidden = count === 0;
          eventCount.textContent = String(count);
        }
        if (clearButton) clearButton.disabled = count === 0;
      }

      function applyStatus(text: string): void {
        if (agentState) agentState.textContent = text;
        if (stateCard) stateCard.dataset.busy = text !== 'Ready' ? 'true' : 'false';
      }

      function activityEntry(title: string, description: string, at = Date.now()): HTMLElement {
        const entry = document.createElement('li');
        entry.dataset.kind = eventKind(title);
        const now = new Date(at);
        const header = document.createElement('div');
        header.className = 'event-header';
        const time = document.createElement('time');
        time.dateTime = now.toISOString();
        time.textContent = clock.format(now);
        const heading = document.createElement('strong');
        heading.textContent = title;
        header.append(heading, time);
        const detail = document.createElement('p');
        detail.textContent = description;
        entry.append(header);
        if (description.includes('\n') || description.length > 200) {
          const disclosure = document.createElement('details');
          const summary = document.createElement('summary');
          const firstLine = description.split('\n')[0] ?? '';
          summary.textContent = firstLine.length > 175 ? firstLine.slice(0, 172) + '…' : firstLine;
          disclosure.append(summary, detail);
          entry.append(disclosure);
        } else {
          entry.append(detail);
        }
        return entry;
      }

      function add(title: string, description: string, at = Date.now()): void {
        const entry = activityEntry(title, description, at);
        const anchor = events.firstElementChild;
        const before = anchor?.getBoundingClientRect().top;
        const preserve = scroller.scrollTop > 4;
        events.prepend(entry);
        if (events.childElementCount > 150) events.lastElementChild?.remove();
        syncFeedMeta();
        if (preserve && anchor && before !== undefined) scroller.scrollTop += anchor.getBoundingClientRect().top - before;
        else scroller.scrollTop = 0;
      }

      function addBackground(chatId: string, title: string, detail: string, time?: number): void {
        const activity = byChat.get(chatId) ?? { entries: [] };
        activity.entries.unshift(activityEntry(title, detail, time));
        activity.entries.splice(150);
        byChat.set(chatId, activity);
      }

      function renderUsage(usage: AgentUsage): void {
        const before = events.getBoundingClientRect().top;
        const reviewing = scroller.scrollTop > 4;
        latestUsage = usage;
        syncMetricsVisibility();
        usageProfile.textContent = profileName(usage.profile);
        const unlimited = usage.profile === 'unlimited';
        const elapsedMs = unlimited ? usage.elapsedMs : Math.min(usage.elapsedMs, usage.timeoutMs);
        const elapsedText = formatDurationMs(elapsedMs);
        const read = usage.readBytes > 0 && usage.readBytes < 1024 ? `${usage.readBytes} B` : String(+(usage.readBytes / 1024).toFixed(1));
        for (const { id, value, max, text } of [
          { id: 'steps', value: usage.steps, max: usage.maxSteps, text: unlimited ? `${usage.steps} / ∞` : `${usage.steps} / ${usage.maxSteps}` },
          { id: 'calls', value: usage.calls, max: usage.maxCalls, text: unlimited ? `${usage.calls} / ∞` : `${usage.calls} / ${usage.maxCalls}` },
          { id: 'time', value: usage.elapsedMs, max: usage.timeoutMs, text: unlimited ? elapsedText : `${elapsedText} / ${formatDurationMs(usage.timeoutMs)}` },
          { id: 'read', value: usage.readBytes, max: usage.maxReadBytes, text: unlimited ? `${read} KiB` : `${read} / ${usage.maxReadBytes / 1024} KiB` },
        ]) {
          const meter = el<HTMLProgressElement>('usage-' + id + '-meter');
          meter.max = max > 0 ? max : 1;
          meter.value = max > 0 ? value : 0;
          el('usage-' + id).textContent = text;
        }
        if (usage.metrics) {
          const lib = hub.library();
          const base = lib?.current.metrics;
          const combined = base && hub.activeRun() === lib.current.id ? mergeChatMetrics(base, usage.metrics) : usage.metrics;
          renderChatMetrics(combined, usage.metrics.activeMs);
        }
        if (reviewing) scroller.scrollTop += events.getBoundingClientRect().top - before;
      }

      function hideUsage(): void {
        latestUsage = undefined;
        syncMetricsVisibility();
      }

      function clearView(): void {
        events.replaceChildren();
        hideUsage();
        copyStatus.textContent = '';
        syncFeedMeta();
      }

      function rememberFor(chatId: string): void {
        byChat.set(chatId, {
          entries: [...events.children] as HTMLElement[],
          usage: latestUsage,
          state: agentState?.textContent ?? '',
          scroll: scroller.scrollTop,
        });
      }

      function restoreFor(chatId: string, isActiveRun: boolean): void {
        hideUsage();
        const activity = byChat.get(chatId);
        events.replaceChildren(...(activity?.entries ?? []));
        syncFeedMeta();
        if (activity?.usage) renderUsage(activity.usage);
        else {
          const lib = hub.library();
          if (lib && lib.current.id === chatId) {
            const lastMs = lib.current.turns.at(-1)?.attempts.at(-1)?.metrics?.activeMs;
            renderChatMetrics(lib.current.metrics, lastMs);
          }
        }
        scroller.scrollTop = activity?.scroll ?? 0;
        applyStatus(isActiveRun ? activity?.state || 'Generating…' : 'Ready');
      }

      function setBackgroundState(chatId: string, state: string, usage?: AgentUsage): void {
        const activity = byChat.get(chatId) ?? { entries: [] };
        activity.state = state;
        if (usage) activity.usage = usage;
        byChat.set(chatId, activity);
      }

      copyButton.onclick = async () => {
        const request = ++copyRequest;
        window.clearTimeout(copyTimer);
        setIcon(copyButton, 'copy');
        const lib = hub.library();
        const tests = lib && getReviewDiagnostics ? getReviewDiagnostics(lib.current.id) : '';
        const notes = [...events.children].map((entry) =>
          [...entry.querySelectorAll('time, strong, p')].map((part) => part.textContent).join(' ')).join('\n');
        const text = [tests && 'Latest Node test\n' + tests, notes].filter(Boolean).join('\n\n');
        if (!text) { copyStatus.textContent = 'No diagnostics to copy.'; return; }
        try {
          await adapter.chat.copyChatText(text.slice(0, 128 * 1024));
          if (request !== copyRequest) return;
          copyStatus.textContent = '';
          setIcon(copyButton, 'check');
          copyTimer = window.setTimeout(() => setIcon(copyButton, 'copy'), 1000);
        } catch {
          if (request === copyRequest) copyStatus.textContent = 'Could not copy diagnostics.';
        }
      };

      if (clearButton) {
        clearButton.onclick = () => {
          const lib = hub.library();
          if (lib) byChat.delete(lib.current.id);
          clearView();
        };
      }
      syncFeedMeta();

      let exportTimer: number | undefined;
      const copyMetricsReport = async (format: 'text' | 'json', button: HTMLButtonElement | null) => {
        const lib = hub.library();
        const metrics = latestMetrics ?? lib?.current.metrics;
        if (!lib || !metrics) return;
        const desktop = hub.desktopState();
        const workspaceName = desktop?.workspace.status === 'ready' ? desktop.workspace.name : 'General Chats';
        const attempts: MetricsReportAttempt[] = lib.current.turns.flatMap((turn) =>
          turn.attempts.map((a) => ({ prompt: turn.text, at: turn.at, mode: a.mode, model: a.model, status: a.status, metrics: a.metrics })),
        );
        const report = buildMetricsReport({
          workspaceName,
          chatTitle: lib.current.title,
          chatId: lib.current.id,
          createdAt: lib.current.createdAt,
          updatedAt: lib.current.updatedAt,
          version: desktop?.configuration.version ?? '0.3.4',
          host: desktop?.configuration.host,
          metrics,
          attempts,
        });
        try {
          await adapter.chat.copyChatText((format === 'json' ? report.json : report.text).slice(0, 128 * 1024));
          if (button) {
            const original = button.dataset.label ?? (button.dataset.label = button.textContent ?? '');
            window.clearTimeout(exportTimer);
            button.textContent = '✓ Copied';
            exportTimer = window.setTimeout(() => { button.textContent = original; }, 1500);
          }
        } catch { /* ignore clipboard errors */ }
      };
      if (exportTxtButton) exportTxtButton.onclick = () => void copyMetricsReport('text', exportTxtButton);
      if (exportJsonButton) exportJsonButton.onclick = () => void copyMetricsReport('json', exportJsonButton);

      const stopLibrary = hub.subscribe('library', (lib) => {
        if (!lib) { renderChatMetrics(undefined); return; }
        if (hub.activeRun() !== lib.current.id) {
          const lastMs = lib.current.turns.at(-1)?.attempts.at(-1)?.metrics?.activeMs;
          renderChatMetrics(lib.current.metrics, lastMs);
        }
      });

      const stopActivity = hub.onActivity(({ title, detail, chatId, time }) => {
        const lib = hub.library();
        if (!chatId || (lib && lib.current.id === chatId)) add(title, detail, time);
        else addBackground(chatId, title, detail, time);
      });

      const api: AgentActivityApi = {
        add,
        addBackground,
        setState: applyStatus,
        setBackgroundState,
        renderUsage,
        hideUsage,
        rememberFor,
        restoreFor,
        clearView,
        scrollToTop: () => {
          events.firstElementChild?.scrollIntoView({ block: 'nearest' });
          scroller.scrollTop = 0;
        },
      };

      return {
        api,
        dispose() {
          stopLibrary();
          stopActivity();
          copyButton.onclick = null;
          if (exportTxtButton) exportTxtButton.onclick = null;
          if (exportJsonButton) exportJsonButton.onclick = null;
          if (clearButton) clearButton.onclick = null;
          window.clearTimeout(copyTimer);
          window.clearTimeout(exportTimer);
        },
      };
    },
  };
}
