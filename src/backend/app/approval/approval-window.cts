import { BrowserWindow, ipcMain, nativeTheme } from 'electron';
import type { ApprovalDecision, Review } from '../../agent/security/approval-manager.cjs';
import { approvalPreferences } from './approval-content.cjs';
import { validateDesktopIpc } from '../ipc/ipc-validation.cjs';
import { ChatError } from '../../providers/contract/llm-provider.cjs';

const page = 'app://approval/approval.html';

export class ApprovalWindow {
  private current?: { window: BrowserWindow; review: Review; ready: boolean; presented: boolean };
  private readonly preferences = approvalPreferences('approval');

  constructor(private readonly parent: BrowserWindow, private readonly decide: (review: Review, decision: ApprovalDecision) => Promise<void>) {
    parent.on('minimize', () => {
      const active = this.current;
      if (!active?.presented || active.window.isDestroyed()) return;
      // Pair the modal show/hide calls so Electron can release and reapply the owner's input lock.
      active.presented = false;
      active.window.hide();
    });
    parent.on('restore', () => setImmediate(() => this.focusPending()));
    ipcMain.handle('approval:get', (event, ...args: unknown[]) => {
      const active = this.current;
      if (!active) throw new ChatError('No approval window is active.');
      validateDesktopIpc(event, active.window.webContents, page, args, 0);
      return active.review;
    });
    ipcMain.handle('approval:decide', async (event, ...args: unknown[]) => {
      const active = this.current;
      if (!active) throw new ChatError('No approval window is active.');
      validateDesktopIpc(event, active.window.webContents, page, args, 3);
      const [id, fingerprint, decision] = args;
      if (id !== active.review.id || fingerprint !== active.review.fingerprint ||
          (decision !== 'once' && decision !== 'session' && decision !== 'reject')) throw new ChatError('This approval has expired.');
      if (decision !== 'reject' && !active.window.isFocused()) throw new ChatError('Focus the approval window to continue.');
      await this.decide(active.review, decision);
    });
  }

  focusPending(): boolean {
    const active = this.current;
    if (!active || active.window.isDestroyed() || this.parent.isDestroyed()) return false;
    if (active.ready && !this.parent.isMinimized()) {
      if (!active.presented) {
        active.presented = true;
        active.window.show();
      }
      active.window.focus();
    }
    return true;
  }

  publish(review: Review | null): void {
    if (!review) {
      const previous = this.current;
      this.current = undefined;
      if (previous && !previous.window.isDestroyed()) previous.window.destroy();
      return;
    }
    if (review.kind !== 'policy' || this.current || this.parent.isDestroyed()) throw new ChatError('The policy approval window is unavailable.');
    const bounds = this.parent.getContentBounds();
    const window = new BrowserWindow({
      parent: this.parent, modal: true, show: false, title: 'AI-Bava-Coder-2 · Approval',
      width: Math.min(850, bounds.width), height: Math.min(690, bounds.height),
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#191d25' : '#ffffff', autoHideMenuBar: true,
      webPreferences: this.preferences,
    });
    const active = { window, review, ready: false, presented: false };
    this.current = active;
    const reject = () => {
      if (this.current === active) void this.decide(review, 'reject').catch(() => undefined);
    };
    window.webContents.on('will-navigate', (event) => event.preventDefault());
    window.webContents.on('will-redirect', (event) => event.preventDefault());
    window.webContents.on('before-input-event', (event, input) => {
      if (input.type === 'keyDown' && input.key === 'Escape') {
        event.preventDefault();
        window.close();
      }
    });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.once('render-process-gone', reject);
    window.once('closed', reject);
    void window.loadURL(page).then(() => {
      active.ready = true;
      if (this.current === active) this.focusPending();
    }, reject);
  }
}
