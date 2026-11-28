import type { DesktopApi } from '../shared/contracts/desktop-api.cjs';
import type { ChatIdentity } from '../backend/chat/chat-data.cjs';
import type { TestRunResult } from '../backend/agent/coding/coding-process.cjs';

export function setupCodingReview(desktop: DesktopApi, visible: (identity: ChatIdentity) => boolean,
  notice: (message: string) => void) {
  const history = document.querySelector<HTMLDialogElement>('#coding-history')!;
  const historyEntries = document.querySelector('#coding-history-entries')!;
  const historyStatus = document.querySelector('#coding-history-status')!;
  const undo = document.querySelector<HTMLButtonElement>('#undo-coding-changes')!;
  let revision = 0;
  async function showHistory(): Promise<void> {
    const generation = ++revision;
    undo.disabled = true;
    historyEntries.textContent = 'Loading…';
    try {
      const entries = await desktop.codingHistory();
      if (generation !== revision || !history.open) return;
      historyEntries.textContent = '';
      if (!entries.length) historyEntries.textContent = 'No coding sessions for this Workspace.';
      for (const entry of entries) {
        const label = document.createElement('h3');
        label.textContent = new Date(entry.at).toLocaleString() + ' · ' + entry.status;
        const details = document.createElement('pre');
        details.textContent = [entry.prompt, ...entry.actions, entry.recovery ? 'Recovery: ' + entry.recovery : ''].join('\n');
        historyEntries.append(label, details);
      }
      undo.disabled = !entries.some(({ recovery }) => recovery && recovery !== 'undone');
    } catch {
      if (generation === revision) historyEntries.textContent = 'Could not open the protected history.';
    }
  }
  document.querySelector('#open-coding-history')?.addEventListener('click', () => {
    historyStatus.textContent = '';
    history.showModal();
    void showHistory();
  });
  document.querySelector('#close-coding-history')?.addEventListener('click', () => history.close());
  undo.onclick = async () => {
    undo.disabled = true;
    historyStatus.textContent = '';
    history.close();
    try {
      notice(await desktop.undoCodingChanges() ? 'Undo completed.' : 'Undo was declined.');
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
  desktop.onTestRun((result) => {
    testResults.set(result.chatId, { result, stale: false });
    if (visible(result)) show(result.chatId);
  });
  return { show, diagnostics, clear(chatId: string) { testResults.delete(chatId); show(chatId); },
    markChanged(chatId: string, refresh: boolean) {
      const entry = testResults.get(chatId);
      if (entry) entry.stale = true;
      if (refresh) show(chatId);
    } };
}
