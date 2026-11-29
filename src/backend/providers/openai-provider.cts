import { setTimeout as delay } from 'node:timers/promises';
import { ChatError, isRecord } from '../../shared/utils/errors.cjs';
import type { AiModel, ModelSpec, ProviderConfig, ProviderId } from '../../shared/types/provider.cjs';
import type { AgentProvider, LlmProvider, LlmRequest, LlmToolCall } from './llm-provider.cjs';
import {
  isBuiltinProviderId,
  isValidModelId,
  modelSpec,
  normalizeApiKey,
  outputTokenParameter,
  outputTokens,
  providers,
} from './provider-catalog.cjs';
import {
  httpError,
  invalidToolCall,
  maxEventLength,
  maxRateLimitRetries,
  maxResponseLength,
  maxRetryWaitMs,
  maxTransientRetries,
  providerErrorFields,
  retryableStatuses,
  retryDelay,
} from './provider-errors.cjs';

async function* readEvents(body: ReadableStream<Uint8Array>, providerName: string): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  let data = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      if (done && buffer) buffer += '\n';
      const lines = buffer.split(/\r\n|\n|\r(?!$)/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (line === '') {
          if (data.trim()) yield data.slice(0, -1);
          data = '';
        } else if (line.startsWith('data:') || line === 'data') {
          data += line.slice(5).replace(/^ /, '') + '\n';
        }
        if (data.length > maxEventLength) throw new ChatError(`The ${providerName} stream sent an oversized event.`);
      }
      if (buffer.length > maxEventLength) throw new ChatError(`The ${providerName} stream sent an oversized event.`);
      if (done) {
        if (data.trim()) yield data.slice(0, -1);
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function readChoice(event: string, providerName: string): Record<string, unknown> | undefined {
  let chunk: unknown;
  try {
    chunk = JSON.parse(event);
  } catch {
    throw new ChatError(`${providerName} sent malformed streaming data.`);
  }
  if (!isRecord(chunk)) throw new ChatError(`${providerName} sent an unexpected streaming response.`);
  if (chunk.error != null) throw new ChatError(`${providerName} reported an error during streaming. Try again.`);
  if (!Array.isArray(chunk.choices)) throw new ChatError(`${providerName} sent an unexpected streaming response.`);
  if (chunk.choices.length === 0) return undefined; // A usage-only event.
  const choice: unknown = chunk.choices[0];
  if (!isRecord(choice) || (!isRecord(choice.delta) && !(choice.delta == null && typeof choice.finish_reason === 'string'))) {
    throw new ChatError(`${providerName} sent an unexpected streaming response.`);
  }
  return choice;
}

function completeToolArguments(call: LlmToolCall): boolean {
  const args = call.function.arguments.trim();
  if (!args || call.argumentSource === 'null') return true;
  try { return isRecord(JSON.parse(args)); } catch { return false; }
}

function collectToolCalls(value: unknown, calls: Map<number, LlmToolCall>, providerName: string): void {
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

export class OpenAiProvider implements LlmProvider<AiModel>, AgentProvider<AiModel> {
  constructor(
    private readonly request: typeof fetch = fetch,
    private readonly timeoutMs = 120_000,
    private readonly lookupSpec?: (model: string) => ModelSpec | undefined,
    private readonly retryBackoff?: { transientBaseMs?: number; rateLimitBaseMs?: number },
    private readonly lookupProvider?: (providerId: ProviderId) => ProviderConfig | undefined,
  ) {}

  async *stream(request: LlmRequest<AiModel>): AsyncGenerator<string> {
    yield* this.streamTools({ ...request, tools: [], requireComplete: true });
  }

  async *streamTools({ model, messages, apiKey, signal, tools, requireComplete, onProgress }: Parameters<AgentProvider<AiModel>['streamTools']>[0]): AsyncGenerator<string, LlmToolCall[]> {
    if (!isValidModelId(model)) throw new ChatError('Select a supported AI model.');
    const spec = this.lookupSpec?.(model) ?? modelSpec(model);
    const provider = this.lookupProvider?.(spec.provider)
      ?? (isBuiltinProviderId(spec.provider) ? providers[spec.provider] : undefined);
    if (!provider) throw new ChatError('The provider for the selected AI model is no longer configured.');
    const providerName = provider.name;
    if (tools.length && !spec.tools) throw new ChatError(`Choose a model with documented ${providerName} tool calling in Settings.`, 'provider_incompatible_model');
    if (!spec.vision && messages.some((message) => Array.isArray(message.content))) {
      throw new ChatError('This model does not accept images. Choose a vision-capable model in Settings or remove the images.', 'unsupported_image');
    }
    const key = normalizeApiKey(apiKey, providerName);
    const timeout = AbortSignal.timeout(this.timeoutMs);
    const requestSignal = AbortSignal.any([signal, timeout]);
    let receivedHeaders = false;
    try {
      requestSignal.throwIfAborted();
      const options: RequestInit = {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          ...provider.headers,
        },
        body: JSON.stringify({
          model: spec.apiModel,
          messages,
          stream: true,
          ...spec.extraBody,
          [outputTokenParameter(spec, provider)]: outputTokens(spec, Boolean(tools.length)),
          ...(tools.length ? { tools, tool_choice: 'auto' } : {}),
        }),
        redirect: 'error',
        signal: requestSignal,
      };
      const transientBaseMs = this.retryBackoff?.transientBaseMs ?? 500;
      const rateLimitBaseMs = this.retryBackoff?.rateLimitBaseMs ?? 2_000;
      let response: Response;
      for (let attempt = 0; ; attempt++) {
        try {
          response = await this.request(provider.endpoint, options);
        } catch (error) {
          requestSignal.throwIfAborted();
          if (attempt >= maxTransientRetries) throw error;
          await delay(retryDelay(null, attempt, undefined, transientBaseMs, rateLimitBaseMs), undefined, { signal: requestSignal });
          continue;
        }
        receivedHeaders = true;
        if (response.ok) break;
        const inspectBody = [400, 402, 403, 413, 422, 429].includes(response.status);
        const info = inspectBody ? await providerErrorFields(response) : { fields: [] };
        if (!inspectBody) void response.body?.cancel().catch(() => undefined);
        requestSignal.throwIfAborted();
        const failure = httpError(providerName, response.status, info, key);
        const maxAttempt = response.status === 429 ? maxRateLimitRetries : maxTransientRetries;
        const wait = retryDelay(response.headers, attempt, response.status, transientBaseMs, rateLimitBaseMs);
        if (attempt >= maxAttempt || !retryableStatuses.has(response.status) ||
            failure.code === 'provider_quota' || wait > maxRetryWaitMs) throw failure;
        await delay(wait, undefined, { signal: requestSignal });
      }
      if (!response.body || !/^text\/event-stream(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '')) {
        void response.body?.cancel().catch(() => undefined);
        throw new ChatError(`${providerName} did not return a streaming response.`);
      }
      let length = 0;
      let hasText = false;
      let finish: unknown;
      let lastProgressAt = 0;
      let receivedDone = false;
      const calls = new Map<number, LlmToolCall>();
      for await (const event of readEvents(response.body, providerName)) {
        requestSignal.throwIfAborted();
        if (event === '[DONE]') { receivedDone = true; break; }
        const choice = readChoice(event, providerName);
        if (!choice) continue;
        if (choice.finish_reason != null) finish = choice.finish_reason;
        const data = isRecord(choice.delta) ? choice.delta : {};
        if (data.tool_calls != null) {
          if (!tools.length) throw new ChatError(`${providerName} returned an unexpected tool call.`);
          collectToolCalls(data.tool_calls, calls, providerName);
          if (onProgress) {
            const now = Date.now();
            let argumentChars = 0;
            let toolName: string | undefined;
            for (const call of calls.values()) {
              argumentChars += call.function.arguments.length;
              if (call.function.name) toolName = call.function.name;
            }
            if (argumentChars > 0 && (lastProgressAt === 0 || now - lastProgressAt >= 450)) {
              lastProgressAt = now;
              onProgress({ toolName, argumentChars });
            }
          }
        }
        const delta = data.content ?? '';
        if (typeof delta !== 'string') throw new ChatError(`${providerName} sent unexpected message content.`);
        length += delta.length;
        if (length > maxResponseLength) throw new ChatError(`The ${providerName} answer exceeded the size limit.`);
        if (delta) {
          hasText ||= Boolean(delta.trim());
          yield delta;
        }
      }
      requestSignal.throwIfAborted();
      if ((tools.length || requireComplete) && finish === 'length') {
        throw new ChatError(`${providerName} reached its response length limit.`, 'provider_output_limit');
      }
      if ((tools.length || !receivedDone) && finish == null) {
        throw new ChatError(`The ${providerName} stream ended before the answer was complete. Try again.`, 'provider_stream_interrupted');
      }
      if (calls.size || finish === 'tool_calls') {
        const rawOrdered = [...calls.entries()].sort(([a], [b]) => a - b).map(([, call]) => call);
        const usedIds = new Set(rawOrdered.map((call) => call.id).filter(Boolean));
        let nextAutoId = 1;
        const ordered = rawOrdered.map((call) => {
          if (call.id) return call;
          while (usedIds.has(`call_${nextAutoId}`)) nextAutoId++;
          const synthetic = `call_${nextAutoId++}`;
          usedIds.add(synthetic);
          return { ...call, id: synthetic };
        });
        const validFinish = finish === 'tool_calls' || (finish === 'stop' && ordered.length > 0);
        if (!validFinish || !ordered.length || ordered.some((call) => !completeToolArguments(call)) ||
            new Set(ordered.map((call) => call.id)).size !== ordered.length ||
            ordered.some((call) => !/^[a-zA-Z0-9_.:-]+$/.test(call.id) || !/^[a-zA-Z0-9_-]+$/.test(call.function.name))) {
          throw invalidToolCall(providerName, 'incomplete function call. Send one complete call with a valid ID, name and JSON arguments.');
        }
        return ordered;
      }
      if ((tools.length || requireComplete || !receivedDone) && finish != null && finish !== 'stop') {
        throw new ChatError(`${providerName} did not complete the answer.`, 'provider_incomplete');
      }
      if (!hasText) throw new ChatError(`${providerName} returned an empty answer. Try again.`);
      return [];
    } catch (error) {
      if (signal.aborted) signal.throwIfAborted();
      if (timeout.aborted) throw new ChatError(`The ${providerName} request timed out. Try again.`, 'provider_timeout');
      if (error instanceof ChatError) throw error;
      throw new ChatError(receivedHeaders
        ? `The ${providerName} stream was interrupted. Try again.`
        : `Could not reach ${providerName}. Check your network connection and try again.`, receivedHeaders ? 'provider_stream_interrupted' : 'provider_network');
    }
  }
}
