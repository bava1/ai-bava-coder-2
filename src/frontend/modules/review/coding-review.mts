import type { ReviewService } from '../../core/adapter.mjs';
import type { FeatureModule } from '../../core/module-contract.mjs';
import type { ChatIdentity } from '../../../shared/types/chat.cjs';
import type { TestRunResult } from '../../../shared/types/agent/index.cjs';

export interface CodingReviewApi {
  show: (chatId: string) => void;
  diagnostics: (chatId: string) => string;
  clear: (chatId: string) => void;
  markChanged: (chatId: string, refresh: boolean) => void;
}

export function setupCodingReview(
  service: ReviewService,
  visible: (identity: ChatIdentity) => boolean,
  notice: (message: string) => void,
) {
  const history = document.querySelector<HTMLDialogElement>('#coding-history')!;
  const historyEntries = document.querySelector('#coding-history-entries')!;
  const historyStatus = document.querySelector('#coding-history-status')!;
  const openHistory = document.querySelector<HTMLButtonElement>('#open-coding-history');
  const closeHistory = document.querySelector('#close-coding-history');
  const undo = document.querySelector<HTMLButtonElement>('#undo-coding-changes')!;
  let revision = 0;
  async function showHistory(): Promise<void> {
    const generation = ++revision;
    undo.disabled = true;
    historyEntries.textContent = 'Loading…';
    try {
      const entries = await service.codingHistory();
      if (generation !== revision || !history.open) return;
      historyEntries.textContent = '';
      if (!entries.length) historyEntries.textContent = 'No coding sessions for this Workspace.';
      for (const [index, entry] of entries.entries()) {
        const label = document.createElement('h3');
        const filesSummary = entry.paths.length ? `${entry.paths.length} file${entry.paths.length === 1 ? '' : 's'}` : 'No files changed';
        label.textContent = (index === 0 ? 'Latest · ' : '') + new Date(entry.at).toLocaleString() + ' · ' + entry.status + ' · ' + filesSummary;
        const details = document.createElement('pre');
        const filesLine = entry.paths.length ? `Files (${entry.paths.length}):\n  ${entry.paths.join('\n  ')}` : 'Files: none';
        details.textContent = [entry.prompt, filesLine, ...entry.actions, entry.recovery ? 'Recovery: ' + entry.recovery : ''].filter(Boolean).join('\n');
        historyEntries.append(label, details);
      }
      undo.disabled = !entries.some(({ recovery }) => recovery && recovery !== 'undone');
    } catch {
      if (generation === revision) historyEntries.textContent = 'Could not open the protected history.';
    }
  }
  const onOpenHistory = () => {
    historyStatus.textContent = '';
    history.showModal();
    void showHistory();
  };
  const onCloseHistory = () => history.close();
  openHistory?.addEventListener('click', onOpenHistory);
  closeHistory?.addEventListener('click', onCloseHistory);
  undo.onclick = async () => {
    undo.disabled = true;
    historyStatus.textContent = '';
    history.close();
    try {
      notice(await service.undoCodingChanges() ? 'Undo completed.' : 'Undo was declined.');
    } catch (failure) {
      notice(failure instanceof Error ? failure.message : 'Could not restore the previous versions.');
    }
  };

  const testResults = new Map<string, { result: TestRunResult; stale: boolean }>();
  let shown: TestRunResult | undefined;
  function diagnostics(chatId: string): string {
    const entry = testResults.get(chatId);
    if (!entry) return '';
    const result = entry.result;
    const { diagnostic } = result;
    return [diagnostic?.command ?? 'Node tests', diagnostic?.status ?? result.status, 'Exit: ' + (result.exitCode ?? 'n/a'),
      entry.stale && 'Files changed after this test.',
      diagnostic?.counts && diagnostic.counts.passed + ' passed, ' + diagnostic.counts.failed + ' failed, ' + diagnostic.counts.total + ' total',
      diagnostic?.error, diagnostic?.location, result.stdout && 'stdout\n' + result.stdout, result.stderr && 'stderr\n' + result.stderr,
      result.truncated && 'Intermediate output was omitted.'].filter(Boolean).join('\n');
  }
  function show(chatId: string): void {
    const output = document.querySelector<HTMLDetailsElement>('#test-run-output')!;
    const entry = testResults.get(chatId);
    const result = entry?.result;
    output.hidden = !result;
    if (!entry || !result) { shown = undefined; return; }
    const summary = document.querySelector('#test-run-summary')!;
    const text = document.querySelector('#test-run-text')!;
    const diagnostic = result.diagnostic;
    const counts = diagnostic?.counts;
    summary.textContent = 'Latest test · ' + (diagnostic?.status ?? result.status) + ' · exit ' + (result.exitCode ?? 'n/a') +
      (counts ? ' · ' + counts.passed + ' passed, ' + counts.failed + ' failed' : '') + (entry.stale ? ' · outdated' : '');
    text.textContent = diagnostics(chatId);
    output.hidden = false;
    if (shown !== result) output.open = false;
    shown = result;
  }
  const stopTestRun = service.onTestRun((result) => {
    testResults.set(result.chatId, { result, stale: false });
    if (visible(result)) show(result.chatId);
  });
  return {
    show,
    diagnostics,
    clear(chatId: string) { testResults.delete(chatId); show(chatId); },
    markChanged(chatId: string, refresh: boolean) {
      const entry = testResults.get(chatId);
      if (entry) entry.stale = true;
      if (refresh) show(chatId);
    },
    dispose() {
      stopTestRun();
      openHistory?.removeEventListener('click', onOpenHistory);
      closeHistory?.removeEventListener('click', onCloseHistory);
      undo.onclick = null;
    },
  };
}

export function createReviewModule(): FeatureModule<CodingReviewApi> {
  return {
    id: 'coding-review',
    slot: 'right-panel',
    mount({ adapter, hub }) {
      const review = setupCodingReview(
        adapter.review,
        (identity) => hub.isVisible(identity),
        (msg) => hub.emitNotice(msg),
      );
      const stopDesktop = hub.subscribe('desktop', (state) => {
        const button = document.getElementById('open-coding-history');
        if (button) button.hidden = state.workspace.status !== 'ready';
      }, true);
      const stopWorkspace = hub.subscribe('workspace', () => {
        const output = document.getElementById('test-run-output');
        if (output) output.hidden = true;
      });
      return {
        api: review,
        dispose() {
          stopDesktop();
          stopWorkspace();
          review.dispose();
        },
      };
    },
  };
}
