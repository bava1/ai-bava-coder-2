import { ChatError, isRecord } from '../../../shared/utils/errors.cjs';

export { ChatError, isRecord };

export type ImagePart = { type: 'image_url'; image_url: { url: string } };
export type LlmMessage =
  | { role: 'system' | 'user' | 'assistant'; content: string }
  | { role: 'user'; content: ({ type: 'text'; text: string } | ImagePart)[] };

export interface LlmUsageSnapshot {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
  cachedTokens?: number;
  costUsd?: number;
}

export interface LlmRequest<Model extends string> {
  model: Model;
  messages: readonly LlmMessage[];
  apiKey: string;
  signal: AbortSignal;
  onUsage?: (usage: LlmUsageSnapshot) => void;
}

export interface LlmProvider<Model extends string> {
  stream(request: LlmRequest<Model>): AsyncIterable<string>;
}

export interface LlmToolDefinition {
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}

export interface LlmToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
  argumentSource?: 'object' | 'null';
  extra_content?: Record<string, unknown>;
}

export type AgentMessage = LlmMessage |
  { role: 'assistant'; content: string | null; tool_calls: LlmToolCall[] } |
  { role: 'tool'; content: string; tool_call_id: string };

export interface AgentProvider<Model extends string> {
  streamTools(request: Omit<LlmRequest<Model>, 'messages'> & {
    messages: readonly AgentMessage[];
    tools: LlmToolDefinition[];
    requireComplete?: boolean;
    onProgress?: (progress: { toolName?: string; argumentChars: number; statusText?: string; retry?: boolean }) => void;
  }): AsyncGenerator<string, LlmToolCall[]>;
}
