import { createHash, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ChatError } from '../../providers/llm-provider.cjs';
import type { FilePreview } from '../coding/change-proposals.cjs';

export type OperationReview = {
  kind: 'changes' | 'undo';
  workspace: string;
  description: string;
  files: FilePreview[];
} | {
  kind: 'test';
  workspace: string;
  description: string;
  program: string;
  args: string[];
  timeoutMs: number;
} | {
  kind: 'command';
  workspace: string;
  description: string;
  program: string;
  args: string[];
  cwd: string;
  timeoutMs: number;
  projectCode: boolean;
  environment?: 'system' | 'venv';
  background?: boolean;
  port?: number;
};

export type ReviewPayload = (OperationReview & { allowSession?: boolean }) | {
  kind: 'policy';
  workspace: string;
  description: string;
  capabilities: string[];
};
export type ApprovalDecision = 'once' | 'session' | 'reject';
export type Review = ReviewPayload & { id: string; fingerprint: string; toolCallId?: string };
export const toolReviewContext = new AsyncLocalStorage<string>();

export class ApprovalManager {
  private pending?: { review: Review; signal: AbortSignal; settle: (decision: ApprovalDecision) => void; cancel: () => void; deciding: boolean };

  constructor(private readonly publish: (review: Review | null, outcome?: ApprovalDecision | 'cancelled') => void) {}

  cancel(): void { this.pending?.cancel(); }

  async request(payload: ReviewPayload, signal: AbortSignal): Promise<boolean> {
    return (await this.requestDecision(payload, signal)) !== 'reject';
  }

  async requestDecision(payload: ReviewPayload, signal: AbortSignal): Promise<ApprovalDecision> {
    signal.throwIfAborted();
    if (this.pending) throw new ChatError('A review is already pending.');
    const id = randomUUID();
    const snapshot = structuredClone(payload);
    const toolCallId = toolReviewContext.getStore();
    const fingerprint = createHash('sha256').update(JSON.stringify({ id, snapshot, toolCallId })).digest('hex');
    const review: Review = { ...snapshot, id, fingerprint, toolCallId };
    return new Promise<ApprovalDecision>((resolve, reject) => {
      const abort = (): void => {
        signal.removeEventListener('abort', abort);
        this.pending = undefined;
        try { this.publish(null, 'cancelled'); }
        finally { reject(signal.reason ?? new ChatError('The approval was cancelled.')); }
      };
      this.pending = { review, signal, cancel: abort, deciding: false, settle: (approved) => {
        signal.removeEventListener('abort', abort);
        this.pending = undefined;
        try { this.publish(null, approved); }
        finally { resolve(approved); }
      } };
      signal.addEventListener('abort', abort, { once: true });
      try { this.publish(structuredClone(review)); }
      catch (error) {
        signal.removeEventListener('abort', abort);
        this.pending = undefined;
        reject(error);
      }
    });
  }

  async decide(id: string, fingerprint: string, approve: boolean, confirm: (review: Review) => Promise<boolean>): Promise<void> {
    await this.choose(id, fingerprint, approve ? 'once' : 'reject', confirm);
  }

  async choose(id: string, fingerprint: string, decision: ApprovalDecision, confirm: (review: Review) => boolean | Promise<boolean>): Promise<void> {
    const pending = this.pending;
    if (!pending || pending.signal.aborted || pending.review.id !== id || pending.review.fingerprint !== fingerprint || pending.deciding) {
      throw new ChatError('This review has expired or is already being confirmed.');
    }
    if (decision === 'session' && (pending.review.kind === 'policy' || !pending.review.allowSession)) {
      throw new ChatError('Session approval is unavailable for this review.');
    }
    pending.deciding = true;
    try {
      const confirmation = decision === 'reject' || confirm(structuredClone(pending.review));
      const confirmed = typeof confirmation === 'boolean' ? confirmation : await confirmation;
      if (confirmed && this.pending === pending && !pending.signal.aborted) pending.settle(decision);
    } finally {
      pending.deciding = false;
    }
  }
}
