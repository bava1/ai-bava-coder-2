import { dialog, type BrowserWindow } from 'electron';
import type { AppIpcContext } from '../ipc/ipc-context.cjs';
import { appTitle } from './app-paths.cjs';
import type { AppRuntimeState } from './runtime-state.cjs';

/** Graceful close (draft flush, run stop, server shutdown) and crash cleanup for the main window. */
export function bindWindowLifecycle(window: BrowserWindow, ctx: AppIpcContext, state: AppRuntimeState): void {
  const { coding, runs, approvals, policy } = ctx;

  window.on('close', (event) => {
    if (state.drained) return;
    event.preventDefault();
    if (state.closing) return;
    state.closing = true;
    const flush = new Promise<boolean>((done) => { state.draftFlushed = done; });
    ctx.sendDesktop('desktop:flush-draft', null);
    coding.stopUndo();
    state.policyActivation?.abort();
    const timeout = AbortSignal.timeout(7000);
    // The renderer can acknowledge its pending debounced draft before the window disappears.
    void Promise.race([
      Promise.all([runs.stopAndWait(), flush, coding.stopServers()]).then(async ([, saved]) => {
        await approvals.waitWrites();
        return saved;
      }),
      new Promise<boolean>((done) => timeout.addEventListener('abort', () => done(false), { once: true })),
    ])
      .then(async (saved) => {
        state.draftFlushed = undefined;
        if (!saved && !window.isDestroyed()) {
          const answer = await dialog.showMessageBox(window, {
            type: 'warning',
            title: `Close ${appTitle}`,
            message: 'The draft or active request could not finish saving.',
            detail: 'Keep the application open to recover the visible text.',
            buttons: ['Keep open', 'Close anyway'],
            defaultId: 0,
            cancelId: 0,
          });
          if (answer.response !== 1) { state.closing = false; return; }
        }
        state.drained = true;
        if (!window.isDestroyed()) window.close();
      })
      .catch(() => { state.closing = false; });
  });

  window.once('closed', () => {
    state.confirmation?.finish(false);
    state.confirmation = undefined;
    runs.stop();
    coding.stopUndo();
    void coding.stopServers();
    state.policyActivation?.abort();
    policy.revoke();
  });

  window.webContents.on('render-process-gone', () => {
    state.confirmation?.finish(false);
    state.confirmation = undefined;
    runs.stop();
    coding.stopUndo();
    state.policyActivation?.abort();
    approvals.manager.cancel();
  });
}
