import type { AgentProfileManifest, FeatureSlot } from '../core/agent-profile.mjs';
import type { FrontendAdapter } from '../core/adapter.mjs';
import type { FeatureModule, MountedModule } from '../core/module-contract.mjs';
import type { StateHub } from '../core/state-hub.mjs';
import { installShortcuts, setupPanelResize } from './desktop-ux.mjs';
import { confirmDialog, setIcon, setIconLabel, setupIcons } from '../ui/ui-controls.mjs';

export interface AppShell {
  register(module: FeatureModule): void;
  mountAll(): void;
  disposeAll(): void;
  getApi<T>(id: string): T | undefined;
  setStatus(status: string, warning?: boolean): void;
}

function slotContainer(slot: FeatureSlot): HTMLElement | null {
  switch (slot) {
    case 'left-panel': return document.getElementById('project-files-panel');
    case 'center-chat': return document.querySelector<HTMLElement>('.chat');
    case 'right-panel': return document.querySelector<HTMLElement>('.activity');
    case 'settings-modal': return document.getElementById('settings');
  }
}

function applyProfileLayout(profile: AgentProfileManifest): void {
  const workbench = document.querySelector<HTMLElement>('.workbench');
  if (!workbench) return;
  document.body.dataset.agentProfile = profile.id;
  const hasLeft = profile.slots.includes('left-panel');
  const hasRight = profile.slots.includes('right-panel');
  workbench.classList.toggle('workbench--no-left', !hasLeft);
  workbench.classList.toggle('workbench--no-right', !hasRight);

  const toggleEl = (selector: string, visible: boolean) => {
    const element = document.querySelector<HTMLElement>(selector);
    if (element) element.hidden = !visible;
  };
  toggleEl('.workspace', hasLeft);
  toggleEl('.panel-divider[data-panel="workspace"]', hasLeft);
  toggleEl('.activity', hasRight);
  toggleEl('.panel-divider[data-panel="activity"]', hasRight);

  if (hasLeft && !profile.enabledModules.includes('explorer')) {
    toggleEl('#view-files', false);
    toggleEl('#project-files-panel', false);
    toggleEl('#project-chats-panel', true);
    document.getElementById('view-chats')?.setAttribute('aria-pressed', 'true');
  }
  if (!profile.enabledModules.includes('coding-review')) {
    toggleEl('#open-coding-history', false);
    toggleEl('#test-run-output', false);
  }
}

/**
 * Window shell owning chrome, themes, layout slots, shortcuts, and feature lifecycle.
 */
export function createAppShell(
  profile: AgentProfileManifest,
  adapter: FrontendAdapter,
  hub: StateHub,
): AppShell {
  setupIcons();
  applyProfileLayout(profile);

  const preferredDark = window.matchMedia('(prefers-color-scheme: dark)');
  const themeToggle = document.querySelector<HTMLButtonElement>('#toggle-theme')!;
  const stopServers = document.querySelector<HTMLButtonElement>('#stop-servers')!;
  const settingsButton = document.querySelector<HTMLButtonElement>('#open-settings')!;
  const approvalIndicator = document.querySelector<HTMLButtonElement>('#approval-indicator')!;
  const appStatus = document.getElementById('app-state')!;
  const appVersion = document.getElementById('app-version')!;

  const registered: FeatureModule[] = [];
  const mounted = new Map<string, MountedModule>();
  const disposers: (() => void)[] = [];

  function renderThemeToggle(): void {
    setIcon(themeToggle, preferredDark.matches ? 'sun' : 'moon');
    setIconLabel(themeToggle, preferredDark.matches ? 'Switch to Light' : 'Switch to Dark');
  }

  function setStatus(status: string, warning = false): void {
    appStatus.textContent = status;
    appStatus.parentElement?.classList.toggle('has-warning', warning);
  }

  preferredDark.addEventListener('change', renderThemeToggle);
  renderThemeToggle();
  disposers.push(() => preferredDark.removeEventListener('change', renderThemeToggle));

  const updatePanels = setupPanelResize(adapter.shell);
  disposers.push(installShortcuts(adapter.shell));
  disposers.push(adapter.shell.onServersChanged((running) => { stopServers.disabled = !running; }));
  adapter.shell.onAppConfirmation(confirmDialog);

  themeToggle.onclick = async () => {
    themeToggle.disabled = true;
    try {
      hub.setDesktopState(await adapter.shell.setTheme(preferredDark.matches ? 'light' : 'dark'));
    } catch {
      hub.emitNotice('Could not save the appearance setting.');
    } finally {
      themeToggle.disabled = false;
    }
  };

  stopServers.onclick = () => {
    void adapter.shell.stopServers().then(
      () => hub.emitActivity('Development servers', 'Tracked servers stopped.'),
      () => hub.emitActivity('Development servers', 'Could not stop tracked servers.'),
    );
  };

  const openGeneralSettings = () => hub.requestSettings();
  const openSecuritySettings = () => hub.requestSettings('settings-security');
  settingsButton.addEventListener('click', openGeneralSettings);
  approvalIndicator.addEventListener('click', openSecuritySettings);
  disposers.push(() => {
    settingsButton.removeEventListener('click', openGeneralSettings);
    approvalIndicator.removeEventListener('click', openSecuritySettings);
  });

  function syncHeaderControls(): void {
    const state = hub.desktopState();
    const generating = Boolean(hub.activeRun());
    settingsButton.disabled = !state?.chat || generating;
    approvalIndicator.disabled = !state?.chat;
    const approvalMode = state?.approval.effective ?? 'manual';
    const approvalLabel = { manual: 'Manual', session: 'Session', auto: 'Auto', full: 'Full Access' }[approvalMode];
    setIconLabel(approvalIndicator, 'Approval settings — ' + approvalLabel);
    approvalIndicator.dataset.policy = approvalMode;
  }

  disposers.push(hub.subscribe('run', syncHeaderControls));
  disposers.push(hub.subscribe('desktop', (state) => {
    stopServers.disabled = !state.serversRunning;
    appVersion.textContent = state.configuration.version;
    updatePanels(state.panels);
    document.documentElement.classList.toggle('compact', state.settings.compactLayout);
    syncHeaderControls();
    if (state.storageWarning) setStatus('Storage warning', true);
    else if (state.workspace.status === 'unavailable') setStatus('Workspace unavailable', true);
    else setStatus('Ready');
  }));
  syncHeaderControls();

  function mountAll(): void {
    for (const module of registered) {
      if (mounted.has(module.id)) continue;
      if (!profile.slots.includes(module.slot) || !profile.enabledModules.includes(module.id)) continue;
      const container = slotContainer(module.slot);
      if (!container) continue;
      mounted.set(module.id, module.mount({ container, adapter, hub, profile }));
    }
  }

  function disposeAll(): void {
    for (const entry of mounted.values()) entry.dispose();
    mounted.clear();
    for (const cleanup of disposers.splice(0)) cleanup();
  }

  return {
    register: (module) => { registered.push(module); },
    mountAll,
    disposeAll,
    getApi: <T,>(id: string) => mounted.get(id)?.api as T | undefined,
    setStatus,
  };
}
