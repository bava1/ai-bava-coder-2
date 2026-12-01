import { dialog, ipcMain } from 'electron';
import { isAbsolute, resolve } from 'node:path';
import type { SelectWorkspaceResult } from '../../../../shared/contracts/desktop-api.cjs';
import { ChatError } from '../../../../shared/utils/errors.cjs';
import { checkDirectory } from '../../../workspace/workspace.cjs';
import { browseWorkspace } from '../../../workspace/workspace-explorer.cjs';
import { chatRootIdentity } from './chat-desktop.cjs';
import type { AppIpcContext } from '../ipc-context.cjs';

export function registerWorkspaceIpc(ctx: AppIpcContext): void {
  async function selectWorkspace(selected?: string | null, forget = false): Promise<SelectWorkspaceResult> {
    if (ctx.runs.identity()) throw new ChatError('Wait for the active task to finish or stop it before switching Workspace.');
    if (ctx.isChoosingWorkspace() || ctx.isSavingSettings() || ctx.isClosing() || ctx.coding.undoing()) {
      return { outcome: 'cancelled' };
    }
    ctx.setChoosingWorkspace(true);
    try {
      if (selected === undefined) {
        const { workspace } = await ctx.store.snapshot();
        const result = await dialog.showOpenDialog(ctx.window, {
          title: 'Open Workspace Folder',
          properties: ['openDirectory'],
          defaultPath: workspace.status === 'ready' ? workspace.path : undefined,
        });
        if (result.canceled || result.filePaths[0] === undefined) return { outcome: 'cancelled' };
        selected = result.filePaths[0];
      }

      let path = selected;
      if (selected !== null && !forget) {
        try {
          path = resolve(await checkDirectory(selected));
          await chatRootIdentity(path);
        } catch {
          throw new ChatError('This Workspace folder is unavailable. Choose another folder or General Chats.');
        }
      }
      const previous = ctx.currentWorkspace();
      await ctx.ensureLibrary().catch(() => undefined);
      if (forget && path !== null) await ctx.store.forgetWorkspace(path);
      else await ctx.store.setWorkspace(path);
      if (previous !== ctx.currentWorkspace() || !forget) {
        ctx.chat.workspaceChanged();
        ctx.abortPolicyActivation();
        ctx.policy.revoke();
        ctx.resetLibrary();
        await ctx.ensureLibrary().catch(() => undefined);
      }
      return { outcome: 'selected', state: await ctx.snapshot() };
    } finally {
      ctx.setChoosingWorkspace(false);
    }
  }

  ipcMain.handle('desktop:list-project-files', (event, ...args: unknown[]) => {
    ctx.validate(event, args, 1);
    return browseWorkspace(() => ctx.store.workspacePath(), 'directory', args[0]);
  });

  ipcMain.handle('desktop:preview-project-file', (event, ...args: unknown[]) => {
    ctx.validate(event, args, 2);
    return browseWorkspace(() => ctx.store.workspacePath(), 'file', args[0], args[1]);
  });

  ipcMain.handle('desktop:select-workspace', (event, ...args: unknown[]) => {
    ctx.validate(event, args, 0);
    return selectWorkspace();
  });

  ipcMain.handle('desktop:switch-workspace', (event, ...args: unknown[]) => {
    ctx.validate(event, args, 1);
    return selectWorkspace(args[0] === null ? null : ctx.store.recentWorkspace(args[0]));
  });

  ipcMain.handle('desktop:forget-workspace', (event, ...args: unknown[]) => {
    ctx.validate(event, args, 1);
    return selectWorkspace(ctx.store.recentWorkspace(args[0]), true);
  });

  ipcMain.handle('desktop:drop-workspace', (event, ...args: unknown[]) => {
    ctx.validate(event, args, 1);
    const path = args[0];
    if (typeof path !== 'string' || !isAbsolute(path) || path.length > 1024 || path.includes('\0') || !ctx.window.isFocused()) {
      throw new ChatError('Drop a local Workspace folder.');
    }
    return selectWorkspace(path);
  });
}
