import type { DesktopApi } from '../../shared/contracts/desktop-api.cjs';
import type { PanelWidths } from '../../shared/utils/panel-layout.mjs';
import { fitPanels } from '../../shared/utils/panel-layout.mjs';

export { fitPanels };

const actions = {
  open: { label: 'Open Workspace', key: 'Ctrl+O' },
  settings: { label: 'Open Settings', key: 'Ctrl+,' },
  refresh: { label: 'Refresh Project Files', key: 'F5' },
  zoomIn: { label: 'Zoom In', key: 'Ctrl++' },
  zoomOut: { label: 'Zoom Out', key: 'Ctrl+-' },
  zoomReset: { label: 'Reset Zoom', key: 'Ctrl+0' },
};
type Action = keyof typeof actions;

export function shortcutAction(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey' | 'isComposing'>): Action | undefined {
  if (event.altKey || event.metaKey || event.isComposing) return;
  if (event.key === 'F5' && !event.ctrlKey && !event.shiftKey) return 'refresh';
  if (!event.ctrlKey) return;
  const key = event.key.toLowerCase();
  if (key === '+' || key === 'add' || key === '=') return 'zoomIn';
  if (event.shiftKey) return;
  switch (key) {
    case 'o': return 'open';
    case ',': return 'settings';
    case '-': case 'subtract': return 'zoomOut';
    case '0': return 'zoomReset';
  }
}

export function sendShortcut(event: Pick<KeyboardEvent, 'key' | 'ctrlKey' | 'shiftKey' | 'altKey' | 'metaKey' | 'isComposing'>, sendWithEnter: boolean): boolean {
  return event.key === 'Enter' && !event.shiftKey && !event.altKey && !event.metaKey && !event.isComposing &&
    (sendWithEnter || event.ctrlKey);
}

export function installShortcuts(zoomService: Pick<DesktopApi, 'zoom'>): () => void {
  const onKeyDown = (event: KeyboardEvent) => {
    const action = shortcutAction(event);
    if (!action) {
      if (event.key === 'F5') event.preventDefault();
      return;
    }
    event.preventDefault();
    if (action === 'zoomIn' || action === 'zoomOut' || action === 'zoomReset') {
      void zoomService.zoom(action === 'zoomIn' ? 1 : action === 'zoomOut' ? -1 : 0).catch(() => undefined);
      return;
    }
    if (document.querySelector('dialog[open]') && action !== 'refresh') return;
    document.getElementById({ open: 'open-folder', settings: 'open-settings', refresh: 'refresh-project-files' }[action])?.click();
  };
  document.addEventListener('keydown', onKeyDown);
  return () => document.removeEventListener('keydown', onKeyDown);
}

export function renderShortcuts(container: HTMLElement, sendWithEnter: boolean): void {
  const group = (title: string, entries: { label: string; key: string }[]) => {
    const heading = document.createElement('h4');
    heading.textContent = title;
    const list = document.createElement('dl');
    list.className = 'shortcut-list';
    for (const { label, key } of entries) {
      const row = document.createElement('div');
      const action = document.createElement('dt');
      action.textContent = label;
      const combo = document.createElement('dd');
      const keyboard = document.createElement('kbd');
      keyboard.textContent = key;
      combo.append(keyboard);
      row.append(action, combo);
      list.append(row);
    }
    const section = document.createElement('section');
    section.append(heading, list);
    return section;
  };
  container.replaceChildren(
    group('Text Editing', [
      { label: 'Cut', key: 'Ctrl+X' }, { label: 'Copy', key: 'Ctrl+C' }, { label: 'Paste', key: 'Ctrl+V' },
      { label: 'Select All', key: 'Ctrl+A' }, { label: 'Undo typing', key: 'Ctrl+Z' }, { label: 'Redo typing', key: 'Ctrl+Y' },
      { label: 'Delete previous word', key: 'Ctrl+Backspace' },
    ]),
    group('Application', [actions.settings]),
    group('Workspace', [actions.open, actions.refresh]),
    group('Chat', [{ label: 'Send message', key: sendWithEnter ? 'Enter' : 'Ctrl+Enter' },
      { label: 'New line', key: sendWithEnter ? 'Shift+Enter' : 'Enter' }]),
    group('Appearance', [actions.zoomIn, actions.zoomOut, actions.zoomReset]),
    group('Navigation', [{ label: 'Close dialog', key: 'Esc' }, { label: 'Next element', key: 'Tab' }, { label: 'Previous element', key: 'Shift+Tab' }]),
  );
}

export function setupPanelResize(panelService: Pick<DesktopApi, 'savePanelWidths'>): (widths: PanelWidths) => void {
  const workbench = document.querySelector<HTMLElement>('.workbench')!;
  let desired: PanelWidths = { workspace: 248, activity: 268 };
  let dragging = false;
  let saveRevision = 0;
  const separators = [...workbench.querySelectorAll<HTMLElement>('.panel-divider')];
  function render(): void {
    const actual = fitPanels(workbench.clientWidth, desired);
    workbench.style.setProperty('--workspace-width', actual.workspace + 'px');
    workbench.style.setProperty('--activity-width', actual.activity + 'px');
    for (const divider of separators) {
      if (!divider.hidden) divider.setAttribute('aria-valuenow', String(actual[divider.dataset.panel as keyof PanelWidths]));
    }
  }
  function commit(): void {
    const revision = ++saveRevision;
    void panelService.savePanelWidths({ ...desired }).catch(() => undefined).finally(() => {
      if (saveRevision === revision) saveRevision = 0;
    });
  }
  for (const divider of separators) {
    if (divider.hidden) continue;
    const side = divider.dataset.panel as keyof PanelWidths;
    const set = (value: number) => {
      const available = workbench.clientWidth;
      const wide = available > 900;
      const minimum = side === 'workspace' ? 152 : 182;
      const other = side === 'workspace' ? 'activity' : 'workspace';
      const otherClass = other === 'workspace' ? 'workbench--no-left' : 'workbench--no-right';
      const otherVisible = wide && !workbench.classList.contains(otherClass);
      const maximum = Math.max(minimum, Math.min(560, available - 394 - (otherVisible ? fitPanels(available, desired)[other] : 0)));
      desired = { ...desired, [side]: Math.round(Math.max(minimum, Math.min(maximum, value))) };
      render();
    };
    divider.onpointerdown = (event) => {
      if (event.button !== 0) return;
      const start = event.clientX;
      const size = fitPanels(workbench.clientWidth, desired)[side];
      dragging = true;
      divider.setPointerCapture(event.pointerId);
      divider.onpointermove = (move) => set(size + (move.clientX - start) * (side === 'workspace' ? 1 : -1));
      divider.onlostpointercapture = () => { dragging = false; divider.onpointermove = null; commit(); };
    };
    divider.onkeydown = (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
      event.preventDefault();
      const sign = (event.key === 'ArrowRight' ? 1 : -1) * (side === 'workspace' ? 1 : -1);
      set(fitPanels(workbench.clientWidth, desired)[side] + 12 * sign);
      commit();
    };
  }
  new ResizeObserver(render).observe(workbench);
  return (widths) => {
    if (dragging || saveRevision) return;
    desired = widths;
    render();
  };
}
