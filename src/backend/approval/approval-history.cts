import { win32 as path } from 'node:path';
import type { Review } from '../agent/security/approval-manager.cjs';
import { workspaceText } from '../agent/execution/workspace-tools.cjs';
import type { ChatApproval } from '../chat/chat-data.cjs';

const withheld = '[Sensitive content withheld]';
const sensitive = /:\/\/|(?:\b(?:pass(?:word|wd)?|credential|secret|token|api[ _-]?key|auth(?:orization)?|private[ _-]?key|dsn|connection[ _-]?string)\w*\b.*[:=])|\b(?=[A-Za-z0-9_-]{28,}\b)(?=[A-Za-z0-9_-]*[0-9])(?=[A-Za-z0-9_-]*[A-Za-z])[A-Za-z0-9_-]+/i;

function safe(value: string): string {
  if (sensitive.test(value)) return withheld;
  try { return workspaceText(Buffer.from(value)); }
  catch { return withheld; }
}

export function approvalDetails(review: Review): ChatApproval['details'] {
  if (review.kind === 'policy') return;
  if (review.kind === 'undo' || review.kind === 'changes') {
    // Limit history growth independently from the live, complete diff.
    let remaining = 48 * 1024;
    const files = review.files.map(({ path, operation, diff }) => {
      const lines = [];
      for (const { kind, text } of diff) {
        const cleaned = safe(text);
        remaining -= Buffer.byteLength(cleaned) + 32;
        if (remaining < 0) {
          lines.push({ kind: 'same' as const, text: '[Diff excerpt limit reached]' });
          break;
        }
        lines.push({ kind, text: cleaned });
      }
      return { path: safe(path), operation, diff: lines };
    });
    const action = review.kind === 'undo' ? 'Undo' : files.length === 1 && files[0]?.operation === 'create' ? 'Create' : 'Edit';
    return {
      title: files.length === 1 ? action + ' ' + files[0]!.path : action + ' ' + files.length + ' files',
      lines: [], files,
    };
  }
  if (review.kind !== 'command' && review.kind !== 'test') return;
  const executable = path.basename(review.program);
  const python = /^python\.exe$/i.test(executable);
  const args = review.args;
  const moduleAt = python ? args.indexOf('-m') : -1;
  const module = moduleAt >= 0 ? args[moduleAt + 1] : undefined;
  const cli = args[0]?.endsWith('npm-cli.js');
  // Script positional arguments are unconstrained and may be unlabelled secrets.
  const scriptAt = python ? args.indexOf('--') + 1 : 0;
  const script = !cli && !module && /\.(py|js|mjs|cjs)$/i.test(args[scriptAt] ?? '');
  const recorded = script && args.length > scriptAt + 1 ? [...args.slice(0, scriptAt + 1), '[Script arguments withheld]'] : args;
  const shown = recorded.map((arg) => safe(arg));
  const program = python ? 'python' : cli ? 'npm' : review.kind === 'test' ? 'node' : safe(executable);
  const short = module ? ['-m', module, ...(module === 'pip' ? args.slice(moduleAt + 2).filter((arg, index, flags) =>
    !['--isolated', '--disable-pip-version-check', '--require-virtualenv', '--no-input', '--cache-dir'].includes(arg) &&
    flags[index - 1] !== '--cache-dir').slice(0, 3) : [])] :
    cli ? args.slice(4, 7) : script ? [path.basename(args[scriptAt]!)] : args.slice(0, 2);
  let title = [program, ...short.map(safe)].join(' ');
  if (review.kind === 'command' && review.background && review.port) {
    title = 'Start ' + (module === 'uvicorn' ? 'Uvicorn' : program) + ' :' + review.port;
  }
  return { title: title.slice(0, 140), lines: [
    'Executable: ' + safe(review.program), 'Arguments: ' + JSON.stringify(shown),
    'Working directory: ' + safe(review.kind === 'command' ? review.cwd : review.workspace),
    ...(review.kind === 'command' && review.environment ? ['Python environment: ' + review.environment] : []),
  ] };
}
