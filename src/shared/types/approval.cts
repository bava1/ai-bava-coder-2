import type { FilePreview } from './agent/index.cjs';

export const permissionNames = {
  create: 'Create Files',
  modify: 'Modify Files',
  commands: 'Run Commands',
  tests: 'Run Tests',
  undo: 'Undo Changes',
} as const;

export type Permission = keyof typeof permissionNames;
export type ApprovalMode = 'manual' | 'session' | 'auto' | 'full';
export type ApprovalSettings = { mode: ApprovalMode; automatic: Record<Permission, boolean> };
export type ApprovalStatus = { preferred: ApprovalSettings; effective: ApprovalMode; granted: Permission[]; active: boolean };
export type ApprovalReceipt = { method: string; verify(): void };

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
export type Authorize = (operation: OperationReview, signal: AbortSignal, identity: string) => Promise<ApprovalReceipt | null>;
