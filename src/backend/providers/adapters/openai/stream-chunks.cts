import { ChatError, isRecord } from '../../../../shared/utils/errors.cjs';
import type { LlmToolCall, LlmUsageSnapshot } from '../../contract/llm-provider.cjs';
import { invalidToolCall } from '../../contract/provider-errors.cjs';

function parseUsage(raw: unknown): LlmUsageSnapshot | undefined {
  if (!isRecord(raw)) return undefined;
  const inputTokens = typeof raw.prompt_tokens === 'number' && Number.isFinite(raw.prompt_tokens) ? raw.prompt_tokens
    : typeof raw.input_tokens === 'number' && Number.isFinite(raw.input_tokens) ? raw.input_tokens : undefined;
  const outputTokens = typeof raw.completion_tokens === 'number' && Number.isFinite(raw.completion_tokens) ? raw.completion_tokens
    : typeof raw.output_tokens === 'number' && Number.isFinite(raw.output_tokens) ? raw.output_tokens : undefined;
  const totalTokens = typeof raw.total_tokens === 'number' && Number.isFinite(raw.total_tokens) ? raw.total_tokens
    : inputTokens !== undefined && outputTokens !== undefined ? inputTokens + outputTokens : undefined;
  const details = isRecord(raw.prompt_tokens_details) ? raw.prompt_tokens_details : undefined;
  const cachedTokens = details && typeof details.cached_tokens === 'number' && Number.isFinite(details.cached_tokens)
    ? details.cached_tokens
    : typeof raw.cached_tokens === 'number' && Number.isFinite(raw.cached_tokens) ? raw.cached_tokens : undefined;
  const costUsd = typeof raw.cost === 'number' && Number.isFinite(raw.cost) ? raw.cost : undefined;
  if (inputTokens === undefined && outputTokens === undefined && totalTokens === undefined && cachedTokens === undefined && costUsd === undefined) {
    return undefined;
  }
  return { inputTokens, outputTokens, totalTokens, cachedTokens, costUsd };
}

/** Parsing of OpenAI-compatible streaming chunks: choices, usage and incremental tool calls. */
export function readStreamFrame(event: string, providerName: string): { choice?: Record<string, unknown>; usage?: LlmUsageSnapshot } {
  let chunk: unknown;
  try {
    chunk = JSON.parse(event);
  } catch {
    throw new ChatError(`${providerName} sent malformed streaming data.`);
  }
  if (!isRecord(chunk)) throw new ChatError(`${providerName} sent an unexpected streaming response.`);
  if (chunk.error != null) throw new ChatError(`${providerName} reported an error during streaming. Try again.`);
  if (!Array.isArray(chunk.choices)) throw new ChatError(`${providerName} sent an unexpected streaming response.`);
  const usage = parseUsage(chunk.usage);
  if (chunk.choices.length === 0) return { usage }; // A usage-only event.
  const choice: unknown = chunk.choices[0];
  if (!isRecord(choice) || (!isRecord(choice.delta) && !(choice.delta == null && typeof choice.finish_reason === 'string'))) {
    throw new ChatError(`${providerName} sent an unexpected streaming response.`);
  }
  return { choice, usage };
}

export function readChoice(event: string, providerName: string): Record<string, unknown> | undefined {
  return readStreamFrame(event, providerName).choice;
}

export function completeToolArguments(call: LlmToolCall): boolean {
  const args = call.function.arguments.trim();
  if (!args || call.argumentSource === 'null') return true;
  try { return isRecord(JSON.parse(args)); } catch { return false; }
}

export function collectToolCalls(value: unknown, calls: Map<number, LlmToolCall>, providerName: string): void {
  if (!Array.isArray(value)) throw invalidToolCall(providerName, 'tool_calls must be an array.');
  const frameIndexes = new Set<number>();
  for (const fragment of value as unknown[]) {
    if (!isRecord(fragment) || (fragment.type != null && fragment.type !== 'function') ||
        (fragment.id != null && typeof fragment.id !== 'string') ||
        (fragment.function != null && !isRecord(fragment.function))) throw invalidToolCall(providerName, 'invalid function envelope.');
    let index = fragment.index;
    if (index === undefined) {
      const known = typeof fragment.id === 'string' && fragment.id
        ? [...calls].find(([, call]) => call.id === fragment.id)?.[0] : undefined;
      if (known !== undefined) index = known;
      else if (typeof fragment.id === 'string' && fragment.id &&
          isRecord(fragment.function) && typeof fragment.function.name === 'string' &&
          [...calls.values()].every((call) => call.id)) {
        index = calls.size ? Math.max(...calls.keys()) + 1 : 0;
      } else if (value.length === 1 && (!calls.size || (calls.size === 1 && !fragment.id))) {
        index = calls.keys().next().value ?? 0;
      }
    }
    if (typeof index !== 'number' || !Number.isInteger(index) || index < 0 || index >= 12) {
      throw invalidToolCall(providerName, 'missing or invalid function index.');
    }
    if (frameIndexes.has(index)) throw invalidToolCall(providerName, 'multiple fragments use the same function index in one event.');
    frameIndexes.add(index);
    const call = calls.get(index) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
    const fn = fragment.function;
    if (isRecord(fn)) {
      if (fn.name != null && typeof fn.name !== 'string') throw invalidToolCall(providerName, 'function.name must be a string.');
      if (typeof fn.name === 'string' && fn.name !== call.function.name) call.function.name += fn.name;
      if (typeof fn.arguments === 'string') {
        if (call.argumentSource === 'object' && fn.arguments.trim()) {
          throw invalidToolCall(providerName, 'function.arguments mixes a complete value with streamed JSON text.');
        }
        if (call.argumentSource === 'null' && fn.arguments.trim()) {
          delete call.argumentSource;
          call.function.arguments = '';
        }
        if (!call.argumentSource) call.function.arguments += fn.arguments;
      } else if (fn.arguments === null) {
        if (!call.argumentSource && !call.function.arguments.trim()) {
          call.argumentSource = 'null';
          call.function.arguments = 'null';
        }
      } else if (Object.hasOwn(fn, 'arguments')) {
        if (call.argumentSource !== 'null' && call.function.arguments.trim()) {
          throw invalidToolCall(providerName, 'function.arguments must contain one complete value or streamed JSON text.');
        }
        if (!isRecord(fn.arguments)) {
          const type = Array.isArray(fn.arguments) ? 'array' : typeof fn.arguments;
          throw invalidToolCall(providerName, 'function.arguments received ' + type + '. Send a JSON object or its serialized string.');
        }
        call.argumentSource = 'object';
        call.function.arguments = JSON.stringify(fn.arguments);
      }
    }
    if (typeof fragment.id === 'string' && fragment.id !== call.id) call.id += fragment.id;
    if (isRecord(fragment.extra_content)) {
      call.extra_content = { ...call.extra_content, ...fragment.extra_content };
    }
    if (call.id.length > 128 || call.function.name.length > 64) {
      throw invalidToolCall(providerName, 'function name or call ID exceeds the protocol limit.');
    }
    if (call.function.arguments.length > 65536) {
      throw invalidToolCall(providerName, 'function.arguments exceed 65536 characters. Split file changes into smaller batches.');
    }
    calls.set(index, call);
  }
}
