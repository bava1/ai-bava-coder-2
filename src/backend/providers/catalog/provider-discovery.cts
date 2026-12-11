import { ChatError, isRecord } from '../../../shared/utils/errors.cjs';
import type { ModelSpec, ProviderConfig, ProviderId } from '../../../shared/types/provider.cjs';
import {
  isBuiltinProviderId,
  isValidModelId,
  modelSpecs,
  normalizeApiKey,
  positiveTokens,
  providers,
} from './provider-catalog.cjs';
import { httpError, providerErrorFields } from '../contract/provider-errors.cjs';

function isZeroPrice(value: unknown): boolean {
  if (typeof value === 'number') return value === 0;
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed) return false;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed === 0;
}

export interface ProviderDiscoveryResult {
  provider: ProviderId;
  models: ModelSpec[];
  total: number;
  freeCount: number;
  toolCount: number;
  checkedAt: number;
}

export async function testProviderConnection(
  providerOrId: ProviderId | ProviderConfig,
  apiKey: string,
  signal: AbortSignal,
  request: typeof fetch = fetch,
): Promise<ProviderDiscoveryResult> {
  const provider = typeof providerOrId === 'string'
    ? (isBuiltinProviderId(providerOrId) ? providers[providerOrId] : undefined)
    : providerOrId;
  if (!provider) throw new ChatError('Select a supported AI provider.');
  const providerId = provider.id;
  const key = normalizeApiKey(apiKey, provider.name);
  const timeout = AbortSignal.timeout(20_000);
  const requestSignal = AbortSignal.any([signal, timeout]);
  const headers = {
    Authorization: `Bearer ${key}`,
    Accept: 'application/json',
    ...provider.headers,
  };
  const checkedJson = async (url: string): Promise<unknown> => {
    let response: Response;
    try {
      response = await request(url, { method: 'GET', headers, redirect: 'error', signal: requestSignal });
    } catch (error) {
      requestSignal.throwIfAborted();
      if (timeout.aborted) throw new ChatError(`${provider.name} timed out while loading models. Try again.`, 'provider_timeout');
      throw error instanceof ChatError ? error : new ChatError(`Could not reach ${provider.name}. Check your network connection and try again.`, 'provider_network');
    }
    if (!response.ok) {
      const hasBody = [400, 402, 403, 422, 429].includes(response.status);
      const info = hasBody ? await providerErrorFields(response) : { fields: [] };
      if (!hasBody) void response.body?.cancel().catch(() => undefined);
      requestSignal.throwIfAborted();
      throw httpError(provider.name, response.status, info, key);
    }
    try {
      return await response.json();
    } catch {
      throw new ChatError(`${provider.name} returned an invalid model catalog response.`);
    }
  };

  if (provider.authCheckEndpoint) {
    const authPayload = await checkedJson(provider.authCheckEndpoint);
    if (!isRecord(authPayload) || authPayload.data === undefined) {
      throw new ChatError(`${provider.name} rejected the API key check.`, 'provider_auth');
    }
  }

  const payload = await checkedJson(provider.modelsEndpoint);
  if (!isRecord(payload) || !Array.isArray(payload.data)) {
    throw new ChatError(`${provider.name} returned an invalid model list.`);
  }

  const seen = new Map<string, ModelSpec>();
  for (const item of payload.data as unknown[]) {
    if (!isRecord(item) || typeof item.id !== 'string') continue;
    const rawId = item.id.trim();
    if (!rawId || rawId === 'openrouter/auto') continue;
    const id = providerId === 'nvidia' ? rawId : `${providerId}:${rawId}`;
    if (!isValidModelId(id)) continue;

    const topProvider = isRecord(item.top_provider) ? item.top_provider : undefined;
    const contextLength = positiveTokens(item.context_length) ?? positiveTokens(item.context_window) ??
      positiveTokens(item.max_context_length) ?? positiveTokens(item.inputTokenLimit) ?? positiveTokens(topProvider?.context_length);
    const maxOutputTokens = positiveTokens(item.max_completion_tokens) ?? positiveTokens(item.max_output_tokens) ??
      positiveTokens(item.outputTokenLimit) ?? positiveTokens(topProvider?.max_completion_tokens);
    const limits = { ...(contextLength && { contextLength }), ...(maxOutputTokens && { maxOutputTokens }) };

    if (providerId === 'nvidia') {
      const builtin = modelSpecs[id];
      if (builtin) {
        seen.set(id, { ...builtin, ...limits });
        continue;
      }
      if (/embed|rerank|bge-|nv-embed/i.test(rawId)) continue;
      seen.set(id, {
        id,
        apiModel: rawId,
        provider: 'nvidia',
        label: `${rawId} (NVIDIA)`,
        tools: true,
        vision: /vl|vision|vlm|cosmos|neva|paligemma|pixtral/i.test(rawId),
        free: true,
        ...limits,
        ...(/nemotron-3\.5/i.test(rawId) ? { extraBody: { chat_template_kwargs: { enable_thinking: false } } } : {}),
      });
      continue;
    }

    const arch = isRecord(item.architecture) ? item.architecture : undefined;
    const outputs = Array.isArray(arch?.output_modalities) ? arch.output_modalities.filter((m): m is string => typeof m === 'string') : [];
    if (outputs.length && !outputs.includes('text')) continue;
    if (/(?:embed|embedding|rerank|bge-|nv-embed|whisper|tts-|dall-e|imagen|veo-|moderation|text-moderation|realtime)/i.test(rawId) && outputs.length === 0) continue;

    const pricing = isRecord(item.pricing) ? item.pricing : undefined;
    const free = typeof item.free === 'boolean'
      ? item.free
      : rawId.endsWith(':free') || (Boolean(pricing) && isZeroPrice(pricing?.prompt) && isZeroPrice(pricing?.completion));
    const params = Array.isArray(item.supported_parameters) ? item.supported_parameters : undefined;
    const tools = typeof item.tools === 'boolean'
      ? item.tools
      : params ? params.includes('tools') : providerId !== 'openrouter' && !/^(?:o1-mini|o1-preview)$/i.test(rawId);
    const inputs = Array.isArray(arch?.input_modalities) ? arch.input_modalities : [];
    const vision = typeof item.vision === 'boolean'
      ? item.vision
      : inputs.includes('image') || /vl|vision|vlm|pixtral|gemini-|gpt-4o|gpt-4\.1|gpt-4\.5|gpt-5|o3|o4|llama-4/i.test(rawId);
    const shortId = rawId.replace(/^models\//, '');
    const title = typeof item.display_name === 'string' && item.display_name.trim() ? item.display_name.trim()
      : typeof item.name === 'string' && item.name.trim() ? item.name.trim() : shortId;
    const tags = [free ? 'Free' : '', tools ? 'Tools' : 'Chat', vision ? 'Vision' : ''].filter(Boolean).join(' · ');
    seen.set(id, {
      id,
      apiModel: rawId,
      provider: providerId,
      label: `${title} (${provider.name}${tags ? ` · ${tags}` : ''})`,
      tools,
      vision,
      free,
      ...limits,
      ...(params?.includes('max_completion_tokens') && !params.includes('max_tokens') && { outputTokenParameter: 'max_completion_tokens' as const }),
    });
  }

  const models = [...seen.values()].sort((a, b) => {
    if (Boolean(a.free) !== Boolean(b.free)) return a.free ? -1 : 1;
    const aBuiltin = Object.hasOwn(modelSpecs, a.id) ? 0 : 1;
    const bBuiltin = Object.hasOwn(modelSpecs, b.id) ? 0 : 1;
    if (aBuiltin !== bBuiltin) return aBuiltin - bBuiltin;
    return a.label.localeCompare(b.label);
  });

  if (!models.length) throw new ChatError(`${provider.name} returned no compatible text models.`);
  return {
    provider: providerId,
    models,
    total: models.length,
    freeCount: models.filter((m) => m.free).length,
    toolCount: models.filter((m) => m.tools).length,
    checkedAt: Date.now(),
  };
}
