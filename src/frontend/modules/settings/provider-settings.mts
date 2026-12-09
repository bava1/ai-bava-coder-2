import type { SettingsProviderService } from '../../core/adapter.mjs';
import type { DesktopState, NvidiaKeyStatus, ProviderHealthState, ProviderLimitsResult } from '../../../shared/contracts/desktop-api.cjs';
import type { AiModel, ProviderId } from '../../../shared/types/provider.cjs';
import {
  cleanModelLabel,
  healthLabel,
  providerOfModelId,
  resolveProviderHealth,
  setupAddProviderPanel,
} from './provider-helpers.mjs';

export { cleanModelLabel, providerOfModelId, resolveProviderHealth };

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
  const refreshModelsBtn = input<HTMLButtonElement>('refresh-provider-models');
  const modelList = input<HTMLElement>('model-list');
  const providerStatusDot = input('provider-status-dot');
  const selectedProviderTitle = input('selected-provider-title');
  const selectedProviderBadge = input('selected-provider-badge');
  const selectedProviderUrl = input<HTMLElement>('selected-provider-url');
  const providerKeyStatus = input<HTMLElement>('provider-key-status');
  const replaceProviderKeyBtn = input<HTMLButtonElement>('replace-provider-key');
  const testProviderKeyBtn = input<HTMLButtonElement>('test-provider-key');
  const removeProviderKeyBtn = input<HTMLButtonElement>('remove-provider-key');
  const removeProviderBtn = input<HTMLButtonElement>('remove-provider');
  const limitsProviderSelect = input<HTMLSelectElement>('provider-limits-select');
  const checkProviderLimitsBtn = input<HTMLButtonElement>('check-provider-limits');
  const providerLimitsResult = input<HTMLElement>('provider-limits-result');

  let viewedProviderId: ProviderId = 'nvidia';
  let selectedModelId = '';
  let lastLimitsResult: ProviderLimitsResult | undefined;
  let checkingLimits = false;

  const addPanel = setupAddProviderPanel(form, providersApi, {
    getState: hooks.getState,
    isBusy: hooks.isBusy,
    setBusy: hooks.setBusy,
    setNotice: hooks.setNotice,
    onAdded: (providerId, next) => {
      if (providerId) viewedProviderId = providerId;
      hooks.onStateChanged(next);
    },
  });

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
    addPanel.syncPresets();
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
    refreshModelsBtn.disabled = testProviderKeyBtn.disabled;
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

  function renderLimitsPanel(): void {
    const state = hooks.getState();
    const list = state?.providers ?? [];
    const previous = limitsProviderSelect.value;
    limitsProviderSelect.textContent = '';
    for (const provider of list) {
      const option = document.createElement('option');
      option.value = provider.id;
      option.textContent = provider.name;
      limitsProviderSelect.append(option);
    }
    if (list.some((p) => p.id === previous)) limitsProviderSelect.value = previous;
    else if (list.some((p) => p.id === 'openrouter')) limitsProviderSelect.value = 'openrouter';
    else if (list.some((p) => p.id === viewedProviderId)) limitsProviderSelect.value = viewedProviderId;

    const targetId = limitsProviderSelect.value;
    limitsProviderSelect.disabled = hooks.isBusy() || checkingLimits || !list.length;
    checkProviderLimitsBtn.disabled = hooks.isBusy() || checkingLimits || !targetId;

    providerLimitsResult.textContent = '';
    delete providerLimitsResult.dataset.tone;

    if (checkingLimits) {
      providerLimitsResult.textContent = `Checking limits for ${providerDisplayName(targetId)}...`;
      return;
    }
    if (!lastLimitsResult || lastLimitsResult.providerId !== targetId) {
      providerLimitsResult.textContent = 'Select a provider and click Check Limits to view available quota data.';
      return;
    }
    if (!lastLimitsResult.ok) {
      providerLimitsResult.dataset.tone = 'error';
      providerLimitsResult.textContent = lastLimitsResult.error ?? `Could not check ${lastLimitsResult.providerName} limits.`;
      return;
    }
    if (!lastLimitsResult.supported) {
      providerLimitsResult.textContent = lastLimitsResult.summary ?? `${lastLimitsResult.providerName} does not provide an API for checking limits.`;
      return;
    }
    if (lastLimitsResult.details?.length) {
      const dl = document.createElement('dl');
      dl.className = 'provider-limits-list';
      for (const item of lastLimitsResult.details) {
        const row = document.createElement('div');
        const dt = document.createElement('dt');
        dt.textContent = item.label;
        const dd = document.createElement('dd');
        dd.textContent = item.value;
        row.append(dt, dd);
        dl.append(row);
      }
      providerLimitsResult.append(dl);
      return;
    }
    providerLimitsResult.textContent = lastLimitsResult.summary ?? `${lastLimitsResult.providerName} limits loaded.`;
  }

  function render(): void {
    renderProviderCards();
    renderStatusPanel();
    renderModels();
    renderLimitsPanel();
  }

  function resetSelection(modelId: string): void {
    const state = hooks.getState();
    selectedModelId = modelId;
    viewedProviderId = providerOfModelId(modelId, state);
    modelSearch.value = '';
    freeOnly.checked = false;
    addPanel.hide();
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

  freeOnly.onchange = () => renderModels();
  modelSearch.oninput = () => renderModels();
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
  refreshModelsBtn.onclick = () => void testConnection(viewedProviderId);
  removeProviderKeyBtn.onclick = () => void manageKey(viewedProviderId, () => providersApi.removeProviderKey(viewedProviderId));
  limitsProviderSelect.onchange = () => {
    if (lastLimitsResult && lastLimitsResult.providerId !== limitsProviderSelect.value) lastLimitsResult = undefined;
    renderLimitsPanel();
  };
  checkProviderLimitsBtn.onclick = async () => {
    const targetId = limitsProviderSelect.value;
    if (!targetId || hooks.isBusy() || checkingLimits) return;
    checkingLimits = true;
    renderLimitsPanel();
    try {
      lastLimitsResult = await providersApi.checkProviderLimits(targetId);
    } catch {
      lastLimitsResult = {
        ok: false,
        supported: true,
        providerId: targetId,
        providerName: providerDisplayName(targetId),
        error: `Could not check ${providerDisplayName(targetId)} limits.`,
      };
    } finally {
      checkingLimits = false;
      renderLimitsPanel();
    }
  };

  return {
    render,
    resetSelection,
    selectedModel: () => selectedModelId,
    setSelectedModel: (modelId: string) => { selectedModelId = modelId; },
    controls: [
      modelSearch,
      freeOnly,
      removeProviderBtn,
      ...addPanel.controls,
      replaceProviderKeyBtn,
      testProviderKeyBtn,
      refreshModelsBtn,
      removeProviderKeyBtn,
      limitsProviderSelect,
      checkProviderLimitsBtn,
    ],
  };
}
