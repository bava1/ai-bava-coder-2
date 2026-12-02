import type { ExecutionLimits } from './settings.cjs';
import type { ChatMetrics } from '../../utils/metrics.cjs';

/** Agent lifecycle events streamed to the window. */
export type AgentEventType =
  | 'agent_started'
  | 'llm_request_started'
  | 'agent_responding'
  | 'tool_requested'
  | 'tool_started'
  | 'tool_status'
  | 'tool_completed'
  | 'tool_reused'
  | 'tool_failed'
  | 'agent_completed'
  | 'agent_cancelled'
  | 'agent_failed'
  | 'agent_usage';

export interface AgentUsage {
  profile: ExecutionLimits['profile'];
  steps: number;
  maxSteps: number;
  calls: number;
  maxCalls: number;
  elapsedMs: number;
  timeoutMs: number;
  readBytes: number;
  maxReadBytes: number;
  metrics?: ChatMetrics;
}

export interface AgentEvent {
  id: string;
  time: number;
  type: AgentEventType;
  state: 'Thinking' | 'ToolRunning' | 'Responding' | 'Completed' | 'Cancelled' | 'Failed';
  step?: number;
  tool?: string;
  detail: string;
  usage?: AgentUsage;
  operation?: { callId: string; status: string; exitCode?: number };
}
