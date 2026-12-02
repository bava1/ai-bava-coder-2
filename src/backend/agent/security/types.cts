import { ChatError } from '../../providers/contract/llm-provider.cjs';

export const unavailableWorkspaceMessage = 'The Workspace path is unavailable or blocked by the read-only safety policy.';

export class WorkspaceReadSizeError extends ChatError {
  constructor(readonly bytes: number) { super('The file exceeds the current read limit.'); }
}

export class PathOpenError extends ChatError {
  constructor(readonly status: number) { super(unavailableWorkspaceMessage); }
}

export class WorkspaceRecoveryError extends ChatError {}

export interface FileUpdate {
  path: string;
  expected: Buffer | null;
  replacement: Buffer | null;
}
