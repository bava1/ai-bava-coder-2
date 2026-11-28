import type { PanelWidths } from '../backend/app/window-state.cjs';

export function fitPanels(width: number, desired: PanelWidths): PanelWidths {
  if (width <= 900) return { workspace: Math.min(desired.workspace, Math.max(152, width - 392)), activity: desired.activity };
  const usable = width - 394;
  const workspace = Math.max(152, Math.min(desired.workspace, usable - 182));
  const activity = Math.max(182, Math.min(desired.activity, usable - workspace));
  return { workspace, activity };
}
