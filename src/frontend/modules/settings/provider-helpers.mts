import type { SettingsProviderService } from '../../core/adapter.mjs';
import type { DesktopState, ProviderHealth, ProviderHealthState } from '../../../shared/contracts/desktop-api.cjs';
import type { ProviderId } from '../../../shared/types/provider.cjs';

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

export function healthLabel(status: ProviderHealthState, keySaved: boolean): string {
  if (!keySaved) return 'No API key';
  if (status === 'connected') return 'Ready';
  if (status === 'checking') return 'Checking…';
  if (status === 'error') return 'Error';
  return 'Key saved';
}

export function setupAddProviderPanel(
  form: HTMLFormElement,
  providersApi: SettingsProviderService,
  hooks: {
    getState: () => DesktopState | undefined;
    isBusy: () => boolean;
    setBusy: (busy: boolean) => void;
    setNotice: (text: string) => void;
    onAdded: (providerId: ProviderId | undefined, state: DesktopState) => void;
  },
) {
  const input = <T extends HTMLElement>(id: string) => form.querySelector<T>('#' + id)!;
  const toggleBtn = input<HTMLButtonElement>('toggle-add-provider');
  const panel = input<HTMLElement>('add-provider-panel');
  const presetSelect = input<HTMLSelectElement>('add-provider-preset');
  const nameInput = input<HTMLInputElement>('add-provider-name');
  const urlInput = input<HTMLInputElement>('add-provider-url');
  const saveBtn = input<HTMLButtonElement>('save-provider');
  const cancelBtn = input<HTMLButtonElement>('cancel-add-provider');
  let presetsInitialized = false;

  function applyPresetFields(): void {
    const state = hooks.getState();
    if (!state) return;
    const preset = state.configuration.providerPresets.find((item) => item.id === presetSelect.value);
    nameInput.value = preset ? preset.name : '';
    urlInput.value = preset ? preset.baseUrl : '';
  }

  function syncPresets(): void {
    const state = hooks.getState();
    if (!state || presetsInitialized) return;
    presetsInitialized = true;
    presetSelect.textContent = '';
    for (const preset of state.configuration.providerPresets) {
      const opt = document.createElement('option');
      opt.value = preset.id;
      opt.textContent = preset.name;
      presetSelect.append(opt);
    }
    const customOpt = document.createElement('option');
    customOpt.value = 'custom';
    customOpt.textContent = 'Custom (OpenAI-compatible HTTPS / localhost HTTP)';
    presetSelect.append(customOpt);
    applyPresetFields();
  }

  async function submitProvider(): Promise<void> {
    if (!hooks.getState() || hooks.isBusy()) return;
    hooks.setBusy(true);
    hooks.setNotice('');
    try {
      const result = await providersApi.addProvider({
        presetId: presetSelect.value,
        name: nameInput.value,
        baseUrl: urlInput.value,
      });
      if (!result.ok || !result.state) {
        hooks.setNotice(result.error ?? 'Could not add the AI provider.');
        return;
      }
      panel.hidden = true;
      hooks.onAdded(result.provider?.id, result.state);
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

  toggleBtn.onclick = () => {
    panel.hidden = !panel.hidden;
    if (!panel.hidden) {
      syncPresets();
      applyPresetFields();
      nameInput.focus();
    }
  };
  cancelBtn.onclick = () => { panel.hidden = true; };
  presetSelect.onchange = () => applyPresetFields();
  for (const field of [nameInput, urlInput]) {
    field.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        void submitProvider();
      }
    });
  }
  saveBtn.onclick = () => void submitProvider();

  return {
    syncPresets,
    hide: () => { panel.hidden = true; },
    controls: [toggleBtn, presetSelect, nameInput, urlInput, saveBtn, cancelBtn],
  };
}
