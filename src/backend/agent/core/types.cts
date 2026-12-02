import type { AgentEvent, ExecutionLimits } from '../../../shared/types/agent/index.cjs';
import type { ChatMetrics } from '../../../shared/utils/metrics.cjs';
import type { LlmMessage } from '../../providers/contract/llm-provider.cjs';
import type { AgentRole } from '../roles/index.cjs';
import type { ToolRegistry } from './tool-registry.cjs';

export interface Evidence {
  name: string;
  data: unknown;
  callId: string;
}

export interface AgentTask<Model extends string> {
  id: string;
  model: Model;
  input?: LlmMessage;
  context?: LlmMessage[];
  prompt: string;
  apiKey: string;
  signal: AbortSignal;
  role?: AgentRole;
  codingInstructions?: string;
  workspaceAvailable?: boolean;
  isFreeModel?: boolean;
  limits?: ExecutionLimits;
  openTools(signal: AbortSignal, onRead: (bytes: number) => void): Promise<{ registry: ToolRegistry; close(): void }>;
  onDelta(text: string): void;
  onDraftRejected?(text: string): void;
  onEvent(event: AgentEvent): void;
  onMetrics?(metrics: ChatMetrics): void;
}

export function contextBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value, (key, item: unknown) =>
    key === 'url' && typeof item === 'string' && item.startsWith('data:image/') ? ' '.repeat(4096) : item));
}
