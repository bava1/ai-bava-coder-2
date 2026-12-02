import { isRecord } from '../../../providers/contract/llm-provider.cjs';
import type { LlmToolCall } from '../../../providers/contract/llm-provider.cjs';
import { workspaceLimits } from '../../execution/workspace-tools.cjs';

export function historyArguments(raw: string): string | undefined {
  if (!raw.trim()) return '{}'; // Wire representation of omitted arguments.
  try { JSON.parse(raw); return raw; }
  catch { return undefined; }
}

export function callKey(call: LlmToolCall): string {
  const { name, arguments: raw } = call.function;
  try {
    const args: unknown = JSON.parse(raw);
    if (isRecord(args)) {
      if (typeof args.path === 'string') args.path = args.path.replaceAll('\\', '/');
      if (typeof args.query === 'string') args.query = args.query.toLowerCase();
      if (typeof args.extension === 'string') args.extension = args.extension.replace(/^\./, '').toLowerCase();
      if (name === 'read_file') {
        args.startLine ??= 1;
        args.limit ??= workspaceLimits.fileLines;
      }
      if (['list_directory', 'search_files', 'search_text'].includes(name)) {
        if (args.path === undefined) args.path = '.';
        if (args.limit === undefined) args.limit = name === 'search_text' ? 12 : 20;
      }
      return name + ':' + JSON.stringify(Object.fromEntries(Object.entries(args).sort(([a], [b]) => a.localeCompare(b))));
    }
  } catch {
    // Invalid arguments are still validated by the registry.
  }
  return name + ':' + raw;
}
