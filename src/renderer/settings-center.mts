import type { AgentProfile, AgentValues } from '../backend/agent/execution/execution-settings.cjs';
import type { AiModel, ProviderId } from '../backend/providers/ai-provider.cjs';
import type { ChatSettings, DesktopApi, DesktopState, NvidiaKeyStatus } from '../shared/contracts/desktop-api.cjs';
import type { ChatLibrary, ChatTarget, ProjectMemory } from '../backend/chat/chat-data.cjs';
import type { ApprovalMode, ApprovalSettings, Permission } from '../backend/agent/security/approval-policy.cjs';
import { renderShortcuts } from './desktop-ux.mjs';

const descriptions: Record<AgentProfile, string> = {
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

export function setupSettingsCenter(desktop: DesktopApi, applied: (state: DesktopState) => void, project: {
  read: () => ChatLibrary | undefined;
  applied: (view: ChatLibrary) => void;
}) {
  const dialog = document.querySelector<HTMLDialogElement>('#settings')!;
  const form = dialog.querySelector<HTMLFormElement>('#settings-form')!;
  const input = <T extends HTMLElement>(id: string) => form.querySelector<T>('#' + id)!;
  const nav = [...form.querySelectorAll<HTMLButtonElement>('.settings-nav button')];
  const panels = [...form.querySelectorAll<HTMLElement>('.settings-section')];
  const scroll = form.querySelector<HTMLElement>('.settings-content')!;
  const compact = input<HTMLInputElement>('compact-layout');
  const theme = input<HTMLSelectElement>('appearance-theme');
  const enter = input<HTMLInputElement>('send-with-enter');
  const providerFilter = input<HTMLSelectElement>('model-provider-filter');
  const modelSearch = input<HTMLInputElement>('model-filter');
  const freeOnly = input<HTMLInputElement>('model-free-only');
  const modelCount = input<HTMLElement>('model-count');
  const modelList = input<HTMLElement>('model-list');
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
  const replaceProviderKeyBtn = input<HTMLButtonElement>('replace-provider-key');
  const testProviderKeyBtn = input<HTMLButtonElement>('test-provider-key');
  const removeProviderKeyBtn = input<HTMLButtonElement>('remove-provider-key');
  const providerKeySelect = input<HTMLSelectElement>('provider-key-select');
  const toggleAddProvider = input<HTMLButtonElement>('toggle-add-provider');
  const removeProviderBtn = input<HTMLButtonElement>('remove-provider');
  const addProviderPanel = input<HTMLElement>('add-provider-panel');
  const addProviderPreset = input<HTMLSelectElement>('add-provider-preset');
  const addProviderName = input<HTMLInputElement>('add-provider-name');
  const addProviderUrl = input<HTMLInputElement>('add-provider-url');
  const saveProviderBtn = input<HTMLButtonElement>('save-provider');
  const cancelAddProviderBtn = input<HTMLButtonElement>('cancel-add-provider');
  const selectedProviderUrl = input<HTMLElement>('selected-provider-url');
  const providerKeyStatus = input<HTMLElement>('provider-key-status');
  let selectedKeyProviderId: ProviderId = 'nvidia';
  let presetsInitialized = false;
  let selectedModelId = '';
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
    for (const button of nav) {
      if (button.getAttribute('aria-controls') === category) button.setAttribute('aria-current', 'page');
      else button.removeAttribute('aria-current');
    }
    for (const panel of panels) panel.hidden = panel.id !== category;
    scroll.scrollTop = 0;
  }
  for (const button of nav) button.onclick = () => show(button.getAttribute('aria-controls')!);

  function readCustom(): void {
    if (shownProfile === 'custom') for (const key of keys) custom[key] = limits[key].value;
  }

  function renderProfile(): void {
    if (!state) return;
    shownProfile = profile.value as AgentProfile;
    const editable = shownProfile === 'custom';
    const values = shownProfile === 'custom' ? custom : state.configuration.presets[shownProfile];
    input('agent-profile-description').textContent = descriptions[shownProfile];
    for (const key of keys) {
      const { min, max } = state.configuration.ranges[key];
      limits[key].readOnly = !editable;
      limits[key].setAttribute('aria-invalid', 'false');
      limits[key].min = String(min);
      limits[key].max = String(max);
      limits[key].value = String(values[key]);
      limits[key].title = editable ? `Allowed range: ${min}–${max}` : 'Fixed by this profile';
    }
  }

  function draft(): string {
    return JSON.stringify([compact.checked, enter.checked, theme.value, selectedModelId, profile.value, custom, getPolicy()]);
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
    const view = project.read();
    const workspace = state?.workspace;
    const available = Boolean(view && workspace?.status === 'ready');
    input('project-memory-content').hidden = !available;
    input('project-memory-unavailable').hidden = available;
    memoryScope = undefined;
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

  function renderAgentModel(selectedModel: string): void {
    if (!state) return;
    const cfg = state.configuration;
    const selectedEl = input('settings-selected-model');
    selectedEl.textContent = '';
    const selectedItem = state.modelCatalog.find((item) => item.id === selectedModel);
    const labelText = document.createTextNode((cfg.modelLabels[selectedModel] ?? selectedModel) + ' ');
    selectedEl.append(labelText);
    if (selectedItem?.free) {
      const badge = document.createElement('span');
      badge.className = 'model-badge model-badge--free';
      badge.textContent = 'FREE';
      selectedEl.append(badge);
    }
    const resolved = cfg.workspaceModels[selectedModel as AiModel] ?? cfg.workspaceModel;
    const agentModel = state.modelCatalog.find((item) => item.id === resolved);
    input('settings-agent-model').textContent = (cfg.modelLabels[resolved] ?? resolved) +
      (agentModel?.tools === false ? ' · Choose a model with Tools' : '');
  }

  function providerDisplayName(providerId: string): string {
    return state?.providers?.find((item) => item.id === providerId)?.name
      ?? (providerId === 'nvidia' ? 'NVIDIA' : providerId === 'openrouter' ? 'OpenRouter' : providerId);
  }

  function syncProviderFilterOptions(): void {
    if (!state) return;
    const current = providerFilter.value || 'all';
    providerFilter.textContent = '';
    const allOption = document.createElement('option');
    allOption.value = 'all';
    allOption.textContent = 'All providers';
    providerFilter.append(allOption);
    for (const provider of state.providers) {
      const opt = document.createElement('option');
      opt.value = provider.id;
      opt.textContent = provider.name;
      providerFilter.append(opt);
    }
    providerFilter.value = [...providerFilter.options].some((o) => o.value === current) ? current : 'all';
  }

  function applyPresetFields(): void {
    if (!state) return;
    const presetId = addProviderPreset.value;
    const preset = state.configuration.providerPresets.find((item) => item.id === presetId);
    if (preset) {
      addProviderName.value = preset.name;
      addProviderUrl.value = preset.baseUrl;
    } else {
      addProviderName.value = '';
      addProviderUrl.value = '';
    }
  }

  function syncPresetOptions(): void {
    if (!state || presetsInitialized) return;
    presetsInitialized = true;
    addProviderPreset.textContent = '';
    for (const preset of state.configuration.providerPresets) {
      const opt = document.createElement('option');
      opt.value = preset.id;
      opt.textContent = preset.name;
      addProviderPreset.append(opt);
    }
    const customOpt = document.createElement('option');
    customOpt.value = 'custom';
    customOpt.textContent = 'Custom (OpenAI-compatible HTTPS)';
    addProviderPreset.append(customOpt);
    applyPresetFields();
  }

  function renderModelOptions(preferredId?: string): void {
    if (!state) return;
    syncProviderFilterOptions();
    if (preferredId) selectedModelId = preferredId;
    else if (!selectedModelId) selectedModelId = state.chat.model;
    const providerChoice = providerFilter.value;
    const query = modelSearch.value.trim().toLowerCase();
    const onlyFree = freeOnly.checked;
    const catalog = state.modelCatalog;
    const filtered = catalog.filter((item) => {
      if (providerChoice !== 'all' && item.provider !== providerChoice) return false;
      if (onlyFree && !item.free) return false;
      if (query && !item.label.toLowerCase().includes(query) && !item.id.toLowerCase().includes(query)) return false;
      return true;
    });
    modelList.textContent = '';
    if (!filtered.length) {
      const empty = document.createElement('p');
      empty.className = 'model-empty';
      empty.textContent = 'No models match this filter.';
      modelList.append(empty);
    } else {
      for (const item of filtered) {
        const option = document.createElement('button');
        option.type = 'button';
        option.className = 'model-option';
        option.dataset.modelId = item.id;
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', String(item.id === selectedModelId));
        option.disabled = busy;
        option.title = item.id;

        const pName = providerDisplayName(item.provider);
        const name = document.createElement('span');
        name.className = 'model-option-name';
        const suffixIndex = item.label.lastIndexOf(` (${pName}`);
        name.textContent = suffixIndex > 0 ? item.label.slice(0, suffixIndex) : item.label;

        const badges = document.createElement('span');
        badges.className = 'model-badges';
        if (item.free) {
          const freeBadge = document.createElement('span');
          freeBadge.className = 'model-badge model-badge--free';
          freeBadge.textContent = 'FREE';
          badges.append(freeBadge);
        }
        const providerBadge = document.createElement('span');
        providerBadge.className = 'model-badge model-badge--provider';
        providerBadge.textContent = pName;
        badges.append(providerBadge);

        if (item.tools) {
          const toolsBadge = document.createElement('span');
          toolsBadge.className = 'model-badge';
          toolsBadge.textContent = 'Tools';
          badges.append(toolsBadge);
        }
        if (item.vision) {
          const visionBadge = document.createElement('span');
          visionBadge.className = 'model-badge';
          visionBadge.textContent = 'Vision';
          badges.append(visionBadge);
        }

        option.append(name, badges);
        option.onclick = () => {
          selectedModelId = item.id;
          for (const row of modelList.querySelectorAll<HTMLButtonElement>('.model-option')) {
            row.setAttribute('aria-selected', String(row.dataset.modelId === selectedModelId));
          }
          renderAgentModel(selectedModelId);
          showDirty();
        };
        modelList.append(option);
      }
    }
    modelCount.textContent = `${filtered.length} / ${catalog.length} models`;
    renderAgentModel(selectedModelId || state.chat.model);
  }

  function fill(settings: DesktopState['configuration']['defaults']): void {
    compact.checked = settings.compactLayout;
    theme.value = settings.theme ?? 'dark';
    enter.checked = settings.sendWithEnter;
    renderShortcuts(input('keyboard-shortcuts'), enter.checked);
    selectedModelId = settings.chat.model;
    providerFilter.value = 'all';
    modelSearch.value = '';
    freeOnly.checked = false;
    renderModelOptions(selectedModelId);
    profile.value = settings.agent.profile;
    custom = Object.fromEntries(keys.map((key) => [key, String(settings.agent.custom[key])])) as typeof custom;
    policy.value = settings.approval.mode;
    for (const category of categories) automatic[category].checked = settings.approval.automatic[category];
    renderProfile();
    renderPolicy();
  }

  function renderKeySection(): void {
    if (!state) return;
    syncPresetOptions();
    const list = state.providers ?? [];
    if (!list.some((p) => p.id === selectedKeyProviderId)) {
      selectedKeyProviderId = list[0]?.id ?? 'nvidia';
    }
    providerKeySelect.textContent = '';
    for (const provider of list) {
      const opt = document.createElement('option');
      opt.value = provider.id;
      const saved = Boolean(state.providerKeys?.[provider.id]?.saved);
      opt.textContent = `${provider.name} (${saved ? 'key saved' : 'no key'})`;
      providerKeySelect.append(opt);
    }
    providerKeySelect.value = selectedKeyProviderId;

    const active = list.find((p) => p.id === selectedKeyProviderId);
    selectedProviderUrl.textContent = active?.baseUrl ? `Endpoint: ${active.baseUrl}` : '';
    const status: NvidiaKeyStatus = state.providerKeys?.[selectedKeyProviderId] ?? { saved: false, availability: 'available' };
    const conn = state.providerConnections?.[selectedKeyProviderId];
    const connText = conn ? ` · Connected (${conn.total} models, ${conn.freeCount} free)` : '';
    providerKeyStatus.textContent = status.availability === 'unavailable' ? 'Protected storage is unavailable.'
      : status.availability === 'unreadable' ? 'The saved key could not be read. Replace it to continue.'
      : status.saved ? `API key saved${connText}` : 'No API key saved';
    replaceProviderKeyBtn.textContent = status.saved ? 'Replace API key' : 'Enter API key';
    replaceProviderKeyBtn.disabled = busy || !active || status.availability === 'unavailable';
    testProviderKeyBtn.disabled = busy || !active || !status.saved || status.availability === 'unavailable';
    removeProviderKeyBtn.disabled = busy || !active || !status.saved;
    removeProviderBtn.disabled = busy || !active || active.builtin;
  }

  function sync(next: DesktopState): void {
    state = next;
    const cfg = next.configuration;
    if (!selectedModelId) selectedModelId = next.chat.model;
    renderModelOptions(selectedModelId);
    renderKeySection();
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
    for (const control of [...buttons, compact, enter, theme, providerFilter, modelSearch, freeOnly,
      providerKeySelect, toggleAddProvider, removeProviderBtn, addProviderPreset, addProviderName, addProviderUrl,
      saveProviderBtn, cancelAddProviderBtn, profile, policy, useHistory, ...memoryControls,
      ...Object.values(automatic), ...Object.values(limits), ...modelList.querySelectorAll<HTMLButtonElement>('.model-option')]) {
      control.disabled = value;
    }
    revoke.disabled = value || !state || state.approval.preferred.mode === 'manual';
    if (state) renderKeySection();
  }

  function open(category = 'settings-general'): void {
    if (!state || dialog.open) return;
    addProviderPanel.hidden = true;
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
  providerFilter.onchange = () => {
    renderModelOptions();
  };
  freeOnly.onchange = () => {
    renderModelOptions();
  };
  modelSearch.oninput = () => {
    renderModelOptions();
  };
  profile.onchange = () => { readCustom(); renderProfile(); showDirty(); };
  policy.onchange = () => { renderPolicy(); showDirty(); };
  revoke.onclick = async () => {
    if (busy) return;
    setBusy(true);
    try { applied(await desktop.revokeApproval()); notice.textContent = 'Session permissions revoked.'; }
    catch { notice.textContent = 'Could not revoke session permissions.'; }
    finally { setBusy(false); }
  };
  form.addEventListener('input', () => { readCustom(); showDirty(); });
  enter.addEventListener('change', () => renderShortcuts(input('keyboard-shortcuts'), enter.checked));

  async function manageKey(providerId: ProviderId, action: () => ReturnType<DesktopApi['replaceProviderKey']>): Promise<void> {
    if (!state || busy) return;
    const label = providerDisplayName(providerId);
    setBusy(true);
    notice.textContent = '';
    try {
      const result = await action();
      if (result.state) sync(result.state);
      else {
        const providerKeys = { ...state.providerKeys, [providerId]: result.status };
        sync({ ...state, nvidiaKey: providerKeys.nvidia ?? state.nvidiaKey, providerKeys });
      }
      notice.textContent = result.error ?? '';
    } catch {
      notice.textContent = `Could not update the ${label} API key.`;
    } finally {
      setBusy(false);
    }
  }

  async function testConnection(providerId: ProviderId): Promise<void> {
    if (!state || busy) return;
    const label = providerDisplayName(providerId);
    setBusy(true);
    notice.textContent = `Testing ${label} connection and loading models...`;
    try {
      const result = await desktop.testProvider(providerId);
      if (result.state) sync(result.state);
      notice.textContent = result.ok && result.status
        ? `${label} connected: ${result.status.total} models loaded (${result.status.freeCount} free).`
        : result.error ?? `Could not connect to ${label}.`;
    } catch {
      notice.textContent = `Could not connect to ${label}.`;
    } finally {
      setBusy(false);
    }
  }

  async function addCustomProvider(): Promise<void> {
    if (!state || busy) return;
    setBusy(true);
    notice.textContent = '';
    try {
      const result = await desktop.addProvider({
        presetId: addProviderPreset.value,
        name: addProviderName.value,
        baseUrl: addProviderUrl.value,
      });
      if (!result.ok || !result.state) {
        notice.textContent = result.error ?? 'Could not add the AI provider.';
        return;
      }
      if (result.provider) selectedKeyProviderId = result.provider.id;
      addProviderPanel.hidden = true;
      sync(result.state);
      notice.textContent = result.provider
        ? `${result.provider.name} added. Click Enter API key to save your key and load models.`
        : 'Provider added.';
    } catch {
      notice.textContent = 'Could not add the AI provider.';
    } finally {
      setBusy(false);
    }
  }

  providerKeySelect.onchange = () => {
    selectedKeyProviderId = providerKeySelect.value;
    renderKeySection();
  };
  toggleAddProvider.onclick = () => {
    addProviderPanel.hidden = !addProviderPanel.hidden;
    if (!addProviderPanel.hidden) {
      syncPresetOptions();
      applyPresetFields();
      addProviderName.focus();
    }
  };
  cancelAddProviderBtn.onclick = () => {
    addProviderPanel.hidden = true;
  };
  addProviderPreset.onchange = () => {
    applyPresetFields();
  };
  for (const field of [addProviderName, addProviderUrl]) {
    field.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        void addCustomProvider();
      }
    });
  }
  saveProviderBtn.onclick = () => void addCustomProvider();
  removeProviderBtn.onclick = async () => {
    if (!state || busy) return;
    const providerId = selectedKeyProviderId;
    const label = providerDisplayName(providerId);
    setBusy(true);
    notice.textContent = '';
    try {
      const result = await desktop.removeProvider(providerId);
      if (result.state) {
        selectedKeyProviderId = 'nvidia';
        selectedModelId = result.state.chat.model;
        sync(result.state);
        notice.textContent = `${label} removed.`;
      } else if (result.error) {
        notice.textContent = result.error;
      }
    } catch {
      notice.textContent = `Could not remove ${label}.`;
    } finally {
      setBusy(false);
    }
  };

  replaceProviderKeyBtn.onclick = () => void manageKey(selectedKeyProviderId, () => desktop.replaceProviderKey(selectedKeyProviderId));
  testProviderKeyBtn.onclick = () => void testConnection(selectedKeyProviderId);
  removeProviderKeyBtn.onclick = () => void manageKey(selectedKeyProviderId, () => desktop.removeProviderKey(selectedKeyProviderId));

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (!state || busy) return;
    readCustom();
    const values = { ...state.agent.custom };
    for (const key of keys) {
      const value = Number(custom[key]);
      const { min, max } = state.configuration.ranges[key];
      if (custom[key].trim() && Number.isInteger(value) && value >= min && value <= max) {
        values[key] = value;
      } else if (shownProfile === 'custom') {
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
        applied(await desktop.saveSettings({
          compactLayout: compact.checked, sendWithEnter: enter.checked, theme: theme.value as 'dark' | 'light' | 'system',
          chat: { mode: state.chat.mode, model: (selectedModelId || state.chat.model) as ChatSettings['model'] },
          agent: { profile: shownProfile, custom: values },
          approval: getPolicy(),
        }));
        initialDraft = draft();
      }
      if (changedMemory) {
        savingMemory = true;
        const result = await desktop.chatLibrary({ type: 'memory', ...changedMemory, ...memory }) as ChatLibrary;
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
