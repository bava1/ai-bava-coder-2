import type { BrowserWindow, Rectangle } from 'electron';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { isRecord } from '../../../shared/utils/errors.cjs';
import type { PanelWidths } from '../../../shared/utils/panel-layout.mjs';

export type { PanelWidths };
export const zoomLevels = [0.75, 0.9, 1, 1.1, 1.25, 1.5, 1.75, 2];
type ViewState = { bounds?: Rectangle; maximized: boolean; zoom: number; panels: PanelWidths };
export const defaultPanels: PanelWidths = { workspace: 248, activity: 268 };

export function parsePanelWidths(value: unknown): PanelWidths | undefined {
  if (!isRecord(value)) return;
  const { workspace, activity } = value;
  if (typeof workspace === 'number' && Number.isInteger(workspace) && workspace >= 152 && workspace <= 560 &&
      typeof activity === 'number' && Number.isInteger(activity) && activity >= 182 && activity <= 560) {
    return { workspace, activity };
  }
}

export function restoreBounds(saved: Rectangle | undefined, areas: Rectangle[], primary: Rectangle): Rectangle {
  let area = primary;
  let largest = 0;
  if (saved) for (const candidate of areas) {
    const width = Math.max(0, Math.min(candidate.x + candidate.width, saved.x + saved.width) - Math.max(candidate.x, saved.x));
    const height = Math.max(0, Math.min(candidate.y + candidate.height, saved.y + saved.height) - Math.max(candidate.y, saved.y));
    if (width * height > largest) { area = candidate; largest = width * height; }
  }
  const width = Math.min(area.width, Math.max(720, saved?.width ?? 1320));
  const height = Math.min(area.height, Math.max(540, saved?.height ?? 850));
  const x = saved && largest ? saved.x : area.x + Math.floor((area.width - width) / 2);
  const y = saved && largest ? saved.y : area.y + Math.floor((area.height - height) / 2);
  return { width, height, x: Math.max(area.x, Math.min(x, area.x + area.width - width)),
    y: Math.max(area.y, Math.min(y, area.y + area.height - height)) };
}

export class WindowState {
  private state: ViewState = { maximized: false, zoom: 1, panels: { ...defaultPanels } };
  constructor(private readonly filename: string) {
    try {
      const data: unknown = JSON.parse(readFileSync(filename, 'utf8'));
      if (!isRecord(data)) return;
      const { bounds, maximized, zoom, panels } = data;
      if (isRecord(bounds)) {
        const { x, y, width, height } = bounds;
        if (typeof x === 'number' && typeof y === 'number' && typeof width === 'number' && typeof height === 'number' &&
            [x, y, width, height].every((number) => Number.isSafeInteger(number) && Math.abs(number) <= 100_000) &&
            width > 0 && height > 0) this.state.bounds = { x, y, width, height };
      }
      this.state.maximized = maximized === true;
      if (typeof zoom === 'number' && zoomLevels.includes(zoom)) this.state.zoom = zoom;
      this.state.panels = parsePanelWidths(panels) ?? this.state.panels;
    } catch { /* Missing or unreadable UI state uses defaults. */ }
  }

  get bounds() { return this.state.bounds; }
  get maximized() { return this.state.maximized; }
  get panels() { return { ...this.state.panels }; }

  bind(window: BrowserWindow, restored?: Rectangle): void {
    const initial = restored && window.getNormalBounds();
    const initialMaximized = window.isMaximized();
    window.webContents.setZoomFactor(this.state.zoom);
    window.on('close', () => {
      this.state.maximized = window.isMaximized();
      const bounds = window.getNormalBounds();
      // Avoid persisting Windows' startup frame rounding on every restart.
      const unchanged = initial && this.state.maximized === initialMaximized &&
        bounds.x === initial.x && bounds.y === initial.y && bounds.width === initial.width && bounds.height === initial.height;
      this.state.bounds = unchanged ? restored : bounds;
      const temporary = this.filename + '.' + randomUUID() + '.tmp';
      try {
        writeFileSync(temporary, JSON.stringify(this.state), { flag: 'wx' });
        try { renameSync(temporary, this.filename); }
        finally { try { unlinkSync(temporary); } catch { /* Already renamed. */ } }
      } catch { /* Closing remains available when the profile is read-only. */ }
    });
  }

  resizePanels(panels: PanelWidths): void { this.state.panels = panels; }

  zoom(window: BrowserWindow, direction: -1 | 0 | 1): number {
    const index = zoomLevels.indexOf(this.state.zoom);
    this.state.zoom = direction === 0 ? 1 : zoomLevels[Math.max(0, Math.min(zoomLevels.length - 1, index + direction))]!;
    window.webContents.setZoomFactor(this.state.zoom);
    return this.state.zoom;
  }
}
