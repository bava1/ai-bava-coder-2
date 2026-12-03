import type { FeatureModule } from '../../core/module-contract.mjs';
import { errorText } from '../../core/state-hub.mjs';
import type { WorkspaceService } from '../../core/adapter.mjs';
import type { DesktopState } from '../../../shared/contracts/desktop-api.cjs';
import type { ChatIdentity, ChatLibrary, ChatTarget } from '../../../shared/types/chat.cjs';
import { showMenu } from '../../ui/popup-menu.mjs';
import type { AgentActivityApi } from '../activity/agent-activity.mjs';
import type { ExplorerApi } from '../explorer/project-explorer.mjs';
import type { CodingReviewApi } from '../review/coding-review.mjs';
import type { SettingsCenterApi } from '../settings/settings-center.mjs';
import { setupChatComposer, type ChatComposerApi } from './chat-composer.mjs';
import { setupChatFeed, type ChatFeedApi } from './chat-feed.mjs';
import { setupLibraryUi } from './chat-library.mjs';
import { setupChatRunner, type ChatRunnerApi } from './chat-runner.mjs';
import { setupChatUx } from './chat-ux.mjs';

export interface ChatModuleApi {
  refreshDesktopState: () => Promise<void>;
}

/**
 * Center chat feature module coordinating workspace selection, library state, composer, feed, and live runs.
 */
export function createChatModule(deps: {
  getActivity: () => AgentActivityApi | undefined;
  getExplorer?: () => ExplorerApi | undefined;
  getReview: () => CodingReviewApi | undefined;
  getSettings: () => SettingsCenterApi | undefined;
  setShellStatus: (status: string, warning?: boolean) => void;
}): FeatureModule<ChatModuleApi> {
  return {
    id: 'chat',
    slot: 'center-chat',
    mount({ container, adapter, hub, profile }) {
      const el = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id)! as T;
      const workspaceButton = el<HTMLButtonElement>('open-folder');
      const workspacePicker = el<HTMLButtonElement>('workspace-picker');
      const workspaceNotice = el('workspace-notice');
      const messagesEl = el('messages');

      let stateRevision = 0;
      let libraryRevision = 0;
      let pendingWorkspaceKey: string | null | undefined;
      let runner!: ChatRunnerApi;
      let composer!: ChatComposerApi;
      let feed!: ChatFeedApi;

      const isVisible = (identity: ChatIdentity): boolean => {
        const lib = hub.library();
        return Boolean(lib && identity.workspaceId === lib.workspaceId && identity.chatId === lib.current.id);
      };
      const scope = (): ChatTarget | undefined => {
        const chat = hub.library()?.current;
        return chat && { workspaceId: chat.workspaceId, chatId: chat.id };
      };
      hub.setVisibleCheck(isVisible);

      const chatUx = setupChatUx(adapter.chat, messagesEl, (text) => composer.setNotice(text));
      const libraryUi = setupLibraryUi(adapter.chat, {
        get: () => hub.library(),
        apply: applyLibrary,
        flush: () => composer.flushDrafts(),
        notice: (text) => composer.setNotice(text),
        revealMessage: (id) => feed.revealMessage(id),
      });

      feed = setupChatFeed(adapter.chat, adapter.approval, hub, chatUx, {
        getActiveRun: () => runner?.activeRun(),
        isVisible,
        scope,
        getInputValue: () => composer.inputValue(),
        setInputWithDraft: (text) => {
          composer.setInputValue(text);
          composer.onDraftEdit();
        },
        focusInput: () => composer.focusInput(),
        setNotice: (text) => composer.setNotice(text),
        onGenerate: (req) => runner.generate(req),
        onSelectSourceChat: (chatId) => libraryUi.run({ type: 'select' }, { chatId, flush: true }),
        renderAttachments: (box, attachments) => libraryUi.attachments(box, attachments),
      });

      composer = setupChatComposer(container, adapter.chat, hub, profile, {
        getActiveRun: () => runner?.activeRun(),
        isSettingsBusy: () => Boolean(deps.getSettings()?.busy()),
        onSend: (content) => runner.generate({ action: 'send', content }),
        onStop: () => runner.stop(),
        onModeChange: (mode) => void libraryUi.run({ type: 'mode', mode }, { flush: true }),
        scope,
      });

      runner = setupChatRunner(adapter.chat, hub, chatUx, {
        composer,
        feed,
        getActivity: deps.getActivity,
        getExplorer: deps.getExplorer,
        getReview: deps.getReview,
        scope,
        isVisible,
        applyLibrary,
      });

      function rememberCurrentView(): void {
        const id = hub.library()?.current.id;
        if (!id) return;
        feed.rememberScroll(id);
        deps.getActivity()?.rememberFor(id);
      }

      function applyLibrary(value: ChatLibrary, focus = false, preserveDraft = false): void {
        const currentLib = hub.library();
        const switched = value.current.id !== currentLib?.current.id;
        if (switched) {
          rememberCurrentView();
          feed.resetOlderTurns();
          composer.setNotice('');
        }
        hub.setLibrary(value);
        feed.reportApprovalDisplay();
        if (switched || (!preserveDraft && !composer.hasPendingDraft(value.current.id) && composer.inputValue() !== value.current.draft)) {
          composer.setInputValue(composer.pendingDraftText(value.current.id) ?? value.current.draft);
        }
        if (switched) {
          deps.getActivity()?.restoreFor(value.current.id, runner.activeRun()?.chatId === value.current.id);
          deps.getReview()?.show(value.current.id);
        }
        if (value.warning) composer.setNotice(value.warning);
        if (feed.hasOlderTurns() && !value.current.turns.length) feed.resetOlderTurns();
        feed.renderMessages(switched);
        libraryUi.render();
        if (focus) composer.focusInput();
        composer.renderControls();
      }

      async function loadLibrary(focus = false): Promise<void> {
        const revision = ++libraryRevision;
        try {
          const loaded = await adapter.chat.chatLibrary({ type: 'load' }) as ChatLibrary;
          if (revision === libraryRevision) applyLibrary(loaded, focus);
        } catch (error) {
          if (revision === libraryRevision) composer.setNotice(errorText(error));
        }
      }

      let pendingFocus = false;
      function commitDesktopState(state: DesktopState, focusChat = false): void {
        stateRevision++;
        pendingFocus = focusChat;
        try {
          hub.setDesktopState(state);
        } finally {
          pendingFocus = false;
        }
      }

      function syncDesktop(state: DesktopState): void {
        const wsKey = state.workspace.status === 'empty' ? null : state.workspace.path;
        const workspaceChanged = pendingWorkspaceKey !== undefined && pendingWorkspaceKey !== wsKey;
        const firstLoad = !hub.library();
        pendingWorkspaceKey = wsKey;

        if (workspaceChanged) {
          rememberCurrentView();
          hub.setLibrary(undefined);
          feed.clearForWorkspaceSwitch();
          composer.setInputValue('');
          composer.setNotice('');
          deps.getActivity()?.clearView();
        }
        if (workspaceChanged || firstLoad || pendingFocus) {
          void loadLibrary(pendingFocus || (firstLoad && document.activeElement === document.body));
        }

        const generating = Boolean(runner.activeRun());
        const choosing = hub.isChoosingWorkspace();
        workspaceButton.disabled = generating || choosing;
        workspacePicker.disabled = generating || choosing;

        composer.renderControls();
        const details = state.workspace.status === 'empty' ? undefined : state.workspace;
        el('workspace-name').textContent = details?.name ?? 'General Chats';
        const pathLabel = el('workspace-path');
        pathLabel.textContent = details?.path ?? '';
        pathLabel.title = details?.path ?? '';
        pathLabel.hidden = !details;
        el('status-workspace').textContent = details?.name ?? 'No Workspace';
        el('status-workspace').title = details?.path ?? '';

        const workspaceWarning = state.workspace.status === 'unavailable'
          ? 'This folder is unavailable. Choose another folder.'
          : '';
        workspaceNotice.textContent = [workspaceWarning, state.storageWarning].filter(Boolean).join(' ');
      }

      async function refreshDesktopState(): Promise<void> {
        if (hub.isChoosingWorkspace() || deps.getSettings()?.busy()) return;
        const revision = ++stateRevision;
        try {
          const state = await adapter.workspace.getState();
          if (revision === stateRevision && !deps.getSettings()?.busy()) commitDesktopState(state);
        } catch (error) {
          console.error('Could not read desktop state:', error);
          if (revision === stateRevision) deps.setShellStatus('Desktop connection unavailable', true);
        }
      }

      async function changeWorkspace(change: () => ReturnType<WorkspaceService['selectWorkspace']>): Promise<void> {
        if (hub.isChoosingWorkspace() || runner.activeRun()) return;
        const prev = hub.desktopState()?.workspace;
        hub.setChoosingWorkspace(true);
        stateRevision++;
        workspaceButton.disabled = true;
        workspacePicker.disabled = true;
        try {
          await composer.flushDrafts();
          const result = await change();
          if (result.outcome === 'selected') {
            const ws = result.state.workspace;
            const changed = !prev || ws.status !== prev.status ||
              (ws.status !== 'empty' && (prev.status === 'empty' || ws.path !== prev.path));
            commitDesktopState(result.state, changed);
          }
        } catch (error) {
          console.error('Could not open Workspace:', error);
          deps.setShellStatus('Workspace error', true);
          workspaceNotice.textContent = errorText(error);
        } finally {
          hub.setChoosingWorkspace(false);
          composer.renderControls();
          const running = Boolean(runner.activeRun());
          workspaceButton.disabled = running;
          workspacePicker.disabled = running;
        }
      }

      const onOpenFolder = () => void changeWorkspace(() => adapter.workspace.selectWorkspace());
      const onWorkspacePicker = () => {
        const state = hub.desktopState();
        if (!state || hub.isChoosingWorkspace() || runner.activeRun()) return;
        const recent = state.recentWorkspaces;
        const active = state.workspace.status === 'ready' ? state.workspace.path : null;
        showMenu(workspacePicker, [
          ...recent.map(({ name, path }) => ({
            label: name,
            title: path,
            disabled: active === path,
            action: () => void changeWorkspace(() => adapter.workspace.switchWorkspace(path)),
          })),
          {
            label: 'General Chats',
            disabled: state.workspace.status === 'empty',
            action: () => void changeWorkspace(() => adapter.workspace.switchWorkspace(null)),
          },
          { label: 'Open Folder…', action: () => void changeWorkspace(() => adapter.workspace.selectWorkspace()) },
          ...(recent.length ? [{
            label: 'Remove from Recent',
            children: recent.map(({ name, path }) => ({
              label: name,
              title: path,
              action: () => void changeWorkspace(() => adapter.workspace.forgetWorkspace(path)),
            })),
          }] : []),
        ], 'Switch Workspace');
      };

      workspaceButton.addEventListener('click', onOpenFolder);
      workspacePicker.addEventListener('click', onWorkspacePicker);

      const stopNotice = hub.onNotice((text) => composer.setNotice(text));
      const stopDesktop = hub.subscribe('desktop', syncDesktop);
      const stopRun = hub.subscribe('run', () => composer.renderControls());
      const stopLibraryApplied = hub.onLibraryApplied((view) => {
        if (view.workspaceId === hub.library()?.workspaceId) applyLibrary(view, false, true);
      });
      const stopWorkspaceDrop = adapter.workspace.onWorkspaceDropped((result) => {
        if (result?.outcome === 'selected') commitDesktopState(result.state, true);
        else if (result === null) workspaceNotice.textContent = 'Drop a local NTFS folder on Workspace.';
      }, () => composer.flushDrafts());
      const stopApprovalActivity = adapter.shell.onApprovalActivity((entry, identity) => {
        const activity = deps.getActivity();
        if (!identity || isVisible(identity)) activity?.add('Approval', entry);
        else activity?.addBackground(identity.chatId, 'Approval', entry);
        void refreshDesktopState();
      });
      const stopHealth = adapter.shell.onProviderHealthChanged((state) => {
        if (!deps.getSettings()?.busy() && !hub.isChoosingWorkspace()) commitDesktopState(state);
      });
      const onWindowFocus = () => void refreshDesktopState();
      window.addEventListener('focus', onWindowFocus);

      composer.renderControls();
      void refreshDesktopState();

      return {
        api: { refreshDesktopState },
        dispose() {
          stopNotice();
          stopDesktop();
          stopRun();
          stopLibraryApplied();
          stopWorkspaceDrop();
          stopApprovalActivity();
          stopHealth();
          window.removeEventListener('focus', onWindowFocus);
          workspaceButton.removeEventListener('click', onOpenFolder);
          workspacePicker.removeEventListener('click', onWorkspacePicker);
          runner.dispose();
          composer.dispose();
          feed.dispose();
        },
      };
    },
  };
}
