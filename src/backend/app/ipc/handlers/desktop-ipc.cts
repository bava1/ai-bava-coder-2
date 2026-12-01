import { ipcMain, nativeTheme } from 'electron';
import { ChatError, isRecord } from '../../../../shared/utils/errors.cjs';
import { parseAgentSettings } from '../../../agent/execution/execution-settings.cjs';
import { ApprovalPolicyManager, parseApprovalSettings } from '../../../agent/security/approval-policy.cjs';
import { WorkspaceRoot } from '../../../agent/security/workspace-security.cjs';
import { providerOfModel } from '../../../providers/index.cjs';
import { isThemeSource, parseSettings } from '../../../storage/state-store.cjs';
import { copyChatText, desktopMenu } from '../../menus/desktop-menus.cjs';
import { parseChatSettings, parseRequestId } from '../ipc-validation.cjs';
import { parsePanelWidths } from '../../windows/window-state.cjs';
import type { AppIpcContext } from '../ipc-context.cjs';

export function registerDesktopIpc(ctx: AppIpcContext): void {
  ipcMain.handle('desktop:get-state', (event, ...args: unknown[]) => {
    ctx.validate(event, args, 0);
    return ctx.snapshot();
  });

  ipcMain.handle('desktop:set-theme', async (event, ...args: unknown[]) => {
    ctx.validate(event, args, 1);
    if (ctx.isSavingSettings() || !isThemeSource(args[0])) {
      throw new ChatError('Theme is unavailable or a settings operation is pending.');
    }
    ctx.setSavingSettings(true);
    try {
      await ctx.store.setTheme(args[0]);
      nativeTheme.themeSource = ctx.store.theme();
      return await ctx.snapshot();
    } finally {
      ctx.setSavingSettings(false);
    }
  });

  ipcMain.handle('desktop:context-menu', (event, ...args: unknown[]) => {
    ctx.validate(event, args, 1);
    return desktopMenu(ctx.window, args[0], () => ctx.currentWorkspace());
  });

  ipcMain.handle('desktop:copy-chat', (event, ...args: unknown[]) => {
    ctx.validate(event, args, 1);
    return copyChatText(ctx.window, args[0]);
  });

  ipcMain.handle('desktop:draft-flushed', (event, ...args: unknown[]) => {
    ctx.validate(event, args, 1);
    ctx.resolveDraftFlush(args[0] === true);
  });

  ipcMain.handle('desktop:app-confirmation-result', (event, ...args: unknown[]) => {
    ctx.validate(event, args, 2);
    ctx.resolveConfirmation(parseRequestId(args[0]), args[1] === true);
  });

  ipcMain.handle('desktop:zoom', (event, ...args: unknown[]) => {
    ctx.validate(event, args, 1);
    const direction = args[0];
    if (direction !== -1 && direction !== 0 && direction !== 1) throw new ChatError('Invalid zoom action.');
    const zoom = ctx.view.zoom(ctx.window, direction);
    ctx.approvals.inline.layout();
    return zoom;
  });

  ipcMain.handle('desktop:panel-widths', (event, ...args: unknown[]) => {
    ctx.validate(event, args, 1);
    const widths = parsePanelWidths(args[0]);
    if (!widths) throw new ChatError('Invalid panel widths.');
    ctx.view.resizePanels(widths);
    ctx.approvals.inline.layout();
  });

  ipcMain.handle('desktop:coding-history', (event, ...args: unknown[]) => {
    ctx.validate(event, args, 0);
    const workspace = ctx.currentWorkspace();
    return workspace ? ctx.coding.history(workspace) : [];
  });

  ipcMain.handle('desktop:undo-coding', async (event, ...args: unknown[]) => {
    ctx.validate(event, args, 0);
    const workspace = ctx.currentWorkspace();
    const target = ctx.library.selectedChat();
    if (!workspace || !target || ctx.isChoosingWorkspace() || ctx.isSavingSettings() || ctx.isClosing() || ctx.runs.identity() || ctx.coding.undoing()) {
      throw new ChatError('Open a Workspace and wait for the active request to finish.');
    }
    ctx.approvals.setUndoChat(target);
    try {
      const undone = await ctx.coding.undo(workspace, () => ctx.currentWorkspace());
      if (undone) ctx.approvals.recordOperationResult({ status: 'restored' });
      return undone;
    } catch (error) {
      ctx.approvals.recordOperationResult({ status: 'failed' });
      throw error;
    } finally {
      ctx.approvals.setUndoChat(undefined);
    }
  });

  ipcMain.handle('desktop:save-settings', async (event, ...args: unknown[]) => {
    ctx.validate(event, args, 1);
    if (ctx.isSavingSettings() || ctx.isChoosingWorkspace()) throw new ChatError('Another settings operation is pending.');
    const input = args[0];
    const settings = parseSettings(input);
    const chatSettings = isRecord(input) && input.chat !== undefined ? parseChatSettings(input.chat) : undefined;
    if (chatSettings && (!ctx.providerRegistry.get(providerOfModel(chatSettings.model)) || ctx.removingProviders.has(providerOfModel(chatSettings.model)))) {
      throw new ChatError('The selected provider is unavailable. Choose another model in Settings.');
    }
    const agentSettings = isRecord(input) && input.agent !== undefined ? parseAgentSettings(input.agent) : undefined;
    const requestedApproval = isRecord(input) && input.approval !== undefined ? parseApprovalSettings(input.approval) : undefined;
    const operating = ctx.runs.identity() || ctx.coding.undoing();
    if (requestedApproval && operating && ctx.policy.changed(requestedApproval)) throw new ChatError('Wait for the active operation to finish.');
    const approvalSettings = operating ? undefined : requestedApproval;
    ctx.setSavingSettings(true);
    try {
      let pending: Awaited<ReturnType<ApprovalPolicyManager['prepare']>> | undefined;
      if (approvalSettings) {
        const activation = new AbortController();
        ctx.setPolicyActivation(activation);
        const signal = AbortSignal.any([activation.signal, AbortSignal.timeout(120_000)]);
        const workspace = ctx.currentWorkspace();
        let identity: string | undefined;
        if (workspace && (approvalSettings.mode === 'full' ||
            (approvalSettings.mode === 'auto' && Object.values(approvalSettings.automatic).some(Boolean)))) {
          const root = await WorkspaceRoot.open(workspace, signal);
          try { identity = root.identity(); } finally { root.close(); }
        }
        pending = await ctx.policy.prepare(approvalSettings, workspace, identity, ctx.approvals.manager, signal);
      }
      await ctx.store.setSettings(settings, chatSettings, agentSettings, approvalSettings);
      nativeTheme.themeSource = ctx.store.theme();
      pending?.apply(ctx.currentWorkspace());
      return await ctx.snapshot();
    } finally {
      ctx.setPolicyActivation(undefined);
      ctx.setSavingSettings(false);
    }
  });
}
