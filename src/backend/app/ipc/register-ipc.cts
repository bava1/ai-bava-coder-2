import type { AppIpcContext } from './ipc-context.cjs';
import { registerChatIpc } from './handlers/chat-ipc.cjs';
import { registerDesktopIpc } from './handlers/desktop-ipc.cjs';
import { registerProviderIpc } from './handlers/provider-ipc.cjs';
import { registerWorkspaceIpc } from './handlers/workspace-ipc.cjs';

/** Registers every main-window IPC handler. Order is preserved from the original bootstrap. */
export function registerAllIpc(ctx: AppIpcContext): void {
  registerDesktopIpc(ctx);
  registerWorkspaceIpc(ctx);
  registerProviderIpc(ctx);
  registerChatIpc(ctx);
}
