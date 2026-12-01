import { ipcMain } from 'electron';
import { basename } from 'node:path';
import { ChatError } from '../../../../shared/utils/errors.cjs';
import { executionLimits } from '../../../agent/execution/execution-settings.cjs';
import { createDemoReply } from '../../../chat/demo-chat.cjs';
import { chatRootIdentity, openChatLink, parseProjectRequest } from './chat-desktop.cjs';
import { parseRequestId } from '../ipc-validation.cjs';
import type { AppIpcContext } from '../ipc-context.cjs';

export function registerChatIpc(ctx: AppIpcContext): void {
  ipcMain.handle('desktop:chat-library', async (event, ...args: unknown[]) => {
    ctx.validate(event, args, 1);
    const result = await ctx.desktopChats.action(args[0]);
    ctx.approvals.inline.layout();
    return result;
  });

  ipcMain.handle('desktop:drop-attachments', (event, ...args: unknown[]) => {
    ctx.validate(event, args, 1);
    return ctx.desktopChats.attachments(args[0], false);
  });

  ipcMain.handle('desktop:paste-image', (event, ...args: unknown[]) => {
    ctx.validate(event, args, 1);
    return ctx.desktopChats.attachments(args[0], true);
  });

  ipcMain.handle('desktop:chat-link', (event, ...args: unknown[]) => {
    ctx.validate(event, args, 1);
    return openChatLink(ctx.window, args[0], (prompt) => ctx.confirmInApp(prompt));
  });

  ipcMain.handle('desktop:start-chat', async (event, ...args: unknown[]) => {
    ctx.validate(event, args, 1);
    const request = parseProjectRequest(args[0]);
    await ctx.ensureLibrary();
    if (ctx.isChoosingWorkspace() || ctx.isSavingSettings() || ctx.coding.undoing() || ctx.isClosing()) {
      return { error: 'Finish settings, Workspace selection or recovery before sending.' };
    }
    const path = ctx.currentWorkspace();
    const identity = { chatId: request.chatId, workspaceId: request.workspaceId, requestId: request.id };
    const preferredApproval = ctx.store.approvalSettings();
    if (
      path &&
      ctx.store.chatSettings().mode === 'coding' &&
      (preferredApproval.mode === 'full' ||
        (preferredApproval.mode === 'auto' && Object.values(preferredApproval.automatic).some(Boolean)))
    ) {
      const checkSignal = AbortSignal.timeout(120_000);
      const rootIdentity = await chatRootIdentity(path).catch(() => undefined);
      if (rootIdentity && ctx.policy.status(path, rootIdentity).effective !== preferredApproval.mode) {
        try {
          const pending = await ctx.policy.prepare(preferredApproval, path, rootIdentity, ctx.approvals.manager, checkSignal);
          if (ctx.currentWorkspace() === path) pending.apply(path);
        } catch {
          // If the user declines policy activation, continue cleanly under the current effective policy.
        }
      }
    }
    const resolveModelSpec = (id: string) => ctx.catalog.resolve(id, (providerId) => ctx.providerRegistry.get(providerId)?.name);
    return ctx.runs.start(request, {
      model: ctx.store.chatSettings().model,
      resolveModelSpec,
      path,
      current: () => ctx.currentWorkspace(),
      limits: executionLimits(ctx.store.agentSettings()),
      async verify() {
        const rootIdentity = path ? await chatRootIdentity(path).catch(() => null) : null;
        if (path !== ctx.currentWorkspace()) throw new ChatError('The active Workspace changed. Try again.');
        if (rootIdentity) ctx.library.checkRoot(request.workspaceId, rootIdentity);
      },
      demo: () => createDemoReply(path ? { status: 'ready', path, name: basename(path) } : { status: 'empty' }),
      onPhase: (value) => ctx.phase(value),
      onDelta: (text) => ctx.sendDesktop('desktop:chat-delta', { ...identity, id: request.id, text }),
      onAccepted: (turn, title) => ctx.sendDesktop('desktop:chat-accepted', { ...identity, turn, title }),
      onAgent(event) {
        if (event.type === 'llm_request_started') ctx.phase('thinking');
        else if (event.type === 'tool_started') ctx.phase('workspace');
        const { operation, ...activity } = event;
        if (operation) {
          const { callId, ...result } = operation;
          ctx.approvals.recordOperationResult(result, callId, request.id);
        }
        ctx.sendDesktop('desktop:agent-event', { ...activity, ...identity });
      },
    }).finally(() => ctx.approvals.clearAcceptedFor(request.id));
  });

  ipcMain.handle('desktop:stop-chat', (event, ...args: unknown[]) => {
    ctx.validate(event, args, 1);
    ctx.runs.stop(parseRequestId(args[0]));
    const workspace = ctx.currentWorkspace();
    if (workspace) void ctx.coding.stopServers(workspace);
  });

  ipcMain.handle('desktop:stop-servers', (event, ...args: unknown[]) => {
    ctx.validate(event, args, 0);
    return ctx.coding.stopServers();
  });
}
