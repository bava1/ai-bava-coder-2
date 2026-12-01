import { ipcMain, type BrowserWindow, type IpcMainInvokeEvent } from 'electron';
import type { ExecutionPhase } from '../../../shared/contracts/desktop-api.cjs';
import type { ChatApproval, ChatTarget } from '../../../shared/types/chat.cjs';
import { ChatError, isRecord } from '../../../shared/utils/errors.cjs';
import { ApprovalManager, type Review } from '../../agent/security/approval-manager.cjs';
import type { ApprovalPolicyManager } from '../../agent/security/approval-policy.cjs';
import type { CodingManager } from '../../agent/coding/coding-manager.cjs';
import { approvalDetails } from '../../approval/approval-history.cjs';
import type { ChatLibraryStore } from '../../chat/chat-library.cjs';
import type { ProjectChat } from '../../chat/project-chat.cjs';
import { parseRequestId } from '../ipc/ipc-validation.cjs';
import type { WindowState } from '../windows/window-state.cjs';
import { ApprovalWindow } from './approval-window.cjs';
import { InlineApproval } from './inline-approval.cjs';

const sameChat = (a?: ChatTarget, b?: ChatTarget) =>
  Boolean(a && b && a.chatId === b.chatId && a.workspaceId === b.workspaceId);

export interface ApprovalCoordinatorDeps {
  window: BrowserWindow;
  view: WindowState;
  policy: ApprovalPolicyManager;
  library: ChatLibraryStore;
  runs: ProjectChat;
  getCoding: () => CodingManager;
  currentWorkspace: () => string | null;
  isClosing: () => boolean;
  sendDesktop: (channel: string, data: unknown) => void;
  phase: (value: ExecutionPhase['phase']) => void;
  validate: (event: IpcMainInvokeEvent, args: unknown[], expected: number) => void;
  snapshot: () => Promise<unknown>;
  abortPolicyActivation: () => void;
}

export class ApprovalCoordinator {
  readonly manager: ApprovalManager;
  readonly window: ApprovalWindow;
  readonly inline: InlineApproval;

  private displayedChat: ChatTarget | undefined;
  private undoChat: ChatTarget | undefined;
  private activePolicy = false;
  private inlinePending: { target: ChatTarget; record: ChatApproval; review: Review; policyRevision: number } | undefined;
  private acceptedApproval: { target: ChatTarget; record: ChatApproval; callId?: string } | undefined;
  private approvalWrites: Promise<void> = Promise.resolve();

  constructor(private readonly deps: ApprovalCoordinatorDeps) {
    const visibleApproval = () =>
      Boolean(
        this.inlinePending &&
        !deps.isClosing() &&
        sameChat(this.inlinePending.target, deps.library.selectedChat()) &&
        sameChat(this.inlinePending.target, this.displayedChat),
      );

    const recordApproval = (target: ChatTarget, record: ChatApproval): Promise<void> => {
      const write = deps.library.serial(() => deps.library.recordApproval(target, record)).then(() =>
        deps.sendDesktop('desktop:approval-record', { target, record }),
      );
      this.approvalWrites = write.catch(() =>
        deps.sendDesktop('desktop:approval-storage-warning', 'An approval status could not be saved.'),
      );
      return write;
    };

    this.manager = new ApprovalManager((review, outcome) => {
      if (!review) {
        if (this.activePolicy) {
          this.activePolicy = false;
          this.window.publish(null);
        } else if (this.inlinePending) {
          const { target, record, review: completed } = this.inlinePending;
          this.inlinePending = undefined;
          this.inline.publish(null);
          const status = outcome === 'once' || outcome === 'session' ? 'approved' : outcome === 'reject' ? 'rejected' : 'cancelled';
          const terminal = { ...record, status, details: approvalDetails(completed) } satisfies ChatApproval;
          if (status === 'approved') this.acceptedApproval = { target, record: terminal, callId: completed.toolCallId };
          void recordApproval(target, terminal).catch(() => undefined);
          deps.phase('workspace');
        }
        return;
      }
      if (review.kind === 'policy') {
        this.window.publish(review);
        this.activePolicy = true;
        return;
      }
      const run = deps.runs.identity();
      const target = run ?? this.undoChat;
      if (!target || (run ? !review.toolCallId || !deps.runs.mayDecide(run) : review.kind !== 'undo')) {
        throw new ChatError('This approval has no active chat operation.');
      }
      const record: ChatApproval = { id: review.id, requestId: run?.requestId, kind: review.kind, at: Date.now(), status: 'pending' };
      const pending = { target, record, review, policyRevision: deps.policy.revision() };
      this.inlinePending = pending;
      deps.phase('approval');
      void recordApproval(target, record)
        .then(() => {
          if (this.inlinePending === pending) this.inline.publish(review);
        })
        .catch(() => {
          if (this.inlinePending === pending) this.manager.cancel();
        });
    });

    this.window = new ApprovalWindow(deps.window, (review, decision) =>
      this.manager.choose(review.id, review.fingerprint, decision, () => {
        if (deps.currentWorkspace() !== review.workspace) throw new ChatError('The Workspace selection changed.');
        return true;
      }),
    );

    this.inline = new InlineApproval(
      deps.window,
      () => deps.view.panels,
      visibleApproval,
      (delta) => deps.sendDesktop('desktop:approval-scroll', delta),
      async (review, decision) => {
        const assertCurrent = () => {
          const pending = this.inlinePending;
          if (
            !pending ||
            pending.review.id !== review.id ||
            pending.review.fingerprint !== review.fingerprint ||
            pending.review.toolCallId !== review.toolCallId ||
            !visibleApproval() ||
            deps.currentWorkspace() !== review.workspace ||
            pending.policyRevision !== deps.policy.revision() ||
            (pending.record.requestId
              ? !deps.runs.mayDecide({ ...pending.target, requestId: pending.record.requestId })
              : !deps.getCoding().undoing() || pending.target !== this.undoChat)
          ) {
            throw new ChatError('This approval is no longer current.');
          }
          return true;
        };
        assertCurrent();
        await this.manager.choose(review.id, review.fingerprint, decision, assertCurrent);
      },
      () => this.manager.cancel(),
    );

    ipcMain.handle('desktop:approval-ui', (event, ...args: unknown[]) => {
      deps.validate(event, args, 3);
      const [workspaceId, chatId, suspended] = args;
      if (typeof suspended !== 'boolean') throw new ChatError('Invalid approval display state.');
      const target = { workspaceId: parseRequestId(workspaceId), chatId: parseRequestId(chatId) };
      if (!sameChat(target, deps.library.selectedChat())) return;
      this.displayedChat = target;
      this.inline.suspend(suspended);
    });

    ipcMain.handle('desktop:focus-approval', (event, ...args: unknown[]) => {
      deps.validate(event, args, 0);
      this.inline.focus();
    });

    ipcMain.on('desktop:approval-position', (event, ...args: unknown[]) => {
      try { deps.validate(event, args, 1); } catch { return; }
      const [value] = args;
      if (value === null) { this.inline.position(null); return; }
      if (!isRecord(value) || Object.keys(value).length !== 7 || !this.inlinePending || value.id !== this.inlinePending.review.id || !visibleApproval()) return;
      const { x, y, width, height, top, bottom } = value;
      const coordinate = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && Math.abs(n) <= 100_000;
      if (!coordinate(x) || !coordinate(y) || !coordinate(width) || !coordinate(height) || !coordinate(top) || !coordinate(bottom) ||
          width <= 0 || height <= 0 || height > 320 || top >= bottom) return;
      this.inline.position({ id: this.inlinePending.review.id, x, y, width, height, top, bottom });
    });

    ipcMain.handle('desktop:revoke-approval', (event, ...args: unknown[]) => {
      deps.validate(event, args, 0);
      deps.abortPolicyActivation();
      deps.policy.revoke();
      this.manager.cancel();
      return deps.snapshot();
    });
  }

  recordOperationResult(result: NonNullable<ChatApproval['result']>, callId?: string, requestId?: string): void {
    const accepted = this.acceptedApproval;
    if (!accepted || accepted.callId !== callId || accepted.record.requestId !== requestId) return;
    this.acceptedApproval = undefined;
    const write = this.deps.library
      .serial(() => this.deps.library.recordApproval(accepted.target, { ...accepted.record, result }))
      .then(() => this.deps.sendDesktop('desktop:approval-record', { target: accepted.target, record: { ...accepted.record, result } }));
    this.approvalWrites = write.catch(() =>
      this.deps.sendDesktop('desktop:approval-storage-warning', 'An approval status could not be saved.'),
    );
  }

  clearAcceptedFor(requestId: string): void {
    if (this.acceptedApproval?.record.requestId === requestId) this.acceptedApproval = undefined;
  }

  setUndoChat(target: ChatTarget | undefined): void {
    this.undoChat = target;
  }

  waitWrites(): Promise<void> {
    return this.approvalWrites;
  }
}
