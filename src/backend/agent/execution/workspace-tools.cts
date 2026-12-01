import { posix } from 'node:path';
import { ChatError } from '../../providers/contract/llm-provider.cjs';
import { ToolRegistry, normalizeAlias } from '../core/tool-registry.cjs';
import { workspaceParts, WorkspaceReadSizeError } from '../security/workspace-security.cjs';
import type { WorkspaceRoot } from '../security/workspace-security.cjs';

export const workspaceLimits = {
  fileBytes: 256 * 1024,
  readBytes: 16384 * 1024,
  fileLines: 1000,
  results: 80,
  depth: 8,
  entries: 4000,
} as const;
const textExtensions = new Set(('txt md mdx rst adoc csv tsv json jsonc json5 yaml yml toml ini xml html htm svg css scss less js jsx mjs cjs ts tsx mts cts py pyi go rs java kt kts swift cs fs rb php sql c h cpp hpp cc sh bash zsh bat cmd ps1 vue svelte astro hbs ejs pug jinja jinja2 j2 prisma gradle proto graphql graphqls gql cfg cmake csproj fsproj sln tf hcl lock example sample template').split(' '));
const textNames = /^(?:readme|license|copying|notice|makefile|dockerfile|gemfile|rakefile|\.(?:gitignore|gitattributes|editorconfig|dockerignore|npmrc|python-version|nvmrc|node-version|flake8|coveragerc|prettierrc|eslintrc))$/i;
const unsafeText = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----|\b(?:nvapi-|ghp_|gho_|github_pat_|sk-(?:proj-)?|xox[baprs]-)[A-Za-z0-9_-]{20,}|\b(?:AKIA|ASIA)[A-Z0-9]{16}\b|(?:api[ _-]?key|password|client[ _-]?secret|access[ _-]?token|authorization)['"]?\s*[:=]\s*['"]?[A-Za-z0-9_./+~-]{12,}/i;

export function supportsText(path: string): boolean {
  return textNames.test(posix.basename(path)) || textExtensions.has(posix.extname(path).slice(1).toLowerCase());
}

export function workspaceText(bytes: Buffer, preserveBom = false): string {
  let text: string;
  try { text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: preserveBom }).decode(bytes); }
  catch { throw new ChatError('This file is not valid UTF-8 text.'); }
  if (/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(text)) throw new ChatError('Binary content is blocked.');
  if (unsafeText.test(text)) throw new ChatError('Potential credentials were detected. The file was blocked.');
  return text;
}

const schema = {
  path: { type: 'string', description: 'A relative Workspace path. Use "." for the root directory.', maxLength: 240 },
  limit: { type: 'integer', minimum: 1, maximum: workspaceLimits.results },
  query: { type: 'string', description: 'Literal search text.', minLength: 1, maxLength: 160 },
  extension: { type: 'string', description: 'File extension, such as ts or .ts.', maxLength: 16 },
  startLine: { type: 'integer', minimum: 1, maximum: 100_000 },
};

function parseArguments(raw: string): Record<string, unknown> {
  const value: Record<string, unknown> = JSON.parse(raw);
  const invalid = (message: string): never => { throw new ChatError(message, 'invalid_arguments'); };
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === 'string' && (!item.trim() || /[\x00-\x1f]/.test(item) ||
        (key === 'extension' && !/^\.?[a-z0-9]+$/i.test(item)))) {
      invalid(key + ' must be non-blank and contain no control characters.' +
        (key === 'extension' ? ' Use a file extension such as .js.' : ''));
    }
  }
  return value;
}

interface Entry { path: string; directory: boolean }

async function* walk(
  root: WorkspaceRoot, start: string, maxDepth: number, signal: AbortSignal, scan: { remaining: number; truncated: boolean },
): AsyncGenerator<Entry> {
  const queue = [{ path: start, depth: 0 }];
  for (const directory of queue) {
    if (scan.remaining <= 0) break;
    try {
      for await (const entry of root.entries(directory.path, signal)) {
        if (--scan.remaining < 0) { scan.truncated = true; return; }
        if (!entry) continue;
        const path = directory.path === '.' ? entry.name : directory.path + '/' + entry.name;
        if (path.length > 240) { scan.truncated = true; continue; }
        yield { path, directory: entry.directory };
        if (entry.directory && directory.depth < maxDepth) queue.push({ path, depth: directory.depth + 1 });
        else if (entry.directory && maxDepth !== 0) scan.truncated = true;
      }
    } catch (error) {
      signal.throwIfAborted();
      if (directory.path === start) throw error;
      scan.truncated = true;
    }
  }
  if (scan.remaining <= 0) scan.truncated = true;
}

export function createWorkspaceReader(root: WorkspaceRoot, readBudget: number = workspaceLimits.readBytes, onRead?: (bytes: number) => void) {
  let unreadBytes = readBudget;
  return async (path: string, maxFileBytes: number, signal: AbortSignal): Promise<Buffer> => {
    const budgetError = () => new ChatError('The remaining file reading budget is too small for this read.', 'file_read_limit');
    if (!unreadBytes) throw budgetError();
    let bytes: Buffer;
    try { bytes = await root.read(path, Math.min(unreadBytes, maxFileBytes), signal); }
    catch (error) {
      if (error instanceof WorkspaceReadSizeError && error.bytes <= maxFileBytes) throw budgetError();
      throw error;
    }
    unreadBytes -= bytes.length;
    onRead?.(bytes.length);
    return bytes;
  };
}

export function createWorkspaceTools(root: WorkspaceRoot, readBytes = createWorkspaceReader(root)): ToolRegistry {
  const registry = new ToolRegistry();
  let unscannedEntries: number = workspaceLimits.entries;

  async function read(path: string, signal: AbortSignal): Promise<string[]> {
    if (!supportsText(path)) {
      throw new ChatError('Only allowlisted UTF-8 text and source files can be read as lines; inspect binary or data files via Python or PowerShell.');
    }
    const bytes = await readBytes(path, workspaceLimits.fileBytes, signal);
    return workspaceText(bytes).split(/\r\n|\n|\r/);
  }

  function register(
    name: string, description: string, required: string[], keys: (keyof typeof schema)[],
    execute: (args: Record<string, unknown>, signal: AbortSignal) => Promise<unknown>,
  ): void {
    registry.register({
      definition: { type: 'function', function: { name, description, parameters: {
        type: 'object', properties: Object.fromEntries(keys.map((key) => [key, name === 'read_file' && key === 'limit'
          ? { ...schema.limit, maximum: workspaceLimits.fileLines, description: 'Maximum number of lines on this page.' }
          : schema[key]])),
        required, additionalProperties: false,
      } } },
      normalize(args, changes) {
        if (keys.includes('startLine')) normalizeAlias(args, 'startLine', ['start_line'], changes);
        if (keys.includes('limit')) normalizeAlias(args, 'limit', ['maxResults', 'max_results'], changes);
        if (name === 'search_files') normalizeAlias(args, 'query', ['pattern'], changes);
        for (const field of ['startLine', 'limit'] as const) {
          const value = args[field];
          if (keys.includes(field)) {
            if (typeof value === 'string' && /^\d{1,6}(\.0+)?$/.test(value.trim())) {
              args[field] = Math.round(Number(value.trim()));
              changes.push(field + ': string → integer');
            } else if (typeof value === 'number' && Number.isFinite(value) && !Number.isInteger(value)) {
              args[field] = Math.round(value);
              changes.push(field + ': float → integer');
            }
          }
        }
        if (keys.includes('query') && (typeof args.query === 'boolean' ||
            (typeof args.query === 'number' && Number.isFinite(args.query)))) {
          args.query = String(args.query);
          changes.push('query: scalar → string');
        }
      },
      execute(raw, signal) {
        const args = parseArguments(raw);
        if (typeof args.path === 'string') {
          try { args.path = workspaceParts(args.path).join('/') || '.'; }
          catch { throw new ChatError('path must be a relative Workspace path without traversal or protected components.', 'invalid_arguments'); }
        }
        return execute(args, signal);
      },
    });
  }

  register('read_file', 'Read numbered UTF-8 lines with {"path":"src/index.js","startLine":1,"limit":40}. ' +
    'startLine is one-based. limit caps the number of lines on this page. Use nextLine for the next page.',
  ['path'], ['path', 'startLine', 'limit'], async (args, signal) => {
    const path = args.path as string;
    const lines = await read(path, signal);
    const start = (args.startLine as number | undefined ?? 1) - 1;
    const limit = Math.min(lines.length, start + (args.limit as number | undefined ?? workspaceLimits.fileLines));
    const selected = [];
    let characters = 0;
    let line = start;
    for (; line < limit; line++) {
      const content = lines[line] ?? '';
      if (selected.length && characters + content.length > 12000) break;
      selected.push({ line: line + 1, text: content.slice(0, 4000), ...(content.length > 4000 ? { truncated: true } : {}) });
      characters += content.length;
    }
    return { path, lines: selected, nextLine: line < lines.length ? line + 1 : null };
  });

  function registerSearch(name: string, description: string, kind: 'list' | 'names' | 'text'): void {
    const keys: (keyof typeof schema)[] = ['path', 'limit'];
    if (kind !== 'list') keys.push('query', 'extension');
    register(name, description, kind === 'text' ? ['query'] : [], keys, async (args, signal) => {
      const start = (args.path as string | undefined) ?? '.';
      const limit = (args.limit as number | undefined) ?? (kind === 'text' ? 12 : 20);
      const query = (args.query as string | undefined)?.toLowerCase() ?? '';
      const extension = (args.extension as string | undefined)?.toLowerCase().replace(/^\.?/, '.');
      const entries: unknown[] = [];
      const scan = { remaining: unscannedEntries, truncated: unscannedEntries <= 0 };
      let readLimitReached = false;
      try {
        for await (const entry of walk(root, start, kind === 'list' ? 0 : workspaceLimits.depth - 1, signal, scan)) {
          if (kind === 'list') entries.push({ path: entry.path, type: entry.directory ? 'directory' : 'file' });
          else if (!entry.directory && (!extension || posix.extname(entry.path).toLowerCase() === extension)) {
            if (kind === 'names' && posix.basename(entry.path).toLowerCase().includes(query)) entries.push({ path: entry.path });
            if (kind === 'text' && supportsText(entry.path)) {
              let lines: string[];
              try { lines = await read(entry.path, signal); }
              catch (error) {
                signal.throwIfAborted();
                scan.truncated = true;
                if (error instanceof ChatError && error.code === 'file_read_limit') {
                  readLimitReached = true;
                  break;
                }
                continue;
              }
              for (const [index, line] of lines.entries()) {
                const at = line.toLowerCase().indexOf(query);
                if (at < 0) continue;
                entries.push({ path: entry.path, line: index + 1, text: line.slice(Math.max(0, at - 30), at + 130) });
                if (entries.length >= limit) break;
              }
            }
          }
          if (entries.length >= limit) { scan.truncated = true; break; }
        }
      } finally {
        unscannedEntries = Math.max(0, scan.remaining);
      }
      return { entries, truncated: scan.truncated, ...(readLimitReached && { readLimitReached }) };
    });
  }

  registerSearch('list_directory', 'List immediate files and directories in a Workspace directory.', 'list');
  registerSearch('search_files', 'Find Workspace files by a literal name fragment and/or extension.', 'names');
  registerSearch('search_text', 'Find a literal string in UTF-8 Workspace files and return numbered matching excerpts.', 'text');
  return registry;
}
