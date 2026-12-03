import { clipboard, Menu, shell } from 'electron';
import type { BrowserWindow, MenuItemConstructorOptions } from 'electron';
import { WorkspaceRoot, workspaceParts } from '../../agent/security/workspace-security.cjs';
import { supportsText, workspaceText } from '../../agent/execution/workspace-tools.cjs';
import { ChatError, isRecord } from '../../providers/contract/llm-provider.cjs';
import type { DesktopMenuAction } from '../../../shared/contracts/desktop-api.cjs';

function safeCopy(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value || value.length > 128 * 1024) return;
  try { workspaceText(Buffer.from(value), true); return value; }
  catch { return undefined; }
}

export async function copyChatText(window: BrowserWindow, value: unknown): Promise<void> {
  const text = safeCopy(value);
  if (!text || !window.isFocused()) throw new ChatError('This chat text could not be copied.');
  await clipboard.writeText(text);
}

export function registerEditMenu(window: BrowserWindow, page: string): void {
  window.webContents.on('context-menu', (_event, params) => {
    if (params.pageURL !== page || params.frame?.parent !== null || !params.isEditable || params.formControlType === 'input-password') return;
    const flags = params.editFlags;
    Menu.buildFromTemplate([
      { role: 'undo', enabled: flags.canUndo }, { role: 'redo', enabled: flags.canRedo }, { type: 'separator' },
      { role: 'cut', enabled: flags.canCut && Boolean(safeCopy(params.selectionText)) },
      { role: 'copy', enabled: flags.canCopy && Boolean(safeCopy(params.selectionText)) },
      { role: 'paste', enabled: flags.canPaste }, { role: 'delete', enabled: flags.canDelete },
      { type: 'separator' }, { role: 'selectAll', enabled: flags.canSelectAll },
    ]).popup({ window, x: params.x, y: params.y });
  });
}

async function useEntry(workspace: string, path: string, directory: boolean, current: () => string | null, use: (absolute: string) => void) {
  const signal = AbortSignal.timeout(5000);
  const root = await WorkspaceRoot.open(workspace, signal);
  try {
    await root.withEntryPath(path, directory, signal, (absolute) => {
      if (current() !== workspace) throw new ChatError('The Workspace changed.');
      use(absolute);
    });
  } finally { root.close(); }
}

export async function desktopMenu(window: BrowserWindow, request: unknown, current: () => string | null): Promise<DesktopMenuAction> {
  if (!isRecord(request) || !window.isFocused()) throw new ChatError('The menu is unavailable.');
  const { kind } = request;
  let workspace: string | null = null;
  let entry: { relative: string; directory: boolean; available: boolean } | undefined;
  if (kind === 'project' && typeof request.path === 'string' && typeof request.directory === 'boolean') {
    workspace = current();
    if (!workspace || request.workspace !== workspace) throw new ChatError('The Workspace changed.');
    const relative = workspaceParts(request.path).join('/');
    if (!relative) throw new ChatError('Select a project file or folder.');
    const available = await useEntry(workspace, relative, request.directory, current, () => undefined).then(() => true, () => false);
    if (current() !== workspace || window.isDestroyed() || !window.isFocused()) return 'none';
    entry = { relative, directory: request.directory, available };
  }
  return new Promise((resolveMenu, rejectMenu) => {
    let action: DesktopMenuAction = 'none';
    let write: Promise<void> | undefined;
    const select = (value: DesktopMenuAction) => () => { action = value; };
    let items: MenuItemConstructorOptions[];
    if (kind === 'chat') {
      const selected = safeCopy(request.selection);
      const plain = safeCopy(request.plain);
      const markdown = safeCopy(request.markdown);
      const code = safeCopy(request.code);
      const copy = (label: string, text: string | undefined): MenuItemConstructorOptions => ({
        label, enabled: text !== undefined, click: () => {
          if (text) {
            write = clipboard.writeText(text);
            void write.catch(() => undefined);
          }
        },
      });
      items = [copy('Copy', selected), copy(request.role === 'user' ? 'Copy Message' : 'Copy Response', plain)];
      if (request.role !== 'user') items.push(copy('Copy as Markdown', markdown));
      if (request.code !== undefined) items.push(copy('Copy Code Block', code));
      items.push({ type: 'separator' }, { label: 'Select All', click: select('select') });
    } else if (kind === 'conversation') {
      items = [
        { label: 'Copy Conversation', enabled: request.hasMessages === true, click: select('copy-conversation') },
        { label: 'Clear Chat', enabled: request.canClear === true, click: select('clear-chat') },
      ];
    } else if (entry && workspace) {
      const { relative, directory, available } = entry;
      const name = relative.split('/').at(-1) ?? relative;
      const selectedWorkspace = workspace;
      const checked = (fn: (absolute: string) => void) => () => {
        void useEntry(selectedWorkspace, relative, directory, current, fn).catch(() => undefined);
      };
      items = [
        { label: 'Open', enabled: available && (directory || supportsText(relative)), click: select('open') },
        { label: 'Show in Explorer', enabled: available, click: checked((absolute) => shell.showItemInFolder(absolute)) },
        { type: 'separator' },
        { label: directory ? 'Copy Name' : 'Copy File Name', enabled: available, click: checked(() => { void clipboard.writeText(name).catch(() => undefined); }) },
        { label: 'Copy Path', enabled: available, click: checked((absolute) => { void clipboard.writeText(absolute).catch(() => undefined); }) },
        { label: 'Copy Relative Path', enabled: available, click: checked(() => { void clipboard.writeText(relative).catch(() => undefined); }) },
        { type: 'separator' }, { label: 'Refresh', click: select('refresh') },
      ];
    } else throw new ChatError('Invalid menu request.');
    Menu.buildFromTemplate(items).popup({ window, callback: () => { void Promise.resolve(write).then(() => resolveMenu(action), rejectMenu); } });
  });
}
