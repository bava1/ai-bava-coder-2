import { createHash } from 'node:crypto';
import { ChatError, isRecord } from '../../providers/llm-provider.cjs';
import { workspaceParts } from '../security/workspace-security.cjs';
import { supportsText, workspaceText } from '../execution/workspace-tools.cjs';

export const editLimit = 128 * 1024;
const lineLimit = 2000;
export const maxFiles = 12;
export type ChangeOperation = 'create' | 'replace' | 'replace_fragment' | 'remove';

export interface FileEdit {
  path: string;
  before: string | null;
  after: string | null;
  originalHash: string | null;
}

export interface DiffLine {
  kind: 'same' | 'added' | 'removed';
  text: string;
}

export interface FilePreview {
  path: string;
  operation: 'create' | 'replace' | 'remove';
  originalHash: string | null;
  diff: DiffLine[];
}

export function contentHash(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function lines(text: string | null): string[] {
  return text === null ? [] : text.split('\n');
}

export function diffFile(edit: FileEdit): FilePreview {
  const a = lines(edit.before);
  const b = lines(edit.after);
  let prefix = 0;
  let suffix = 0;
  if (a.length > lineLimit || b.length > lineLimit) {
    while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
    while (suffix < a.length - prefix && suffix < b.length - prefix &&
        a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  }
  const lead = prefix > 0 ? Math.min(prefix, 3) : 0;
  const trail = suffix > 0 ? Math.min(suffix, 3) : 0;
  const aWin = prefix || suffix ? a.slice(prefix - lead, a.length - suffix + trail) : a;
  const bWin = prefix || suffix ? b.slice(prefix - lead, b.length - suffix + trail) : b;
  if (aWin.length > lineLimit || bWin.length > lineLimit) {
    throw new ChatError('This file change exceeds the 2000-line review limit.');
  }
  const width = bWin.length + 1;
  const common = new Uint16Array((aWin.length + 1) * width);
  for (let i = aWin.length - 1; i >= 0; i--) {
    for (let j = bWin.length - 1; j >= 0; j--) {
      common[i * width + j] = aWin[i] === bWin[j]
        ? 1 + common[(i + 1) * width + j + 1]!
        : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
    }
  }
  const diff: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < aWin.length || j < bWin.length) {
    if (i < aWin.length && j < bWin.length && aWin[i] === bWin[j]) { diff.push({ kind: 'same', text: aWin[i++]! }); j++; }
    else if (i < aWin.length && (j >= bWin.length || common[(i + 1) * width + j]! >= common[i * width + j + 1]!)) {
      diff.push({ kind: 'removed', text: aWin[i++]! });
    } else diff.push({ kind: 'added', text: bWin[j++]! });
  }
  return { path: edit.path, originalHash: edit.originalHash,
    operation: edit.before === null ? 'create' : edit.after === null ? 'remove' : 'replace', diff };
}

type EditAccess = {
  read(path: string, maximum: number, signal: AbortSignal): Promise<Buffer>;
  assertMissing(path: string, signal: AbortSignal): Promise<void>;
};

function cleanText(text: string): string {
  const bytes = Buffer.from(text, 'utf8');
  if (bytes.length > editLimit || bytes.toString('utf8') !== text) throw new ChatError('Invalid text or file exceeds 128 KiB.');
  return workspaceText(bytes, true);
}

export function changeArgumentHint(path: string, args: Record<string, unknown>): string {
  const index = /^changes\[(\d+)\]/.exec(path)?.[1];
  if (index === undefined && path !== 'changes') return '';
  const edit = index !== undefined && Array.isArray(args.changes) ? args.changes[Number(index)] : undefined;
  const operation = isRecord(edit) ? edit.operation : undefined;
  const pathExample = 'src/index.js';
  const example = operation === 'replace_fragment'
    ? { path: pathExample, operation, oldText: 'exact existing fragment', newText: 'new fragment' }
    : operation === 'remove'
      ? { path: pathExample, operation: 'remove' }
      : { path: pathExample, operation: operation === 'replace' ? 'replace' : 'create', content: 'new file text' };
  return ' Expected edit: ' + JSON.stringify(example) + '.';
}

export function validateChangeFields(args: Record<string, unknown>): string | undefined {
  if (!Array.isArray(args.changes)) return undefined; // Checked by the schema.
  for (const [index, edit] of args.changes.entries()) {
    if (!isRecord(edit) || !['create', 'replace', 'replace_fragment', 'remove'].includes(edit.operation as string)) continue;
    const key = 'changes[' + index + ']';
    const fields = edit.operation === 'remove' ? [] : edit.operation === 'replace_fragment' ? ['oldText', 'newText'] : ['content'];
    const hint = changeArgumentHint(key, args);
    for (const field of fields) {
      if (typeof edit[field] !== 'string' || (field === 'oldText' && edit[field] === '')) {
        return key + '.' + field + ' must be ' + (field === 'oldText' ? 'a non-empty ' : 'a ') + 'string for ' + edit.operation + '.' + hint;
      }
    }
    if (Object.keys(edit).some((field) => !['path', 'operation', ...fields].includes(field))) {
      return key + ' allows only path, operation' + (fields.length ? ', ' + fields.join(', ') : '') + ' for ' + edit.operation + '.' + hint;
    }
  }
  return undefined;
}

export async function prepareChanges(raw: string, root: EditAccess, signal: AbortSignal):
Promise<{ description: string; edits: FileEdit[]; files: FilePreview[]; operations: ChangeOperation[] }> {
  const invalid = (message: string): never => { throw new ChatError(message, 'invalid_arguments'); };
  let value: unknown;
  try { value = JSON.parse(raw); } catch { throw new ChatError('Expected a JSON object with description and changes.', 'invalid_arguments'); }
  if (!isRecord(value)) throw new ChatError('Expected a JSON object with description and changes.', 'invalid_arguments');
  if (Object.keys(value).some((key) => key !== 'description' && key !== 'changes')) invalid('Allowed parameters: description, changes.');
  if (typeof value.description !== 'string' || !value.description.trim() || value.description.length > 240) {
    throw new ChatError('description must be a non-empty string of at most 240 characters.', 'invalid_arguments');
  }
  if (!Array.isArray(value.changes) || value.changes.length === 0 || value.changes.length > maxFiles) {
    throw new ChatError('changes must be an array of 1–12 edit objects. Example: {"description":"Add a file","changes":[{"path":"index.html","operation":"create","content":"<h1>Hello</h1>"}]}.', 'invalid_arguments');
  }
  const fieldsIssue = validateChangeFields(value);
  if (fieldsIssue) invalid(fieldsIssue);
  const description = cleanText(value.description.trim());
  const edits: FileEdit[] = [];
  const operations: ChangeOperation[] = [];
  const paths = new Set<string>();
  for (const [index, change] of (value.changes as unknown[]).entries()) {
    signal.throwIfAborted();
    const key = 'changes[' + index + ']';
    if (!isRecord(change)) throw new ChatError(key + ' must be an edit object.', 'invalid_arguments');
    if (typeof change.path !== 'string') throw new ChatError(key + '.path must be a relative Workspace path string.', 'invalid_arguments');
    let path: string;
    try { path = workspaceParts(change.path).join('/'); }
    catch { throw new ChatError(key + '.path must be relative to the Workspace without traversal or protected components.', 'invalid_arguments'); }
    if (!supportsText(path)) invalid(key + '.path must name an allowed text file.');
    if (paths.has(path.toLowerCase())) invalid(key + '.path duplicates another edit in this batch.');
    paths.add(path.toLowerCase());
    const { operation, content, oldText, newText } = change;
    if (operation !== 'create' && operation !== 'replace' && operation !== 'replace_fragment' && operation !== 'remove') {
      throw new ChatError(key + '.operation must be "create", "replace", "replace_fragment", or "remove".', 'invalid_arguments');
    }
    let before: string | null = null;
    let after: string | null;
    if (operation === 'create') {
      await root.assertMissing(path, signal);
      after = cleanText(content as string);
    } else {
      before = workspaceText(await root.read(path, editLimit, signal), true);
      if (operation === 'remove') {
        after = null;
      } else if (operation === 'replace') {
        after = content as string;
        if (before.startsWith('\ufeff') && !after.startsWith('\ufeff')) after = '\ufeff' + after;
        after = cleanText(after);
      } else {
        let fragment = oldText as string;
        let replacementText = newText as string;
        let found = before.indexOf(fragment);
        if (found < 0 && before.includes('\r\n') && !fragment.includes('\r\n')) {
          const crlfFragment = fragment.replace(/\n/g, '\r\n');
          const crlfFound = before.indexOf(crlfFragment);
          if (crlfFound >= 0 && before.indexOf(crlfFragment, crlfFound + 1) < 0) {
            fragment = crlfFragment;
            replacementText = replacementText.replace(/\r?\n/g, '\r\n');
            found = crlfFound;
          }
        }
        if (found < 0 || before.indexOf(fragment, found + 1) >= 0) {
          throw new ChatError(key + '.oldText must occur exactly once in the current file. Read the relevant lines and use an exact unique fragment.', 'stale_edit');
        }
        after = cleanText(before.slice(0, found) + replacementText + before.slice(found + fragment.length));
      }
    }
    if (before === after) throw new ChatError(key + ' leaves the file unchanged. Read the current file and choose a different edit.', 'no_change');
    operations.push(operation);
    edits.push({ path, before, after, originalHash: before === null ? null : contentHash(before) });
  }
  return { description, edits, files: edits.map(diffFile), operations };
}
