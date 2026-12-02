import { isRecord } from '../../../providers/contract/llm-provider.cjs';
import { diagnosticText } from '../evidence/diagnostics.cjs';
import type { Evidence } from '../types.cjs';

export function evidenceSummary(evidence: Iterable<Evidence>, diagnostics: Iterable<Record<string, unknown>> = []): string {
  const lines: string[] = [];
  let latestTest: string | undefined;
  for (const { name, data } of evidence) {
    if ((name === 'propose_changes' || name === 'write_file' || name === 'edit_file' || name === 'delete_file' || name === 'run_tests') && isRecord(data)) {
      if (data.status === 'applied' && Array.isArray(data.changes) && data.changes.length) {
        for (const change of data.changes.filter(isRecord)) lines.push(diagnosticText(change.operation) + ' ' + diagnosticText(change.path));
      } else if (data.status === 'applied' && Array.isArray(data.files)) lines.push('Applied: ' + data.files.map(diagnosticText).join(', '));
      else if (data.status === 'rejected') lines.push('File changes declined.');
      if (typeof data.tests === 'string') latestTest = 'Latest test status: ' + data.tests +
        (typeof data.error === 'string' ? ' · ' + data.error : '');
    } else if (name === 'run_command' || name === 'manage_process') continue;
    else if (isRecord(data) && typeof data.path === 'string') lines.push('Read ' + diagnosticText(data.path));
    else if (isRecord(data) && Array.isArray(data.entries)) lines.push(name + ': ' + data.entries.length + ' result(s)');
    else lines.push(name + ': completed');
  }
  if (latestTest) lines.push(latestTest);
  const recorded = [...diagnostics];
  const operations = recorded.flatMap((entry, index) => {
    const items = Array.isArray(entry.processes) ? entry.processes.filter(isRecord) :
      [isRecord(entry.process) ? { ...entry.process, ...entry } : entry];
    return items.map((item) => {
      const heading = [diagnosticText(entry.label), diagnosticText(item.status), diagnosticText(item.id),
        diagnosticText(item.url), diagnosticText(item.tests), typeof item.exitCode === 'number' && 'exit ' + item.exitCode,
        item.reachable === false ? 'HTTP unreachable' : item.reachable === true ? 'HTTP ' + item.statusCode + (item.ready === false ? ' (not ready)' : '') : '',
        item.reused === true && 'cached'].filter(Boolean).join(' · ');
      const output = (index >= recorded.length - 10 ? ['stdout', 'stderr', 'error'] : ['error']).flatMap((stream) => {
        const value = diagnosticText(item[stream]);
        return value ? ['  - ' + stream + ' `' + value + '`'] : [];
      });
      return '- `' + heading + '`' + (output.length ? '\n' + output.join('\n') : '');
    });
  });
  return ['**Collected evidence (local summary)**', '', ...new Set(operations), ...[...new Set(lines)].slice(0, 20).map((line) => '- ' + line)].join('\n');
}
