import type { AgentProfileManifest } from '../../core/agent-profile.mjs';
import type { ChatService } from '../../core/adapter.mjs';
import { errorText, type StateHub } from '../../core/state-hub.mjs';
import type { DesktopState } from '../../../shared/contracts/desktop-api.cjs';
import type { ChatLibrary, ChatMode, ChatTarget } from '../../../shared/types/chat.cjs';
import type { AiModel } from '../../../shared/types/provider.cjs';
import { sendShortcut } from '../../shell/desktop-ux.mjs';
import { cleanModelLabel, providerOfModelId, resolveProviderHealth } from '../settings/provider-settings.mjs';
import type { ActiveChat } from './chat-runner.mjs';

export interface ChatComposerApi {
  inputValue: () => string;
  setInputValue: (value: string) => void;
  focusInput: () => void;
  composerHasFocus: () => boolean;
  setNotice: (text: string) => void;
  onDraftEdit: () => void;
  flushDrafts: () => Promise<void>;
  hasPendingDraft: (chatId: string) => boolean;
  pendingDraftText: (chatId: string) => string | undefined;
  renderControls: () => void;
  dispose: () => void;
}

const modeLabels: Record<ChatMode, string> = {
  demo: 'Demo',
  chat: 'AI Chat',
  inspect: 'Inspect Workspace',
  coding: 'Coding Agent',
};

function displayedChatModel(state: DesktopState, mode: ChatMode, activeRun?: ActiveChat, ownRun = false): string {
  return ownRun && activeRun?.model
    ? activeRun.model
    : mode === 'inspect' || mode === 'coding'
      ? state.configuration.workspaceModel
      : state.chat.model;
}

export function setupChatComposer(
  container: HTMLElement,
  chatApi: ChatService,
  hub: StateHub,
  profile: AgentProfileManifest,
  hooks: {
    getActiveRun: () => ActiveChat | undefined;
    isSettingsBusy: () => boolean;
    onSend: (content: string) => Promise<void>;
    onStop: () => Promise<void>;
    onModeChange: (mode: ChatMode) => void;
    scope: () => ChatTarget | undefined;
  },
): ChatComposerApi {
  const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id)! as T;
  const composer = container.querySelector<HTMLFormElement>('#composer')!;
  const messageInput = el<HTMLTextAreaElement>('message-input');
  const sendMessage = el<HTMLButtonElement>('send-message');
  const stopGeneration = el<HTMLButtonElement>('stop-generation');
  const clearInput = el<HTMLButtonElement>('clear-input');
  const chatNotice = el('chat-notice');
  const modePicker = el<HTMLSelectElement>('chat-run-mode');
  const modelPicker = el<HTMLButtonElement>('model-picker');
  const activeModelDot = el('active-model-dot');
  const activeProviderLabel = el('active-provider-label');
  const activeModelLabel = el('active-model');
  const chatModelPopover = el<HTMLElement>('chat-model-popover');
  const chatPopoverProvider = el('chat-popover-provider');
  const chatPopoverSettings = el<HTMLButtonElement>('chat-popover-settings');
  const chatModelSearch = el<HTMLInputElement>('chat-model-search');
  const chatModelFreeOnly = el<HTMLInputElement>('chat-model-free-only');
  const chatPopoverList = el('chat-popover-list');
  const modelPickerWrap = modelPicker.closest<HTMLElement>('.model-picker-wrap')!;

  const pendingDrafts = new Map<string, { target: ChatTarget; text: string }>();
  let draftTimer: number | undefined;
  let draftWrite: Promise<void> = Promise.resolve();

  for (const option of modePicker.options) {
    const mapped = option.value === 'chat' ? 'chat' : (option.value as ChatMode);
    if (!profile.chatModes.includes(mapped)) option.hidden = true;
  }

  function closePopover(): void {
    if (chatModelPopover.hidden) return;
    chatModelPopover.hidden = true;
    modelPicker.setAttribute('aria-expanded', 'false');
  }

  function renderPopover(): void {
    const state = hub.desktopState();
    const current = hub.library()?.current;
    if (!state || !current || current.mode === 'demo') {
      closePopover();
      return;
    }
    const activeModel = displayedChatModel(state, current.mode);
    const providerId = providerOfModelId(activeModel, state);
    const providerName = state.providers.find((p) => p.id === providerId)?.name ?? providerId;
    const providerModels = state.modelCatalog.filter((item) => item.provider === providerId);
    const query = chatModelSearch.value.trim().toLowerCase();
    const freeOnly = chatModelFreeOnly.checked;
    const filtered = providerModels.filter((item) => {
      if (freeOnly && !item.free) return false;
      if (query && !item.label.toLowerCase().includes(query) && !item.id.toLowerCase().includes(query)) return false;
      return true;
    });

    chatPopoverProvider.textContent = filtered.length === providerModels.length
      ? `${providerName} · ${providerModels.length} models`
      : `${providerName} · ${filtered.length} / ${providerModels.length}`;

    chatPopoverList.textContent = '';
    if (!filtered.length) {
      const emptyMsg = document.createElement('p');
      emptyMsg.className = 'model-empty';
      emptyMsg.textContent = 'No models match this filter.';
      chatPopoverList.append(emptyMsg);
      return;
    }

    for (const item of filtered) {
      const option = document.createElement('button');
      option.type = 'button';
      option.className = item.free ? 'model-option model-option--free' : 'model-option';
      option.setAttribute('role', 'option');
      option.setAttribute('aria-selected', String(item.id === activeModel));
      option.title = item.id;

      const name = document.createElement('span');
      name.className = 'model-option-name';
      name.textContent = cleanModelLabel(item.label, providerName);

      const badges = document.createElement('span');
      badges.className = 'model-badges';
      if (item.free) {
        const freeBadge = document.createElement('span');
        freeBadge.className = 'model-badge model-badge--free';
        freeBadge.textContent = 'FREE';
        badges.append(freeBadge);
      }
      option.append(name, badges);
      option.onclick = async () => {
        closePopover();
        try {
          hub.setDesktopState(await chatApi.selectModel(item.id as AiModel));
        } catch (error) {
          chatNotice.textContent = errorText(error);
        }
      };
      chatPopoverList.append(option);
    }
  }

  function openPopover(): void {
    if (!hub.desktopState() || modelPicker.disabled) return;
    chatModelSearch.value = '';
    chatModelFreeOnly.checked = false;
    chatModelPopover.hidden = false;
    modelPicker.setAttribute('aria-expanded', 'true');
    renderPopover();
    chatModelSearch.focus();
  }

  function renderControls(): void {
    const activeRun = hooks.getActiveRun();
    const generating = Boolean(activeRun);
    const lib: ChatLibrary | undefined = hub.library();
    const current = lib?.current;
    const ownRun = Boolean(current && activeRun && current.id === activeRun.chatId && generating);
    const state = hub.desktopState();
    const choosing = hub.isChoosingWorkspace();

    sendMessage.disabled = !current || generating || choosing || (!messageInput.value.trim() && !current.attachments.length);
    sendMessage.hidden = generating;
    stopGeneration.hidden = !generating;
    if (activeRun) {
      const title = lib?.chats.find(({ id }) => id === activeRun.chatId)?.title;
      stopGeneration.title = ownRun || !title ? 'Stop generation' : 'Stop generation in ' + title;
      stopGeneration.setAttribute('aria-label', stopGeneration.title);
    }
    stopGeneration.disabled = Boolean(activeRun?.stopping);
    modePicker.disabled = !current || ownRun;
    for (const item of modePicker.options) {
      item.disabled = item.value === 'inspect' && state?.workspace.status !== 'ready';
    }
    messageInput.readOnly = !current || Boolean(ownRun && activeRun?.request.action === 'send' && !activeRun.accepted);
    clearInput.disabled = messageInput.readOnly || !messageInput.value;
    el<HTMLButtonElement>('attach-files').disabled = !current || ownRun;
    if (!current) return;

    const rawMode = ownRun && activeRun ? activeRun.mode : current.mode;
    const mode = profile.chatModes.includes(rawMode) ? rawMode : (profile.chatModes.includes('chat') ? 'chat' : (profile.chatModes[0] ?? 'demo'));
    modePicker.value = mode;
    el('chat-title').textContent = current.title;
    el('chat-mode-badge').textContent = modeLabels[mode];
    el('status-mode').textContent = modeLabels[mode];
    el('chat-empty-hint').textContent = mode === 'demo'
      ? 'Demo replies are generated locally.'
      : 'Send a message to the selected AI model.';

    const locked = Boolean(ownRun || activeRun || !state || mode === 'demo');
    modelPicker.disabled = locked;
    if (locked) closePopover();
    if (!state || mode === 'demo') {
      activeModelDot.dataset.status = 'idle';
      activeProviderLabel.hidden = true;
      activeProviderLabel.textContent = '';
      activeModelLabel.textContent = 'Demo';
    } else {
      const model = displayedChatModel(state, mode, activeRun, ownRun);
      const providerId = providerOfModelId(model, state);
      const providerName = state.providers.find((p) => p.id === providerId)?.name ?? providerId;
      const keySaved = Boolean(state.providerKeys?.[providerId]?.saved);
      const health = resolveProviderHealth(state, providerId);
      activeModelDot.dataset.status = keySaved ? health.status : 'idle';
      activeProviderLabel.hidden = false;
      activeProviderLabel.textContent = providerName;
      activeModelLabel.textContent = cleanModelLabel(state.configuration.modelLabels[model] ?? model, providerName);
      if (!chatModelPopover.hidden) renderPopover();
    }
  }

  function flushDrafts(): Promise<void> {
    window.clearTimeout(draftTimer);
    draftWrite = draftWrite.catch(() => undefined).then(async () => {
      for (const [id, draft] of pendingDrafts) {
        pendingDrafts.delete(id);
        try {
          await chatApi.chatLibrary({ type: 'draft', ...draft.target, text: draft.text });
        } catch (error) {
          pendingDrafts.set(id, pendingDrafts.get(id) ?? draft);
          chatNotice.textContent = errorText(error);
          throw error;
        }
      }
    });
    return draftWrite;
  }

  function onDraftEdit(): void {
    const target = hooks.scope();
    if (!target) return;
    pendingDrafts.set(target.chatId, { target, text: messageInput.value });
    window.clearTimeout(draftTimer);
    draftTimer = window.setTimeout(() => { void flushDrafts().catch(() => undefined); }, 350);
    renderControls();
  }

  const stopFlushListener = chatApi.onFlushDraft(flushDrafts);

  clearInput.onclick = () => {
    messageInput.value = '';
    onDraftEdit();
    messageInput.focus({ preventScroll: true });
    void flushDrafts().catch(() => undefined);
  };
  modePicker.onchange = () => hooks.onModeChange(modePicker.value as ChatMode);
  modelPicker.onclick = () => {
    if (chatModelPopover.hidden) openPopover();
    else closePopover();
  };
  chatPopoverSettings.onclick = () => {
    closePopover();
    hub.requestSettings('settings-providers');
  };
  chatModelSearch.oninput = () => renderPopover();
  chatModelFreeOnly.onchange = () => renderPopover();
  stopGeneration.onclick = () => void hooks.onStop();

  const onPointerDown = (event: PointerEvent) => {
    if (!chatModelPopover.hidden && event.target instanceof Node && !modelPickerWrap.contains(event.target)) {
      closePopover();
    }
  };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key === 'Escape' && !chatModelPopover.hidden) {
      event.preventDefault();
      closePopover();
      modelPicker.focus();
    }
  };
  const onInputKeyDown = (event: KeyboardEvent) => {
    const sendWithEnter = hub.desktopState()?.settings.sendWithEnter ?? true;
    if (!sendShortcut(event, sendWithEnter)) return;
    event.preventDefault();
    if (!sendMessage.disabled) composer.requestSubmit(sendMessage);
  };
  const onSubmit = (event: SubmitEvent) => {
    event.preventDefault();
    if (!sendMessage.disabled) void hooks.onSend(messageInput.value);
  };

  document.addEventListener('pointerdown', onPointerDown);
  document.addEventListener('keydown', onKeyDown);
  messageInput.addEventListener('input', onDraftEdit);
  messageInput.addEventListener('keydown', onInputKeyDown);
  composer.addEventListener('submit', onSubmit);

  return {
    inputValue: () => messageInput.value,
    setInputValue: (value) => { messageInput.value = value; },
    focusInput: () => messageInput.focus({ preventScroll: true }),
    composerHasFocus: () => composer.contains(document.activeElement) || document.activeElement === document.body,
    setNotice: (text) => { chatNotice.textContent = text; },
    onDraftEdit,
    flushDrafts,
    hasPendingDraft: (chatId) => pendingDrafts.has(chatId),
    pendingDraftText: (chatId) => pendingDrafts.get(chatId)?.text,
    renderControls,
    dispose() {
      stopFlushListener();
      window.clearTimeout(draftTimer);
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown);
      messageInput.removeEventListener('input', onDraftEdit);
      messageInput.removeEventListener('keydown', onInputKeyDown);
      composer.removeEventListener('submit', onSubmit);
    },
  };
}
