export type ImagePart = { type: 'image_url'; image_url: { url: string } };
export type LlmMessage =
  | { role: 'system' | 'user' | 'assistant'; content: string }
  | { role: 'user'; content: ({ type: 'text'; text: string } | ImagePart)[] };

export interface LlmRequest<Model extends string> {
  model: Model;
  messages: readonly LlmMessage[];
  apiKey: string;
  signal: AbortSignal;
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
    onProgress?: (progress: { toolName?: string; argumentChars: number }) => void;
  }): AsyncGenerator<string, LlmToolCall[]>;
}

export class ChatError extends Error {
  constructor(message: string, readonly code?: string) { super(message); }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
