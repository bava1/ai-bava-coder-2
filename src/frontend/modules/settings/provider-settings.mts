import type { SettingsProviderService } from '../../core/adapter.mjs';
import type {
  DesktopState,
  NvidiaKeyStatus,
  ProviderHealth,
  ProviderHealthState,
} from '../../../shared/contracts/desktop-api.cjs';
import type { AiModel, ProviderId } from '../../../shared/types/provider.cjs';

export function cleanModelLabel(label: string, providerName: string): string {
  const suffixIndex = label.lastIndexOf(` (${providerName}`);
  return suffixIndex > 0 ? label.slice(0, suffixIndex) : label;
}

export function providerOfModelId(modelId: string, state?: DesktopState): ProviderId {
  const fromCatalog = state?.modelCatalog.find((item) => item.id === modelId)?.provider;
  if (fromCatalog) return fromCatalog;
  const prefixed = /^([a-z][a-z0-9-]{1,31}):/.exec(modelId);
  return prefixed ? prefixed[1]! : 'nvidia';
}

export function resolveProviderHealth(state: DesktopState, providerId: ProviderId): ProviderHealth {
  const live = state.providerHealth?.[providerId];
  if (live) return live;
  const keySaved = Boolean(state.providerKeys?.[providerId]?.saved);
  const conn = state.providerConnections?.[providerId];
  if (!keySaved) return { status: 'idle' };
  if (conn) return { status: 'connected', checkedAt: conn.checkedAt };
  return { status: 'idle' };
}

function healthLabel(status: ProviderHealthState, keySaved: boolean): string {
  if (!keySaved) return 'No API key';
  if (status === 'connected') return 'Ready';
  if (status === 'checking') return 'Checking…';
  if (status === 'error') return 'Error';
  return 'Key saved';
}

export function setupProviderSettings(
  form: HTMLFormElement,
  providersApi: SettingsProviderService,
  hooks: {
    getState: () => DesktopState | undefined;
    isBusy: () => boolean;
    setBusy: (busy: boolean) => void;
    setNotice: (text: string) => void;
    onStateChanged: (next: DesktopState) => void;
    onModelSelected: () => void;
  },
) {
  const input = <T extends HTMLElement>(id: string) => form.querySelector<T>('#' + id)!;
  const activeBanner = input('active-provider-banner');
  const providerCards = input('provider-cards');
  const viewedProviderName = input('viewed-provider-models-name');
  const modelSearch = input<HTMLInputElement>('model-filter');
  const freeOnly = input<HTMLInputElement>('model-free-only');
  const modelCount = input<HTMLElement>('model-count');
  const modelList = input<HTMLElement>('model-list');
  const providerStatusDot = input('provider-status-dot');
  const selectedProviderTitle = input('selected-provider-title');
  const selectedProviderBadge = input('selected-provider-badge');
  const selectedProviderUrl = input<HTMLElement>('selected-provider-url');
  const providerKeyStatus = input<HTMLElement>('provider-key-status');
  const replaceProviderKeyBtn = input<HTMLButtonElement>('replace-provider-key');
  const testProviderKeyBtn = input<HTMLButtonElement>('test-provider-key');
  const removeProviderKeyBtn = input<HTMLButtonElement>('remove-provider-key');
  const toggleAddProvider = input<HTMLButtonElement>('toggle-add-provider');
  const removeProviderBtn = input<HTMLButtonElement>('remove-provider');
  const addProviderPanel = input<HTMLElement>('add-provider-panel');
  const addProviderPreset = input<HTMLSelectElement>('add-provider-preset');
  const addProviderName = input<HTMLInputElement>('add-provider-name');
  const addProviderUrl = input<HTMLInputElement>('add-provider-url');
  const saveProviderBtn = input<HTMLButtonElement>('save-provider');
  const cancelAddProviderBtn = input<HTMLButtonElement>('cancel-add-provider');

  let viewedProviderId: ProviderId = 'nvidia';
  let selectedModelId = '';
  let presetsInitialized = false;

  const providerDisplayName = (providerId: string): string =>
    hooks.getState()?.providers?.find((item) => item.id === providerId)?.name
      ?? (providerId === 'nvidia' ? 'NVIDIA' : providerId === 'openrouter' ? 'OpenRouter' : providerId);

  function renderSelectedModels(modelId: string): void {
    const state = hooks.getState();
    if (!state) return;
    const cfg = state.configuration;
    const selectedEl = input('settings-selected-model');
    selectedEl.textContent = '';
    const selectedItem = state.modelCatalog.find((item) => item.id === modelId);
    selectedEl.append(document.createTextNode((cfg.modelLabels[modelId] ?? modelId) + ' '));
    if (selectedItem?.free) {
      const badge = document.createElement('span');
      badge.className = 'model-badge model-badge--free';
      badge.textContent = 'FREE';
      selectedEl.append(badge);
    }
    const resolved = cfg.workspaceModels[modelId as AiModel] ?? cfg.workspaceModel;
    const agentModel = state.modelCatalog.find((item) => item.id === resolved);
    input('settings-agent-model').textContent = (cfg.modelLabels[resolved] ?? resolved) +
      (agentModel?.tools === false ? ' · Choose a model with Tools' : '');

    const activeProvider = providerOfModelId(modelId, state);
    activeBanner.textContent = '';
    activeBanner.append('Active in chat: ');
    const strong = document.createElement('strong');
    strong.textContent = `${providerDisplayName(activeProvider)} · ${cfg.modelLabels[modelId] ?? modelId}`;
    activeBanner.append(strong);
  }

  function applyPresetFields(): void {
    const state = hooks.getState();
    if (!state) return;
    const preset = state.configuration.providerPresets.find((item) => item.id === addProviderPreset.value);
    addProviderName.value = preset ? preset.name : '';
    addProviderUrl.value = preset ? preset.baseUrl : '';
  }

  function syncPresetOptions(): void {
    const state = hooks.getState();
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

  function renderProviderCards(): void {
    const state = hooks.getState();
    if (!state) return;
    const list = state.providers ?? [];
    if (!list.some((p) => p.id === viewedProviderId)) {
      const activeProvider = providerOfModelId(selectedModelId || state.chat.model, state);
      viewedProviderId = list.some((p) => p.id === activeProvider) ? activeProvider : (list[0]?.id ?? 'nvidia');
    }
    const activeProviderId = providerOfModelId(selectedModelId || state.chat.model, state);
    providerCards.textContent = '';
    for (const provider of list) {
      const keySaved = Boolean(state.providerKeys?.[provider.id]?.saved);
      const health = resolveProviderHealth(state, provider.id);
      const conn = state.providerConnections?.[provider.id];
      const card = document.createElement('button');
      card.type = 'button';
      card.className = 'provider-card';
      card.setAttribute('role', 'tab');
      card.setAttribute('aria-selected', String(provider.id === viewedProviderId));
      card.disabled = hooks.isBusy();

      const top = document.createElement('div');
      top.className = 'provider-card-top';
      const nameWrap = document.createElement('span');
      nameWrap.className = 'provider-card-name';
      const dot = document.createElement('span');
      dot.className = 'provider-dot';
      dot.dataset.status = keySaved ? health.status : 'idle';
      const title = document.createElement('span');
      title.textContent = provider.name;
      nameWrap.append(dot, title);
      top.append(nameWrap);

      if (provider.id === activeProviderId) {
        const activeTag = document.createElement('span');
        activeTag.className = 'provider-card-active';
        activeTag.textContent = 'Active';
        top.append(activeTag);
      }

      const meta = document.createElement('div');
      meta.className = 'provider-card-meta';
      meta.textContent = !keySaved
        ? 'No key'
        : health.status === 'connected' && conn
          ? `${conn.total} models · Ready`
          : healthLabel(health.status, keySaved);

      card.append(top, meta);
      card.onclick = () => {
        viewedProviderId = provider.id;
        render();
      };
      providerCards.append(card);
    }
  }

  function renderStatusPanel(): void {
    const state = hooks.getState();
    if (!state) return;
    syncPresetOptions();
    const active = state.providers.find((p) => p.id === viewedProviderId);
    selectedProviderTitle.textContent = active?.name ?? providerDisplayName(viewedProviderId);
    viewedProviderName.textContent = selectedProviderTitle.textContent;
    selectedProviderUrl.textContent = active?.baseUrl ? `Endpoint: ${active.baseUrl}` : '';

    const keyStatus: NvidiaKeyStatus = state.providerKeys?.[viewedProviderId] ?? { saved: false, availability: 'available' };
    const conn = state.providerConnections?.[viewedProviderId];
    const health = resolveProviderHealth(state, viewedProviderId);
    const effectiveStatus: ProviderHealthState = !keyStatus.saved || keyStatus.availability !== 'available'
      ? (keyStatus.availability === 'unreadable' ? 'error' : 'idle')
      : health.status;

    providerStatusDot.dataset.status = effectiveStatus;
    selectedProviderBadge.dataset.status = effectiveStatus;
    selectedProviderBadge.textContent = keyStatus.availability === 'unavailable'
      ? 'Storage unavailable'
      : keyStatus.availability === 'unreadable'
        ? 'Key unreadable'
        : healthLabel(effectiveStatus, keyStatus.saved);

    if (keyStatus.availability === 'unavailable') {
      providerKeyStatus.textContent = 'Protected storage is unavailable.';
    } else if (keyStatus.availability === 'unreadable') {
      providerKeyStatus.textContent = 'The saved key could not be read. Replace it to continue.';
    } else if (!keyStatus.saved) {
      providerKeyStatus.textContent = 'No API key saved. Enter an API key to verify connection and load models.';
    } else if (effectiveStatus === 'checking') {
      providerKeyStatus.textContent = 'API key saved · Checking connection and loading models…';
    } else if (effectiveStatus === 'error') {
      providerKeyStatus.textContent = `API key saved · ${health.error ?? 'Connection check failed.'}`;
    } else if (conn) {
      providerKeyStatus.textContent = `API key saved · Connected (${conn.total} models, ${conn.freeCount} free)`;
    } else {
      providerKeyStatus.textContent = 'API key saved · Click Check Connection to test and load models.';
    }

    const busy = hooks.isBusy();
    replaceProviderKeyBtn.textContent = keyStatus.saved ? 'Replace API key' : 'Enter API key';
    replaceProviderKeyBtn.disabled = busy || !active || keyStatus.availability === 'unavailable';
    testProviderKeyBtn.disabled = busy || !active || !keyStatus.saved || keyStatus.availability === 'unavailable';
    removeProviderKeyBtn.disabled = busy || !active || !keyStatus.saved;
    removeProviderBtn.disabled = busy || !active || active.builtin;
  }

  function renderModels(): void {
    const state = hooks.getState();
    if (!state) return;
    if (!selectedModelId) selectedModelId = state.chat.model;
    const query = modelSearch.value.trim().toLowerCase();
    const onlyFree = freeOnly.checked;
    const providerModels = state.modelCatalog.filter((item) => item.provider === viewedProviderId);
    const filtered = providerModels.filter((item) => {
      if (onlyFree && !item.free) return false;
      if (query && !item.label.toLowerCase().includes(query) && !item.id.toLowerCase().includes(query)) return false;
      return true;
    });
    modelList.textContent = '';
    if (!filtered.length) {
      const empty = document.createElement('p');
      empty.className = 'model-empty';
      empty.textContent = providerModels.length ? 'No models match this filter.' : 'No models loaded for this provider yet.';
      modelList.append(empty);
    } else {
      const busy = hooks.isBusy();
      for (const item of filtered) {
        const option = document.createElement('button');
        option.type = 'button';
        option.className = item.free ? 'model-option model-option--free' : 'model-option';
        option.dataset.modelId = item.id;
        option.setAttribute('role', 'option');
        option.setAttribute('aria-selected', String(item.id === selectedModelId));
        option.disabled = busy;
        option.title = item.id;

        const pName = providerDisplayName(item.provider);
        const name = document.createElement('span');
        name.className = 'model-option-name';
        name.textContent = cleanModelLabel(item.label, pName);

        const badges = document.createElement('span');
        badges.className = 'model-badges';
        if (item.free) {
          const freeBadge = document.createElement('span');
          freeBadge.className = 'model-badge model-badge--free';
          freeBadge.textContent = 'FREE';
          badges.append(freeBadge);
        }

        option.append(name, badges);
        option.onclick = () => {
          selectedModelId = item.id;
          render();
          hooks.onModelSelected();
        };
        modelList.append(option);
      }
    }
    modelCount.textContent = `${filtered.length} / ${providerModels.length} models`;
    renderSelectedModels(selectedModelId || state.chat.model);
  }

  function render(): void {
    renderProviderCards();
    renderStatusPanel();
    renderModels();
  }

  function resetSelection(modelId: string): void {
    const state = hooks.getState();
    selectedModelId = modelId;
    viewedProviderId = providerOfModelId(modelId, state);
    modelSearch.value = '';
    freeOnly.checked = false;
    addProviderPanel.hidden = true;
    render();
  }

  async function manageKey(providerId: ProviderId, action: () => ReturnType<SettingsProviderService['replaceProviderKey']>): Promise<void> {
    const state = hooks.getState();
    if (!state || hooks.isBusy()) return;
    const label = providerDisplayName(providerId);
    hooks.setBusy(true);
    hooks.setNotice('');
    try {
      const result = await action();
      if (result.state) hooks.onStateChanged(result.state);
      else {
        const providerKeys = { ...state.providerKeys, [providerId]: result.status };
        hooks.onStateChanged({ ...state, nvidiaKey: providerKeys.nvidia ?? state.nvidiaKey, providerKeys });
      }
      hooks.setNotice(result.error ?? '');
    } catch {
      hooks.setNotice(`Could not update the ${label} API key.`);
    } finally {
      hooks.setBusy(false);
    }
  }

  async function testConnection(providerId: ProviderId): Promise<void> {
    const state = hooks.getState();
    if (!state || hooks.isBusy()) return;
    const label = providerDisplayName(providerId);
    hooks.setBusy(true);
    hooks.setNotice(`Testing ${label} connection and loading models...`);
    try {
      const result = await providersApi.testProvider(providerId);
      if (result.state) hooks.onStateChanged(result.state);
      hooks.setNotice(
        result.ok && result.status
          ? `${label} connected: ${result.status.total} models loaded (${result.status.freeCount} free).`
          : result.error ?? `Could not connect to ${label}.`,
      );
    } catch {
      hooks.setNotice(`Could not connect to ${label}.`);
    } finally {
      hooks.setBusy(false);
    }
  }

  async function addCustomProvider(): Promise<void> {
    if (!hooks.getState() || hooks.isBusy()) return;
    hooks.setBusy(true);
    hooks.setNotice('');
    try {
      const result = await providersApi.addProvider({
        presetId: addProviderPreset.value,
        name: addProviderName.value,
        baseUrl: addProviderUrl.value,
      });
      if (!result.ok || !result.state) {
        hooks.setNotice(result.error ?? 'Could not add the AI provider.');
        return;
      }
      if (result.provider) viewedProviderId = result.provider.id;
      addProviderPanel.hidden = true;
      hooks.onStateChanged(result.state);
      hooks.setNotice(
        result.provider
          ? `${result.provider.name} added. Click Enter API key to save your key and load models.`
          : 'Provider added.',
      );
    } catch {
      hooks.setNotice('Could not add the AI provider.');
    } finally {
      hooks.setBusy(false);
    }
  }

  freeOnly.onchange = () => renderModels();
  modelSearch.oninput = () => renderModels();
  toggleAddProvider.onclick = () => {
    addProviderPanel.hidden = !addProviderPanel.hidden;
    if (!addProviderPanel.hidden) {
      syncPresetOptions();
      applyPresetFields();
      addProviderName.focus();
    }
  };
  cancelAddProviderBtn.onclick = () => { addProviderPanel.hidden = true; };
  addProviderPreset.onchange = () => applyPresetFields();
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
    const state = hooks.getState();
    if (!state || hooks.isBusy()) return;
    const providerId = viewedProviderId;
    const label = providerDisplayName(providerId);
    hooks.setBusy(true);
    hooks.setNotice('');
    try {
      const result = await providersApi.removeProvider(providerId);
      if (result.state) {
        selectedModelId = result.state.chat.model;
        viewedProviderId = providerOfModelId(selectedModelId, result.state);
        hooks.onStateChanged(result.state);
        hooks.setNotice(`${label} removed.`);
      } else if (result.error) {
        hooks.setNotice(result.error);
      }
    } catch {
      hooks.setNotice(`Could not remove ${label}.`);
    } finally {
      hooks.setBusy(false);
    }
  };

  replaceProviderKeyBtn.onclick = () => void manageKey(viewedProviderId, () => providersApi.replaceProviderKey(viewedProviderId));
  testProviderKeyBtn.onclick = () => void testConnection(viewedProviderId);
  removeProviderKeyBtn.onclick = () => void manageKey(viewedProviderId, () => providersApi.removeProviderKey(viewedProviderId));

  return {
    render,
    resetSelection,
    selectedModel: () => selectedModelId,
    setSelectedModel: (modelId: string) => { selectedModelId = modelId; },
    controls: [
      modelSearch,
      freeOnly,
      toggleAddProvider,
      removeProviderBtn,
      addProviderPreset,
      addProviderName,
      addProviderUrl,
      saveProviderBtn,
      cancelAddProviderBtn,
      replaceProviderKeyBtn,
      testProviderKeyBtn,
      removeProviderKeyBtn,
    ],
  };
}
