import type { ChatService } from '../../core/adapter.mjs';
import { errorText, type StateHub } from '../../core/state-hub.mjs';
import type { ExecutionPhase } from '../../../shared/contracts/desktop-api.cjs';
import type { ChatAttempt, ChatIdentity, ChatLibrary, ChatMode, ChatTarget, ChatTurnRecord, ProjectChatRequest } from '../../../shared/types/chat.cjs';
import type { AgentActivityApi } from '../activity/agent-activity.mjs';
import type { ExplorerApi } from '../explorer/project-explorer.mjs';
import type { CodingReviewApi } from '../review/coding-review.mjs';
import type { ChatComposerApi } from './chat-composer.mjs';
import type { ChatFeedApi } from './chat-feed.mjs';
import type { setupChatUx } from './chat-ux.mjs';

export type NewRequest =
  | { action: 'send'; content: string }
  | { action: 'retry' | 'regenerate' | 'rerun'; turnId: string; attemptId: string };

export interface ActiveChat extends ChatIdentity {
  request: NewRequest;
  mode: ChatMode;
  model?: ChatAttempt['model'];
  text: string;
  stopping: boolean;
  accepted: boolean;
  body?: HTMLElement;
  phase?: ExecutionPhase;
}

export interface ChatRunnerApi {
  activeRun: () => ActiveChat | undefined;
  generate: (request: NewRequest) => Promise<void>;
  stop: () => Promise<void>;
  dispose: () => void;
}

export function setupChatRunner(
  chatApi: ChatService,
  hub: StateHub,
  chatUx: ReturnType<typeof setupChatUx>,
  deps: {
    composer: ChatComposerApi;
    feed: ChatFeedApi;
    getActivity: () => AgentActivityApi | undefined;
    getExplorer?: () => ExplorerApi | undefined;
    getReview: () => CodingReviewApi | undefined;
    scope: () => ChatTarget | undefined;
    isVisible: (identity: ChatIdentity) => boolean;
    applyLibrary: (value: ChatLibrary, focus?: boolean, preserveDraft?: boolean) => void;
  },
): ChatRunnerApi {
  let activeChat: ActiveChat | undefined;

  async function generate(request: NewRequest): Promise<void> {
    const target = deps.scope();
    const library = hub.library();
    const state = hub.desktopState();
    if (!target || !library || activeChat || hub.isChoosingWorkspace() || !state) return;

    if (request.action === 'send' && new TextEncoder().encode(request.content).byteLength > 128 * 1024) {
      deps.composer.setNotice('This message exceeds the 128 KiB request limit. Your draft is intact. Use a text attachment and select a part.');
      return;
    }

    const original = request.action === 'send' ? undefined
      : deps.feed.allLoadedTurns().find(({ id }) => id === request.turnId)?.attempts.find(({ id }) => id === request.attemptId);
    const mode = original?.mode ?? library.current.mode;
    const restoreFocus = deps.composer.composerHasFocus();
    const run: ActiveChat = {
      ...target,
      requestId: crypto.randomUUID(),
      mode,
      model: original?.model,
      request,
      text: '',
      stopping: false,
      accepted: false,
    };

    activeChat = run;
    hub.setActiveRun(run.chatId);
    deps.composer.setNotice('');
    deps.getActivity()?.setState('Generating…');
    deps.feed.renderMessages();
    deps.composer.renderControls();
    if (mode === 'coding') {
      deps.getReview()?.clear(target.chatId);
      deps.getExplorer?.()?.clearChanges();
    }
    if (restoreFocus) deps.composer.focusInput();

    const startedAt = Date.now();
    let finalTurn: ChatTurnRecord | undefined;
    let failure: string | undefined;
    try {
      if (deps.isVisible(run)) {
        chatUx.setStatusStep(undefined);
        chatUx.startStatusBar(run.mode === 'demo' ? 'Generating…' : 'Thinking…');
      }
      await deps.composer.flushDrafts();
      if (run.stopping) {
        failure = 'Generation stopped before the request was accepted.';
      } else {
        const result = await chatApi.startChat({ ...target, id: run.requestId, ...request } as ProjectChatRequest);
        finalTurn = result.turn;
        failure = result.error;
      }
    } catch (error) {
      failure = errorText(error);
    } finally {
      activeChat = undefined;
      hub.setActiveRun(undefined);
      const activity = deps.getActivity();
      if (deps.isVisible(run)) {
        if (finalTurn && !run.accepted && request.action === 'send' && deps.composer.inputValue() === request.content) {
          deps.composer.setInputValue('');
        }
        activity?.setState('Ready');
        if (failure) deps.composer.setNotice(failure);
      } else {
        activity?.setBackgroundState(run.chatId, 'Ready');
      }

      const final = finalTurn?.attempts.at(-1);
      if (deps.isVisible(run)) {
        const status = final?.status === 'completed' || final?.status === 'partial' || final?.status === 'stopped' || final?.status === 'error'
          ? final.status
          : failure ? 'error' : 'completed';
        const statusText = status === 'completed'
          ? (final?.mode === 'coding' ? 'Task completed' : 'Response completed')
          : status === 'partial'
            ? 'Task incomplete'
            : status === 'stopped'
              ? 'Stopped'
              : 'Failed';
        chatUx.setStatusResult(status, statusText, final?.metrics?.activeMs ?? (Date.now() - startedAt));
      }
      if (final && final.mode !== 'demo') {
        const title = final.mode === 'coding'
          ? (final.status === 'completed' ? 'Task completed' : final.noticeCode === 'task_blocked' ? 'Task blocked' : final.status === 'stopped' ? 'Task stopped' : 'Task incomplete')
          : final.status === 'completed' ? 'Response completed' : 'Request ' + final.status;
        const diagnostic = [
          final.notice,
          final.noticeCode ? 'Code: ' + final.noticeCode : '',
          final.mode === 'coding' ? 'Files: ' + (final.files ?? 'not proposed') + ' · Tests: ' + (final.tests ?? 'not run') : '',
          final.mode === 'coding' ? final.summary : '',
        ].filter(Boolean).join('\n') || 'AI provider completed the response.';
        if (deps.isVisible(run)) activity?.add(title, diagnostic);
        else activity?.addBackground(run.chatId, title, diagnostic);
      }

      try {
        const next = await chatApi.chatLibrary({ type: 'load' }) as ChatLibrary;
        const currentLib = hub.library();
        if (currentLib?.workspaceId === next.workspaceId) {
          const saved = next.current.turns.find((turn) => turn.id === finalTurn?.id);
          if (finalTurn && next.current.id === run.chatId && (failure || !saved)) {
            next.current.turns = [...next.current.turns.filter((turn) => turn.id !== finalTurn!.id), finalTurn].sort((a, b) => a.at - b.at);
          }
          if (next.current.id === currentLib.current.id) deps.applyLibrary(next, false, true);
        }
      } catch (error) {
        if (deps.isVisible(run) && !failure) deps.composer.setNotice(errorText(error));
      }
      deps.composer.renderControls();
    }
  }

  async function stop(): Promise<void> {
    const run = activeChat;
    if (!run) return;
    run.stopping = true;
    if (deps.isVisible(run)) deps.feed.showLivePhase(run);
    deps.composer.renderControls();
    try {
      await chatApi.stopChat(run.requestId);
    } catch (error) {
      if (activeChat === run) {
        run.stopping = false;
        deps.composer.setNotice(errorText(error));
        deps.composer.renderControls();
      }
    }
  }

  const stopAccepted = chatApi.onChatAccepted((accepted) => {
    const run = activeChat;
    const library = hub.library();
    if (!run || run.requestId !== accepted.requestId || run.chatId !== accepted.chatId ||
        run.workspaceId !== accepted.workspaceId || run.accepted) return;
    run.accepted = true;
    if (!deps.isVisible(accepted) || !library) return;
    const header = { title: accepted.title, updatedAt: accepted.turn.at };
    const current = {
      ...library.current,
      ...header,
      draft: '',
      attachments: [],
      turns: [...library.current.turns.filter((turn) => turn.id !== accepted.turn.id), accepted.turn],
    };
    deps.composer.setInputValue('');
    deps.applyLibrary({
      ...library,
      current,
      chats: library.chats.map((chat) => chat.id === current.id ? { ...chat, ...header } : chat),
    });
  });

  const stopDelta = chatApi.onChatDelta((delta) => {
    const run = activeChat;
    if (!run || run.requestId !== delta.id || run.chatId !== delta.chatId || run.workspaceId !== delta.workspaceId || !delta.text) return;
    run.text += delta.text;
    run.phase = undefined;
    const body = run.body;
    if (!body || !deps.isVisible(delta)) return;
    chatUx.mutate(() => {
      body.append(delta.text);
      chatUx.setLiveSource(body, run.text);
      chatUx.updateActions(body);
      chatUx.reveal(body);
    });
  });

  const stopPhase = chatApi.onExecutionPhase((phase) => {
    const run = activeChat;
    if (!run || run.requestId !== phase.id || run.stopping) return;
    run.phase = phase;
    const activity = deps.getActivity();
    if (run.mode === 'chat' && phase.phase === 'thinking') {
      if (deps.isVisible(phase)) activity?.add('AI request started', 'Waiting for the first response fragment.');
      else activity?.addBackground(run.chatId, 'AI request started', 'Waiting for the first response fragment.');
    }
    if (phase.phase === 'tests') {
      if (deps.isVisible(phase)) activity?.add('Node tests started', 'Running the approved test command in the current Workspace.');
      else activity?.addBackground(run.chatId, 'Node tests started', 'Running the approved test command in the current Workspace.');
    }
    if (deps.isVisible(phase)) deps.feed.showLivePhase(run);
  });

  const stopAgentEvent = chatApi.onAgentEvent((event) => {
    const { id, time, type, state, step, tool, detail, usage, chatId } = event;
    if (activeChat?.requestId !== id) return;
    const visible = deps.isVisible(event);
    const activity = deps.getActivity();
    if (usage && visible) activity?.renderUsage(usage);
    if (visible && step) chatUx.setStatusStep(step);
    if (!visible) activity?.setBackgroundState(chatId, step ? state + ' · step ' + step : state, usage);
    if (type === 'agent_usage' || type === 'agent_completed' || type === 'agent_cancelled' || type === 'agent_failed') return;
    const brief = detail ? detail.split('\n')[0]!.trim().slice(0, 80) : '';
    const liveLabel = step ? state + ' · step ' + step : state;
    if (visible) {
      activity?.setState((type === 'agent_responding' || type === 'tool_started' || type === 'tool_status') && brief
        ? liveLabel + ' — ' + brief
        : liveLabel);
    }
    if (type === 'agent_responding' || type === 'tool_requested' || type === 'tool_started') return;
    if (type === 'tool_completed' && (tool === 'propose_changes' || tool === 'write_file' || tool === 'edit_file' || tool === 'delete_file') &&
        detail.startsWith('Applied ')) {
      deps.getReview()?.markChanged(chatId, visible);
    }
    const label = {
      agent_started: activeChat.mode === 'coding' ? 'Coding Agent started' : 'Inspection started',
      llm_request_started: 'AI request',
      tool_status: 'Command',
      tool_completed: 'Completed',
      tool_reused: 'Reused',
      tool_failed: 'Failed',
    }[type];
    const title = tool ? label + ' · ' + tool : label;
    if (visible) activity?.add(title, detail, time);
    else activity?.addBackground(chatId, title, detail, time);
  });

  return {
    activeRun: () => activeChat,
    generate,
    stop,
    dispose() {
      stopAccepted();
      stopDelta();
      stopPhase();
      stopAgentEvent();
    },
  };
}
