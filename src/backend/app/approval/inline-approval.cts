import { ipcMain, nativeTheme, WebContentsView } from 'electron';
import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';
import type { ApprovalDecision, Review } from '../../agent/security/approval-manager.cjs';
import { approvalPreferences } from './approval-content.cjs';
import { validateDesktopIpc } from '../desktop-validation.cjs';
import { ChatError } from '../../providers/llm-provider.cjs';
import { fitPanels } from '../../../renderer/panel-layout.mjs';
import type { PanelWidths } from '../window-state.cjs';
import type { ApprovalGeometry } from '../../../shared/contracts/desktop-api.cjs';

const page = 'app://inline-approval/approval.html';

export class InlineApproval {
  private active?: { view: WebContentsView; review: Review };
  private readonly preferences = approvalPreferences('inline-approval');
  private shown = false;
  private suspended = false;
  private geometry?: ApprovalGeometry;
  private layoutKey = '';

  constructor(private readonly owner: BrowserWindow, private readonly panels: () => PanelWidths,
    private readonly eligible: () => boolean, private readonly scroll: (delta: number) => void,
    private readonly decide: (review: Review, decision: ApprovalDecision) => Promise<void>, private readonly fail: () => void) {
    const validate = (event: IpcMainInvokeEvent, args: unknown[], count: number) => {
      const active = this.active;
      if (!active) throw new ChatError('This approval is no longer pending.');
      const contents = active.view.webContents;
      validateDesktopIpc(event, contents, page, args, count);
      if (!contents.getOSProcessId() || contents.getOSProcessId() === owner.webContents.getOSProcessId()) {
        throw new ChatError('The approval renderer is unavailable.');
      }
      return active;
    };
    ipcMain.handle('inline-approval:get', (event, ...args: unknown[]) => validate(event, args, 0).review);
    ipcMain.handle('inline-approval:decide', async (event, ...args: unknown[]) => {
      const { view, review } = validate(event, args, 3);
      const [id, fingerprint, decision] = args;
      if (id !== review.id || fingerprint !== review.fingerprint ||
          (decision !== 'once' && decision !== 'session' && decision !== 'reject')) throw new ChatError('This approval has expired.');
      if (!this.shown || !this.eligible() || owner.isMinimized() || !owner.isFocused() || !view.webContents.isFocused()) {
        throw new ChatError('Return to the active approval card to make a decision.');
      }
      await this.decide(review, decision);
    });
    ipcMain.handle('inline-approval:leave', (event, ...args: unknown[]) => {
      validate(event, args, 0);
      owner.webContents.focus();
    });
    ipcMain.on('inline-approval:scroll', (event, ...args: unknown[]) => {
      try { validate(event, args, 1); } catch { return; }
      const [delta] = args;
      if (this.shown && typeof delta === 'number' && Number.isFinite(delta) && Math.abs(delta) <= 1200) this.scroll(delta);
    });
    owner.on('resize', () => this.layout());
    owner.on('minimize', () => this.layout());
    owner.on('restore', () => setImmediate(() => this.layout()));
    owner.once('closed', () => this.publish(null));
  }

  publish(review: Review | null): void {
    if (!review) {
      const old = this.active;
      this.active = undefined;
      this.geometry = undefined;
      this.layoutKey = '';
      if (old) {
        if (!this.owner.isDestroyed()) this.owner.contentView.removeChildView(old.view);
        if (!old.view.webContents.isDestroyed()) old.view.webContents.close();
      }
      this.layout();
      return;
    }
    if (review.kind === 'policy' || this.active || this.owner.isDestroyed()) throw new ChatError('The inline approval card is unavailable.');
    const view = new WebContentsView({ webPreferences: this.preferences });
    const contents = view.webContents;
    const active = { view, review };
    this.active = active;
    view.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#191d25' : '#ffffff');
    view.setVisible(false);
    this.owner.contentView.addChildView(view);
    contents.on('will-navigate', (event) => event.preventDefault());
    contents.on('will-redirect', (event) => event.preventDefault());
    contents.on('will-attach-webview', (event) => event.preventDefault());
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    const failed = () => { if (this.active === active) this.fail(); };
    contents.once('render-process-gone', failed);
    contents.once('destroyed', failed);
    void contents.loadURL(page).then(() => { this.layoutKey = ''; this.layout(); }, failed);
    this.layout();
  }

  suspend(value: boolean): void {
    this.suspended = value;
    this.layout();
  }

  focus(): void {
    if (this.shown && this.eligible() && this.owner.isFocused()) this.active?.view.webContents.focus();
  }

  position(geometry: ApprovalGeometry | null): void {
    if (geometry && geometry.id !== this.active?.review.id) return;
    this.geometry = geometry ?? undefined;
    this.layout();
  }

  layout(): void {
    const active = this.active;
    const owner = this.owner;
    const geometry = this.geometry;
    this.shown = false;
    const hide = () => { active?.view.setVisible(false); this.layoutKey = ''; };
    if (!active || !geometry || owner.isDestroyed() || owner.isMinimized() || this.suspended || !this.eligible()) return hide();
    const { width, height } = owner.getContentBounds();
    const zoom = owner.webContents.getZoomFactor();
    const logicalWidth = width / zoom;
    const narrow = logicalWidth <= 550;
    const { workspace, activity } = fitPanels(logicalWidth, this.panels());
    const fromLeft = narrow ? 0 : workspace + 6;
    const fromRight = logicalWidth > 900 ? activity + 6 : 0;
    const workbenchHeight = Math.max(0, height - 90 * zoom);
    const transcriptTop = 106 * zoom + (narrow ? Math.max(55 * zoom, workbenchHeight * .16) : 0);
    const x = Math.ceil(geometry.x * zoom);
    const edge = Math.floor((geometry.x + geometry.width) * zoom);
    if (x < Math.floor(fromLeft * zoom) || edge > Math.ceil(width - fromRight * zoom) || edge <= x) return hide();
    const y = Math.ceil(Math.max(geometry.y * zoom, geometry.top * zoom, transcriptTop));
    const bottom = Math.floor(Math.min((geometry.y + geometry.height) * zoom, geometry.bottom * zoom, height - 32 * zoom));
    if (bottom <= y) return hide();
    const bounds = { x, y, width: edge - x, height: bottom - y };
    const key = JSON.stringify([bounds, geometry.y, geometry.height, zoom]);
    if (key !== this.layoutKey) {
      this.layoutKey = key;
      active.view.setBounds(bounds);
      const contents = active.view.webContents;
      if (contents.getURL() === page) {
        contents.setZoomFactor(zoom);
        contents.send('inline-approval:viewport', geometry.height, y / zoom - geometry.y);
      }
    }
    active.view.setVisible(true);
    this.shown = true;
  }
}
