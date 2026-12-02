import { setTimeout as delay } from 'node:timers/promises';
import { ChatError, isRecord } from '../../../../shared/utils/errors.cjs';
import type { AiModel, ModelSpec, ProviderConfig, ProviderId } from '../../../../shared/types/provider.cjs';
import type { AgentProvider, LlmProvider, LlmRequest, LlmToolCall, LlmUsageSnapshot } from '../../contract/llm-provider.cjs';
import {
  isBuiltinProviderId,
  isValidModelId,
  modelSpec,
  normalizeApiKey,
  outputTokenParameter,
  outputTokens,
  providers,
} from '../../catalog/provider-catalog.cjs';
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
} from '../../contract/provider-errors.cjs';

import { readEvents } from './sse-reader.cjs';
import { collectToolCalls, completeToolArguments, readStreamFrame } from './stream-chunks.cjs';

function supportsStreamUsage(provider: ProviderConfig): boolean {
  const family = provider.presetId ?? provider.id;
  return family === 'openai' || family === 'openrouter' || family === 'gemini';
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

  async *streamTools({ model, messages, apiKey, signal, tools, requireComplete, onProgress, onUsage }: Parameters<AgentProvider<AiModel>['streamTools']>[0]): AsyncGenerator<string, LlmToolCall[]> {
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
          ...(supportsStreamUsage(provider) ? { stream_options: { include_usage: true } } : {}),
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
          onProgress?.({ argumentChars: 0, retry: true });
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
        if (onProgress) {
          if (response.status === 429) {
            const seconds = Math.max(1, Math.ceil(wait / 1000));
            onProgress({
              argumentChars: 0,
              retry: true,
              statusText: `${providerName} rate limit — retrying in ${seconds}s (attempt ${attempt + 1}/${maxAttempt})...`,
            });
          } else {
            onProgress({ argumentChars: 0, retry: true });
          }
        }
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
      let lastUsage: LlmUsageSnapshot | undefined;
      const calls = new Map<number, LlmToolCall>();
      for await (const event of readEvents(response.body, providerName)) {
        requestSignal.throwIfAborted();
        if (event === '[DONE]') { receivedDone = true; break; }
        const { choice, usage } = readStreamFrame(event, providerName);
        if (usage) lastUsage = usage;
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
      if (lastUsage) onUsage?.(lastUsage);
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
