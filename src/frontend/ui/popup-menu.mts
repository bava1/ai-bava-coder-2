export interface MenuItem {
  label: string;
  title?: string;
  disabled?: boolean;
  action?: () => void;
  children?: MenuItem[];
}

let trigger: HTMLElement | undefined;
let panel: HTMLElement | undefined;
let submenu: HTMLElement | undefined;
let submenuTrigger: HTMLElement | undefined;

export function closeMenu(restore = false): void {
  const previous = trigger;
  previous?.setAttribute('aria-expanded', 'false');
  panel?.remove();
  submenu?.remove();
  trigger = panel = submenu = submenuTrigger = undefined;
  if (restore && previous?.isConnected) previous.focus({ preventScroll: true });
}

function position(menu: HTMLElement, anchor: HTMLElement, child: boolean): void {
  const box = anchor.getBoundingClientRect();
  const { offsetWidth: width, offsetHeight: height } = menu;
  const x = child ? (box.right + width <= innerWidth - 6 ? box.right + 3 : box.left - width - 3) : box.right - width;
  const y = child ? box.top : (box.bottom + height + 4 <= innerHeight ? box.bottom + 4 : box.top - height - 4);
  menu.style.left = Math.max(6, Math.min(x, innerWidth - width - 6)) + 'px';
  menu.style.top = Math.max(6, Math.min(y, innerHeight - height - 6)) + 'px';
}

function buttons(menu: HTMLElement): HTMLButtonElement[] {
  return [...menu.querySelectorAll<HTMLButtonElement>('button:not(:disabled)')];
}

function closeSubmenu(restore = false): void {
  const previous = submenuTrigger;
  previous?.setAttribute('aria-expanded', 'false');
  submenu?.remove();
  submenu = submenuTrigger = undefined;
  if (restore) previous?.focus({ preventScroll: true });
}

function createMenu(items: MenuItem[], label: string): HTMLDivElement {
  const menu = document.createElement('div');
  menu.className = 'popup-menu';
  menu.setAttribute('role', 'menu');
  menu.setAttribute('aria-label', label);
  menu.tabIndex = -1;
  for (const item of items) {
    const control = document.createElement('button');
    control.type = 'button';
    control.setAttribute('role', 'menuitem');
    control.tabIndex = -1;
    control.textContent = item.label;
    if (item.title) control.title = item.title;
    control.disabled = Boolean(item.disabled);
    if (item.children) {
      control.setAttribute('aria-haspopup', 'menu');
      control.setAttribute('aria-expanded', 'false');
      const indicator = document.createElement('span');
      indicator.textContent = '›';
      indicator.setAttribute('aria-hidden', 'true');
      control.append(indicator);
    }
    control.onclick = () => {
      if (item.children) {
        if (submenuTrigger === control) { closeSubmenu(true); return; }
        closeSubmenu();
        submenuTrigger = control;
        control.setAttribute('aria-expanded', 'true');
        submenu = createMenu(item.children, item.label);
        submenu.classList.add('popup-submenu');
        position(submenu, control, true);
        (buttons(submenu)[0] ?? submenu).focus({ preventScroll: true });
      } else {
        closeMenu(true);
        item.action?.();
      }
    };
    menu.append(control);
  }
  document.body.append(menu);
  return menu;
}

export function showMenu(anchor: HTMLElement, items: MenuItem[], label: string): void {
  if (trigger === anchor) { closeMenu(true); return; }
  closeMenu();
  trigger = anchor;
  anchor.setAttribute('aria-expanded', 'true');
  panel = createMenu(items, label);
  position(panel, anchor, false);
  (buttons(panel)[0] ?? panel).focus({ preventScroll: true });
}

document.addEventListener('pointerdown', (event) => {
  if (panel && event.target instanceof Node && !panel.contains(event.target) &&
      !submenu?.contains(event.target) && !trigger?.contains(event.target)) closeMenu();
}, true);
document.addEventListener('keydown', (event) => {
  if (!panel) return;
  const menu = submenu?.contains(document.activeElement) ? submenu : panel;
  const items = buttons(menu);
  const index = items.findIndex((item) => item === document.activeElement);
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    if (submenu) closeSubmenu(true);
    else closeMenu(true);
  } else if (event.key === 'Tab') closeMenu(true);
  else if (event.key === 'ArrowLeft' && submenu) { event.preventDefault(); closeSubmenu(true); }
  else if (event.key === 'ArrowRight' && items[index]?.getAttribute('aria-haspopup') === 'menu') {
    event.preventDefault();
    items[index]?.click();
  } else if (items.length && ['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
    event.preventDefault();
    const target = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 :
      (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
    items[target]?.focus({ preventScroll: true });
  }
}, true);
window.addEventListener('resize', () => closeMenu(true));
window.addEventListener('blur', () => closeMenu());
document.addEventListener('scroll', (event) => {
  if (panel && event.target instanceof Node && !panel.contains(event.target) && !submenu?.contains(event.target)) closeMenu();
}, true);
