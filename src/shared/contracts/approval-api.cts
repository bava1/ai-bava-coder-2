import type { ApprovalDecision, Review } from '../types/approval.cjs';

export interface ApprovalApi {
  get(): Promise<Review>;
  decide(id: string, fingerprint: string, decision: ApprovalDecision): Promise<void>;
  leave(): Promise<void>;
  viewport(callback: (height: number, offset: number) => void): void;
  scroll(delta: number): void;
}
