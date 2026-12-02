import { isRecord } from '../../../providers/contract/llm-provider.cjs';
import { workspaceText } from '../../execution/workspace-tools.cjs';
import type { ToolResult } from '../tool-registry.cjs';

export function diagnosticText(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) return '';
  try { return workspaceText(Buffer.from(value)).trim().replace(/\s+/g, ' ').replaceAll('`', 'ʼ').slice(0, 360); }
  catch { return '[Sensitive details withheld]'; }
}

export function scrubSecret(value: unknown, apiKey?: string): unknown {
  if (typeof value === 'string' && apiKey && value.includes(apiKey)) {
    return value.replaceAll(apiKey, '[withheld]');
  }
  return value;
}

export function activityDetail(name: string, result: ToolResult, bytes: number): string {
  if (!result.ok) return result.error;
  if (isRecord(result.data)) {
    const data = result.data;
    if (name === 'read_file' && typeof data.path === 'string' && Array.isArray(data.lines)) {
      return 'Read ' + data.path + ' · ' + data.lines.length + ' line(s).';
    }
    if (name === 'propose_changes' || name === 'write_file' || name === 'edit_file' || name === 'delete_file') {
      if (data.status === 'rejected') return 'Changes declined.';
      if (Array.isArray(data.changes)) {
        const files = data.changes.filter(isRecord).map(({ operation, path }) => operation + ' ' + path);
        return 'Applied ' + files.join(', ') + '. ' + (data.description ?? '');
      }
    }
    if (name === 'run_tests') {
      if (data.reused) return 'Previous test result reused. No changes since the run.';
      const counts = isRecord(data.counts) ? ' · ' + data.counts.passed + ' passed, ' + data.counts.failed + ' failed' : '';
      const exit = data.exitCode === undefined ? '' : ' · exit ' + (data.exitCode ?? 'n/a');
      return [String(data.tests) + exit + counts, data.error, data.location, data.hint].filter(Boolean).join('\n');
    }
    if (name === 'run_command') {
      const exit = data.exitCode == null ? '' : ' · exit ' + data.exitCode;
      const failed = data.status === 'failed' || (typeof data.exitCode === 'number' && data.exitCode !== 0);
      const output = ['stdout', 'stderr'].flatMap((stream) => {
        const value = data[stream];
        if (typeof value !== 'string' || !value) return [];
        const preview = value.length <= 450 ? value
          : failed ? value.slice(0, 140) + '\n...\n' + value.slice(-300)
          : value.slice(0, 450);
        return [stream + ': ' + preview];
      });
      return [data.reused ? 'Previous command result · ' + data.status + exit : 'Command ' + data.status + exit,
        data.url, data.id && 'Process ID: ' + data.id, data.error, ...output, data.truncated && 'Output excerpt.'].filter(Boolean).join('\n');
    }
    if (Array.isArray(data.entries)) return data.entries.length + ' result(s).';
  }
  return 'Tool completed (' + bytes + ' bytes).';
}

export function diagnosticLabel(name: string, raw?: string): string {
  if (!raw) return name;
  const input: unknown = JSON.parse(raw);
  if (!isRecord(input)) return name;
  if (name === 'manage_process') {
    return ['list', 'status', 'stop', 'probe'].includes(String(input.action)) ? name + ' ' + input.action : name;
  }
  if (name !== 'run_command') return name;
  const command = input.command ?? input.cmd ?? input.program ?? input.executable;
  if (typeof command !== 'string' || !/^(?:python|node|system_node|npm|git)(?:\.exe)?$/i.test(command)) return name;
  if (!Array.isArray(input.args)) return command;
  const [first, second, third, ...rest] = input.args;
  const args: string[] = [];
  if (typeof first === 'string' && /^(?:--version|--test|-m|status|diff|log|branch|test|ls|list|run|install|ci)$/.test(first)) args.push(first);
  if (typeof first === 'string' && /^[a-zA-Z0-9_./\\ -]{1,100}\.(?:[cm]?js|py)$/i.test(first)) args.push(first);
  if (/^npm(?:\.exe)?$/i.test(command) && first === 'run' && typeof second === 'string' && /^[\w:.-]{1,80}$/.test(second)) args.push(second);
  if (command.toLowerCase().replace(/\.exe$/, '') === 'python' && first === '-m' &&
      typeof second === 'string' && /^(?:uvicorn|venv|pip|pytest|alembic)$/.test(second)) {
    args.push(second);
    if (second === 'uvicorn') {
      args.push(typeof third === 'string' && /^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*:[A-Za-z_]\w*$/.test(third) &&
        third.length <= 100 ? third : '[invalid target]');
      for (let i = 0; i < Math.min(rest.length, 12); i++) {
        const flag = rest[i];
        if (typeof flag !== 'string') continue;
        if (flag === '--app-dir' || flag === '--host' || flag === '--port') {
          const value = rest[++i];
          if (flag === '--app-dir') args.push(flag, value === 'src' || value === '.' ? value : '[path withheld]');
          else if (flag === '--host') args.push(flag, value === '127.0.0.1' ? value : '[invalid host]');
          else args.push(flag, typeof value === 'string' && /^\d{1,5}$/.test(value) ? value : '[invalid port]');
        } else if (/^--(?:reload|no-access-log|use-colors|proxy-headers|forwarded-allow-ips|workers|log-level|env-file|root-path)$/.test(flag)) {
          args.push(flag);
        } else {
          args.push('[option withheld]');
        }
      }
    } else if (second === 'pip' && typeof third === 'string' && /^(?:--version|list|show|install)$/.test(third)) args.push(third);
  }
  const cwd = typeof input.cwd === 'string' && input.cwd !== '.' ? ' · cwd ' + input.cwd : '';
  const environment = input.environment === 'system' || input.environment === 'venv' ? ' · Python ' + input.environment : '';
  const background = input.background === true ? ' · background' : '';
  const port = typeof input.port === 'number' && Number.isInteger(input.port) && input.port >= 1024 && input.port <= 65535
    ? ' · port ' + input.port : '';
  return diagnosticText([command, ...(args.length ? args : input.args.length ? ['[arguments withheld]'] : [])].join(' ') +
    cwd + environment + background + port) || name;
}
