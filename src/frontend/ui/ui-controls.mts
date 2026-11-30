import type { AppConfirmation } from '../../shared/types/chat.cjs';

const paths = {
  copy: 'M9 9h10a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-8a2 2 0 0 1-2-2V9Zm6 0V5a2 2 0 0 0-2-2H5a2 2 0 0 0-2 2v8a2 2 0 0 0 2 2h4',
  regenerate: 'M20 7v5h-5M4 17v-5h5m11 0a8 8 0 0 0-13.7-5.7M4 12a8 8 0 0 0 13.7 5.7',
  attach: 'M8 13.5l6.6-6.6a2.1 2.1 0 0 1 3 3l-8 8a3.7 3.7 0 0 1-5.2-5.2l8.5-8.5a5 5 0 0 1 7.1 7.1L12.5 19',
  clear: 'M6 6l12 12M18 6 6 18',
  settings: 'M10 2h4l.5 2.4 1.5.9 2.3-.8 2 3.5-1.8 1.6v1.8l1.8 1.6-2 3.5-2.3-.8-1.5.9-.5 2.4h-4l-.5-2.4-1.5-.9-2.3.8-2-3.5 1.8-1.6V9.6L3.7 8l2-3.5 2.3.8 1.5-.9L10 2Zm2 5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z',
  approval: 'M12 22s7-3.5 7-9V5l-7-3-7 3v8c0 5.5 7 9 7 9Z M12 8v5m0 3h.01',
  add: 'M12 5v14M5 12h14',
  folder: 'M3 6h7l2 2h9v11H3z',
  more: 'M5 12h.01M12 12h.01M19 12h.01',
  down: 'M12 4v15m-6-6 6 6 6-6',
  up: 'M12 20V5m-6 6 6-6 6 6',
  check: 'm5 12 4 4L19 6',
  sun: 'M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.4 1.4m11.2 11.2L19 19M5 19l1.4-1.4M17.6 6.4 19 5M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0Z',
  moon: 'M20.7 14A9 9 0 0 1 10 3.3 9 9 0 1 0 20.7 14Z',
  external: 'M13 5h6v6m0-6-9 9m5 4H5V8h5',
  refresh: 'M20 5v5h-5M4 19v-5h5m10.6-3A8 8 0 0 0 6.3 7.3L4 10m16 4-2.3 2.7A8 8 0 0 1 4.4 13',
  collapse: 'm7 11 5-5 5 5M7 18l5-5 5 5',
  history: 'M3 12a9 9 0 1 0 3-6.7L3 8M3 3v5h5m4-1v5l3 2',
  chevron: 'm9 6 6 6-6 6',
} as const;

type Icon = keyof typeof paths;
const svgNamespace = 'http://www.w3.org/2000/svg';

export function setIcon(button: HTMLElement, name: Icon): void {
  const icon = document.createElementNS(svgNamespace, 'svg');
  icon.setAttribute('viewBox', name === 'settings' ? '0 0 24 22' : '0 0 24 24');
  icon.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(svgNamespace, 'path');
  path.setAttribute('d', paths[name]);
  if (name === 'more') path.setAttribute('stroke-width', '3');
  icon.append(path);
  const old = button.querySelector(':scope > svg');
  if (old) old.replaceWith(icon);
  else button.prepend(icon);
}

export function setIconLabel(button: HTMLElement, label: string): void {
  button.setAttribute('aria-label', label);
  button.dataset.tooltip = label;
}

export function iconButton(name: Icon, label: string): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = 'icon-button';
  setIcon(button, name);
  setIconLabel(button, label);
  return button;
}

export function setupIcons(): void {
  for (const button of document.querySelectorAll<HTMLElement>('[data-icon]')) {
    const name = button.dataset.icon;
    if (name && Object.hasOwn(paths, name)) setIcon(button, name as Icon);
  }
  const tooltip = document.createElement('div');
  tooltip.id = 'icon-tooltip';
  tooltip.setAttribute('role', 'tooltip');
  tooltip.hidden = true;
  document.body.append(tooltip);
  let target: HTMLElement | undefined;
  let timer: number | undefined;
  const hide = () => {
    window.clearTimeout(timer);
    tooltip.hidden = true;
    target = undefined;
  };
  function show(element: EventTarget | null, delay: number): void {
    const button = element instanceof Element ? element.closest<HTMLElement>('[data-tooltip]:not(:disabled)') : null;
    if (!button || target === button || !button.dataset.tooltip) return;
    hide();
    target = button;
    timer = window.setTimeout(() => {
      if (target !== button || !button.isConnected || !button.getClientRects().length) return;
      const parent = button.closest('dialog[open]') ?? document.body;
      parent.append(tooltip);
      tooltip.textContent = button.dataset.tooltip ?? '';
      tooltip.hidden = false;
      const rect = button.getBoundingClientRect();
      const x = rect.left + (rect.width - tooltip.offsetWidth) / 2;
      const y = rect.top - tooltip.offsetHeight - 7;
      tooltip.style.left = Math.max(6, Math.min(x, innerWidth - tooltip.offsetWidth - 6)) + 'px';
      tooltip.style.top = (y >= 6 ? y : rect.bottom + 7) + 'px';
    }, delay);
  }
  document.addEventListener('pointerover', (event) => show(event.target, 500));
  document.addEventListener('focusin', (event) => show(event.target, 250));
  document.addEventListener('pointerout', (event) => {
    if (target && event.target instanceof Node && target.contains(event.target) &&
        !(event.relatedTarget instanceof Node && target.contains(event.relatedTarget))) hide();
  });
  document.addEventListener('focusout', (event) => { if (event.target === target) hide(); });
  document.addEventListener('pointerdown', hide, true);
  document.addEventListener('keydown', (event) => { if (event.key === 'Escape') hide(); });
  document.addEventListener('scroll', hide, true);
  document.addEventListener('close', hide, true);
  window.addEventListener('resize', hide);
  window.addEventListener('blur', hide);
}

let confirmationPending = false;

export function confirmDialog(prompt: AppConfirmation): Promise<boolean> {
  const dialog = document.querySelector<HTMLDialogElement>('#app-confirmation')!;
  if (confirmationPending) return Promise.resolve(false);
  const title = dialog.querySelector<HTMLElement>('#confirmation-title')!;
  const message = dialog.querySelector<HTMLElement>('#confirmation-message')!;
  const detail = dialog.querySelector<HTMLElement>('#confirmation-detail')!;
  const confirm = dialog.querySelector<HTMLButtonElement>('button[value="confirm"]')!;
  const cancel = dialog.querySelector<HTMLButtonElement>('button[value="cancel"]')!;
  title.textContent = prompt.title;
  message.textContent = prompt.message;
  detail.textContent = prompt.detail ?? '';
  detail.hidden = !prompt.detail;
  confirm.textContent = prompt.confirmLabel;
  confirm.classList.toggle('button-danger', Boolean(prompt.destructive));
  confirm.classList.toggle('button-primary', !prompt.destructive);
  dialog.returnValue = 'cancel';
  dialog.showModal();
  confirmationPending = true;
  return new Promise((resolve) => {
    dialog.addEventListener('close', () => {
      confirmationPending = false;
      resolve(dialog.returnValue === 'confirm');
    }, { once: true });
    cancel.focus({ preventScroll: true });
  });
}
