import type { SettingsService } from '../../core/adapter.mjs';
import type { FeatureModule } from '../../core/module-contract.mjs';
import type { AgentProfile, AgentValues } from '../../../shared/types/agent/index.cjs';
import type { ChatSettings, DesktopState } from '../../../shared/contracts/desktop-api.cjs';
import type { ChatLibrary, ChatTarget, ProjectMemory } from '../../../shared/types/chat.cjs';
import type { ApprovalMode, ApprovalSettings, Permission } from '../../../shared/types/approval.cjs';
import { renderShortcuts } from '../../shell/desktop-ux.mjs';
import { setupProviderSettings } from './provider-settings.mjs';

export interface SettingsCenterApi {
  sync: (next: DesktopState) => void;
  open: (category?: string) => void;
  busy: () => boolean;
}

const descriptions: Record<AgentProfile, string> = {
  unlimited: 'No step, call, time or read limits; stops on completion, Stop, or stall.',
  quick: 'Fast inspection and simple tasks.',
  standard: 'Everyday project analysis and coding.',
  deep: 'Extended analysis of larger projects.',
  custom: 'Manually configured execution limits.',
};
const policyDescriptions: Record<ApprovalMode, string> = {
  manual: 'Review each proposed change, test run and Undo in a protected window.',
  session: 'Approve individual operations or allow their categories for the current Workspace session.',
  auto: 'Activate only the automatic permissions selected below. Other operations still require approval.',
  full: 'Allow existing tools within the current Workspace after confirming the risk in a protected window.',
};

export function setupSettingsCenter(service: SettingsService, applied: (state: DesktopState) => void, project: {
  read: () => ChatLibrary | undefined;
  applied: (view: ChatLibrary) => void;
}): SettingsCenterApi {
  const dialog = document.querySelector<HTMLDialogElement>('#settings')!;
  const form = dialog.querySelector<HTMLFormElement>('#settings-form')!;
  const input = <T extends HTMLElement>(id: string) => form.querySelector<T>('#' + id)!;
  const nav = [...form.querySelectorAll<HTMLButtonElement>('.settings-nav button')];
  const panels = [...form.querySelectorAll<HTMLElement>('.settings-section')];
  const scroll = form.querySelector<HTMLElement>('.settings-content')!;
  const compact = input<HTMLInputElement>('compact-layout');
  const theme = input<HTMLSelectElement>('appearance-theme');
  const enter = input<HTMLInputElement>('send-with-enter');
  const profile = input<HTMLSelectElement>('agent-profile');
  const policy = input<HTMLSelectElement>('approval-policy');
  const revoke = input<HTMLButtonElement>('revoke-approval');
  const automatic = {
    create: input<HTMLInputElement>('automatic-create'), modify: input<HTMLInputElement>('automatic-modify'),
    commands: input<HTMLInputElement>('automatic-commands'), tests: input<HTMLInputElement>('automatic-tests'),
    undo: input<HTMLInputElement>('automatic-undo'),
  };
  const categories = Object.keys(automatic) as Permission[];
  const notice = input('settings-notice');
  const dirty = input('settings-dirty');
  const memoryControls = [...input('project-memory-content').querySelectorAll<HTMLTextAreaElement>('textarea')];
  const useHistory = input<HTMLInputElement>('use-project-history');
  const buttons = ['close-settings', 'cancel-settings', 'save-settings', 'restore-settings'].map(input<HTMLButtonElement>);
  const limits = {
    steps: input<HTMLInputElement>('agent-steps'),
    calls: input<HTMLInputElement>('agent-calls'),
    timeoutSeconds: input<HTMLInputElement>('agent-timeout'),
    readKiB: input<HTMLInputElement>('agent-read'),
  };
  const keys = Object.keys(limits) as (keyof AgentValues)[];
  let state: DesktopState | undefined;
  let busy = false;
  let shownProfile: AgentProfile = 'standard';
  let custom: Record<keyof AgentValues, string>;
  let initialDraft = '';
  let memoryScope: ChatTarget | undefined;
  let initialMemory = '';

  function show(category: string): void {
    const visible = nav.some((button) => !button.hidden && button.getAttribute('aria-controls') === category);
    const activeCategory = visible ? category : (nav.find((button) => !button.hidden)?.getAttribute('aria-controls') ?? category);
    for (const button of nav) {
      if (button.getAttribute('aria-controls') === activeCategory) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
    for (const panel of panels) panel.hidden = panel.id !== activeCategory;
    scroll.scrollTop = 0;
  }
  for (const button of nav) button.onclick = () => show(button.getAttribute('aria-controls')!);

  function readCustom(): void {
    if (shownProfile === 'custom') for (const key of keys) custom[key] = limits[key].value;
  }

  function renderProfile(): void {
    if (!state) return;
    shownProfile = profile.value as AgentProfile;
    const unlimited = shownProfile === 'unlimited';
    const editable = shownProfile === 'custom';
    const values = shownProfile === 'custom' ? custom : shownProfile === 'unlimited' ? undefined : state.configuration.presets[shownProfile];
    input('agent-profile-description').textContent = descriptions[shownProfile];
    for (const key of keys) {
      const { min, max } = state.configuration.ranges[key];
      limits[key].disabled = unlimited;
      limits[key].readOnly = !editable;
      limits[key].setAttribute('aria-invalid', 'false');
      limits[key].min = String(min);
      limits[key].max = String(max);
      limits[key].placeholder = unlimited ? '∞' : '';
      limits[key].value = values ? String(values[key]) : '';
      limits[key].title = unlimited ? 'No limit in Unlimited profile' : editable ? `Allowed range: ${min}–${max}` : 'Fixed by this profile';
    }
  }

  function draft(): string {
    return JSON.stringify([compact.checked, enter.checked, theme.value, providers.selectedModel(), profile.value, custom, getPolicy()]);
  }

  function getPolicy(): ApprovalSettings {
    return { mode: policy.value as ApprovalMode, automatic: {
      create: automatic.create.checked, modify: automatic.modify.checked,
      commands: automatic.commands.checked, tests: automatic.tests.checked, undo: automatic.undo.checked,
    } };
  }

  function renderPolicy(): void {
    input('approval-policy-description').textContent = policyDescriptions[policy.value as ApprovalMode];
    input('automatic-permissions').hidden = policy.value !== 'auto';
  }

  function readMemory() {
    const memory = Object.fromEntries(memoryControls.map((field) => [field.name, field.value])) as ProjectMemory;
    return { memory, useHistory: useHistory.checked };
  }

  function fillMemory(): void {
    memoryScope = undefined;
    if (nav.find((button) => button.getAttribute('aria-controls') === 'settings-memory')?.hidden) return;
    const view = project.read();
    const workspace = state?.workspace;
    const available = Boolean(view && workspace?.status === 'ready');
    input('project-memory-content').hidden = !available;
    input('project-memory-unavailable').hidden = available;
    if (!view || workspace?.status !== 'ready') return;
    memoryScope = { workspaceId: view.workspaceId, chatId: view.current.id };
    input('project-memory-name').textContent = workspace.name;
    input('project-memory-path').textContent = workspace.path;
    input('project-memory-warning').hidden = !view.memoryNeedsReview;
    for (const field of memoryControls) field.value = view.memory[field.name as keyof ProjectMemory];
    useHistory.checked = view.useHistory;
    initialMemory = JSON.stringify(readMemory());
  }

  function showDirty(): void {
    const needsPolicyActivation = Boolean(state && state.approval.effective !== policy.value &&
      (policy.value === 'full' || policy.value === 'auto'));
    dirty.hidden = !needsPolicyActivation && draft() === initialDraft &&
      (!memoryScope || JSON.stringify(readMemory()) === initialMemory);
  }

  const providers = setupProviderSettings(form, service, {
    getState: () => state,
    isBusy: () => busy,
    setBusy: (value) => setBusy(value),
    setNotice: (text) => { notice.textContent = text; },
    onStateChanged: (next) => applied(next),
    onModelSelected: () => showDirty(),
  });

  function fill(settings: DesktopState['configuration']['defaults']): void {
    compact.checked = settings.compactLayout;
    theme.value = settings.theme ?? 'dark';
    enter.checked = settings.sendWithEnter;
    renderShortcuts(input('keyboard-shortcuts'), enter.checked);
    providers.resetSelection(settings.chat.model);
    profile.value = settings.agent.profile;
    custom = Object.fromEntries(keys.map((key) => [key, String(settings.agent.custom[key])])) as typeof custom;
    policy.value = settings.approval.mode;
    for (const category of categories) automatic[category].checked = settings.approval.automatic[category];
    renderProfile();
    renderPolicy();
  }

  function sync(next: DesktopState): void {
    state = next;
    const cfg = next.configuration;
    if (!dialog.open || !providers.selectedModel()) providers.setSelectedModel(next.chat.model);
    providers.render();
    input('settings-workspace-path').textContent = next.workspace.status === 'empty' ? 'No Workspace selected' :
      next.workspace.path + (next.workspace.status === 'unavailable' ? ' (unavailable)' : '');
    input('settings-directory-limit').textContent = `Up to ${cfg.directoryEntries} entries per folder`;
    input('settings-file-limit').textContent = `${cfg.fileKiB} KiB`;
    input('settings-run-read').textContent = `${cfg.workspaceReadKiB} KiB`;
    input('settings-test-timeout').textContent = `${cfg.testTimeoutSeconds} sec`;
    input('settings-test-output').textContent = `${cfg.testOutputKiB} KiB`;
    input('settings-test-job').textContent = `${cfg.testMaxProcesses} processes, ${cfg.testMemoryMiB} MiB`;
    input('settings-history-sessions').textContent = String(cfg.historySessions);
    input('settings-history-size').textContent = `${cfg.historyMiB} MiB`;
    input('settings-version').textContent = cfg.version;
    input('approval-status').textContent = next.approval.effective !== next.approval.preferred.mode
      ? 'Manual is active. Save the preferred policy with a Workspace open to activate it.'
      : next.approval.granted.length ? 'Session permissions granted: ' + next.approval.granted.length + '.'
      : next.approval.active ? 'Expanded permissions are active for this Workspace.' : 'No expanded session permissions are active.';
    revoke.disabled = busy || next.approval.preferred.mode === 'manual';
  }

  function setBusy(value: boolean): void {
    busy = value;
    for (const control of [...buttons, compact, enter, theme, ...providers.controls,
      profile, policy, useHistory, ...memoryControls, ...Object.values(automatic), ...Object.values(limits)]) {
      control.disabled = value;
    }
    revoke.disabled = value || !state || state.approval.preferred.mode === 'manual';
    if (state) providers.render();
  }

  function open(category = 'settings-general'): void {
    if (!state || dialog.open) return;
    fill({ ...state.settings, chat: state.chat, agent: state.agent, approval: state.approval.preferred });
    fillMemory();
    initialDraft = draft();
    notice.textContent = '';
    showDirty();
    show(category);
    dialog.showModal();
    nav.find((button) => button.getAttribute('aria-controls') === category)?.focus();
  }

  input('cancel-settings').onclick = input('close-settings').onclick = () => dialog.close();
  dialog.addEventListener('cancel', (event) => { if (busy) event.preventDefault(); });
  input('restore-settings').onclick = () => {
    if (!state) return;
    fill(state.configuration.defaults);
    notice.textContent = 'Defaults are ready to save. Your key, Workspace and history are kept.';
    showDirty();
  };
  profile.onchange = () => { readCustom(); renderProfile(); showDirty(); };
  policy.onchange = () => { renderPolicy(); showDirty(); };
  revoke.onclick = async () => {
    if (busy) return;
    setBusy(true);
    try { applied(await service.revokeApproval()); notice.textContent = 'Session permissions revoked.'; }
    catch { notice.textContent = 'Could not revoke session permissions.'; }
    finally { setBusy(false); }
  };
  form.addEventListener('input', () => { readCustom(); showDirty(); });
  enter.addEventListener('change', () => renderShortcuts(input('keyboard-shortcuts'), enter.checked));

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!state || busy) return;
    readCustom();
    const values = { ...state.agent.custom };
    const agentTabVisible = !nav.find((button) => button.getAttribute('aria-controls') === 'settings-agent')?.hidden;
    for (const key of keys) {
      const value = Number(custom[key]);
      const { min, max } = state.configuration.ranges[key];
      if (custom[key].trim() && Number.isInteger(value) && value >= min && value <= max) {
        values[key] = value;
      } else if (shownProfile === 'custom' && agentTabVisible) {
        show('settings-agent');
        limits[key].setAttribute('aria-invalid', 'true');
        limits[key].focus();
        notice.textContent = `${limits[key].labels?.[0]?.textContent?.trim()} must be an integer from ${min} to ${max}.`;
        return;
      }
    }
    setBusy(true);
    notice.textContent = '';
    const memory = readMemory();
    const changedMemory = memoryScope && JSON.stringify(memory) !== initialMemory ? memoryScope : undefined;
    let savingMemory = false;
    try {
      if (!changedMemory || draft() !== initialDraft) {
        applied(await service.saveSettings({
          compactLayout: compact.checked, sendWithEnter: enter.checked, theme: theme.value as 'dark' | 'light' | 'system',
          chat: { mode: state.chat.mode, model: (providers.selectedModel() || state.chat.model) as ChatSettings['model'] },
          agent: { profile: shownProfile, custom: values },
          approval: getPolicy(),
        }));
        initialDraft = draft();
      }
      if (changedMemory) {
        savingMemory = true;
        const result = await service.chatLibrary({ type: 'memory', ...changedMemory, ...memory }) as ChatLibrary;
        project.applied(result);
        initialMemory = JSON.stringify(memory);
      }
      dialog.close();
    } catch (error) {
      notice.textContent = savingMemory ? (error instanceof Error ? error.message : 'Project Memory could not be saved.') :
        'Settings were not saved. Check the values or confirm the requested policy.';
    } finally {
      setBusy(false);
    }
  });
  return { sync, open, busy: () => busy };
}

export function createSettingsModule(): FeatureModule<SettingsCenterApi> {
  return {
    id: 'settings',
    slot: 'settings-modal',
    mount({ container, adapter, hub, profile }) {
      const navButtons = [...container.querySelectorAll<HTMLButtonElement>('.settings-nav button')];
      for (const button of navButtons) {
        const target = button.getAttribute('aria-controls');
        button.hidden = Boolean(target && !profile.settingsTabs.includes(target));
      }
      for (const panel of container.querySelectorAll<HTMLElement>('.settings-section')) {
        if (!profile.settingsTabs.includes(panel.id)) panel.hidden = true;
      }
      const center = setupSettingsCenter(
        adapter.settings,
        (next) => hub.setDesktopState(next),
        {
          read: () => hub.library(),
          applied: (view) => hub.notifyLibraryApplied(view),
        },
      );
      const stopDesktop = hub.subscribe('desktop', (next) => center.sync(next), true);
      const stopOpen = hub.onOpenSettings((category) => center.open(category));
      return {
        api: center,
        dispose() {
          stopDesktop();
          stopOpen();
        },
      };
    },
  };
}
