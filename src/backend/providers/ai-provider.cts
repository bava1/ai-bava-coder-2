import { setTimeout as delay } from 'node:timers/promises';
import { ChatError, isRecord } from './llm-provider.cjs';
import type { AgentProvider, LlmProvider, LlmRequest, LlmToolCall } from './llm-provider.cjs';

export const providerIds = ['nvidia', 'openrouter'] as const;
export type BuiltinProviderId = (typeof providerIds)[number];
export type ProviderId = string;
export const providerSlugPattern = /^[a-z][a-z0-9-]{1,31}$/;

export interface ProviderConfig {
  id: ProviderId;
  name: string;
  baseUrl?: string;
  endpoint: string;
  modelsEndpoint: string;
  authCheckEndpoint?: string;
  headers?: Record<string, string>;
  builtin?: boolean;
  presetId?: string;
}

export interface ProviderPreset {
  id: string;
  name: string;
  baseUrl: string;
  placeholder: string;
}

export const providerPresets: readonly ProviderPreset[] = [
  { id: 'gemini', name: 'Google Gemini', baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', placeholder: 'AIza...' },
  { id: 'openai', name: 'OpenAI', baseUrl: 'https://api.openai.com/v1', placeholder: 'sk-...' },
  { id: 'groq', name: 'Groq', baseUrl: 'https://api.groq.com/openai/v1', placeholder: 'gsk_...' },
  { id: 'mistral', name: 'Mistral AI', baseUrl: 'https://api.mistral.ai/v1', placeholder: 'Mistral API key' },
  { id: 'cerebras', name: 'Cerebras', baseUrl: 'https://api.cerebras.ai/v1', placeholder: 'csk-...' },
];

export const providers: Record<BuiltinProviderId, ProviderConfig> = {
  nvidia: {
    id: 'nvidia',
    name: 'NVIDIA',
    baseUrl: 'https://integrate.api.nvidia.com/v1',
    endpoint: 'https://integrate.api.nvidia.com/v1/chat/completions',
    modelsEndpoint: 'https://integrate.api.nvidia.com/v1/models',
    builtin: true,
  },
  openrouter: {
    id: 'openrouter',
    name: 'OpenRouter',
    baseUrl: 'https://openrouter.ai/api/v1',
    endpoint: 'https://openrouter.ai/api/v1/chat/completions',
    modelsEndpoint: 'https://openrouter.ai/api/v1/models',
    authCheckEndpoint: 'https://openrouter.ai/api/v1/auth/key',
    headers: { 'X-Title': 'AI-Bava-Coder-2' },
    builtin: true,
  },
};

export function normalizeProviderBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ChatError('Enter a valid HTTPS provider Base URL (for example, https://api.openai.com/v1).');
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new ChatError('Provider Base URL must use HTTPS without credentials or query parameters.');
  }
  const host = parsed.hostname.toLowerCase();
  if (!host || host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local')) {
    throw new ChatError('Enter a public HTTPS provider hostname.');
  }
  let pathname = parsed.pathname.replace(/\/+$/, '');
  pathname = pathname.replace(/\/(?:chat\/completions|models)$/i, '');
  return `${parsed.origin}${pathname}`;
}

export interface ModelSpec {
  id: string;
  apiModel: string;
  provider: ProviderId;
  label: string;
  tools: boolean;
  vision: boolean;
  free?: boolean;
  contextLength?: number;
  maxOutputTokens?: number;
  outputTokenParameter?: 'max_tokens' | 'max_completion_tokens';
  extraBody?: Record<string, unknown>;
}

export const aiModels = [
  'nvidia/nemotron-3.5-lightning-30b-a3b',
  'nvidia/nemotron-3.5-super-vl-120b-a12b',
  'openrouter:baidu/ernie-5.5-flash-preview:free',
  'openrouter:baidu/ernie-5.5-flash-preview',
  'openrouter:nvidia/nemotron-3.5-super-vl:free',
  'openrouter:nvidia/nemotron-3.5-super-vl',
] as const;
export type AiModel = string;

export const defaultAiModel: AiModel = aiModels[0];
export const fallbackToolModel: AiModel = aiModels[1];

export const modelSpecs: Record<string, ModelSpec> = {
  'nvidia/nemotron-3.5-lightning-30b-a3b': {
    id: 'nvidia/nemotron-3.5-lightning-30b-a3b',
    apiModel: 'nvidia/nemotron-3.5-lightning-30b-a3b',
    provider: 'nvidia',
    label: 'Nemotron 3.5 Lightning 30B (NVIDIA)',
    tools: false,
    vision: false,
    free: true,
    extraBody: { chat_template_kwargs: { enable_thinking: false } },
  },
  'nvidia/nemotron-3.5-super-vl-120b-a12b': {
    id: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    apiModel: 'nvidia/nemotron-3.5-super-vl-120b-a12b',
    provider: 'nvidia',
    label: 'Nemotron 3.5 Super VL (NVIDIA)',
    tools: true,
    vision: true,
    free: true,
    extraBody: { chat_template_kwargs: { enable_thinking: false } },
  },
  'openrouter:baidu/ernie-5.5-flash-preview:free': {
    id: 'openrouter:baidu/ernie-5.5-flash-preview:free',
    apiModel: 'baidu/ernie-5.5-flash-preview:free',
    provider: 'openrouter',
    label: 'ERNIE 5.5 Flash Preview (OpenRouter Free)',
    tools: true,
    vision: false,
    free: true,
  },
  'openrouter:baidu/ernie-5.5-flash-preview': {
    id: 'openrouter:baidu/ernie-5.5-flash-preview',
    apiModel: 'baidu/ernie-5.5-flash-preview',
    provider: 'openrouter',
    label: 'ERNIE 5.5 Flash Preview (OpenRouter)',
    tools: true,
    vision: false,
    free: false,
  },
  'openrouter:nvidia/nemotron-3.5-super-vl:free': {
    id: 'openrouter:nvidia/nemotron-3.5-super-vl:free',
    apiModel: 'nvidia/nemotron-3.5-super-vl:free',
    provider: 'openrouter',
    label: 'Nemotron 3.5 Super VL (OpenRouter Free)',
    tools: true,
    vision: true,
    free: true,
  },
  'openrouter:nvidia/nemotron-3.5-super-vl': {
    id: 'openrouter:nvidia/nemotron-3.5-super-vl',
    apiModel: 'nvidia/nemotron-3.5-super-vl',
    provider: 'openrouter',
    label: 'Nemotron 3.5 Super VL (OpenRouter)',
    tools: true,
    vision: true,
    free: false,
  },
};

export const aiModelLabels: Record<string, string> = Object.fromEntries(
  aiModels.map((id) => [id, modelSpecs[id]!.label]),
);

export function isProviderId(value: unknown): value is ProviderId {
  return typeof value === 'string' && providerSlugPattern.test(value) && value !== 'all';
}

export function isBuiltinProviderId(value: unknown): value is BuiltinProviderId {
  return value === 'nvidia' || value === 'openrouter';
}

export function isValidModelId(value: unknown): value is AiModel {
  if (typeof value !== 'string' || value.length < 3 || value.length > 200) return false;
  const prefixed = /^([a-z][a-z0-9-]{1,31}):([a-zA-Z0-9._:/-]+)$/.exec(value);
  if (prefixed) return isProviderId(prefixed[1]);
  return /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._:/-]+$/.test(value);
}

export function isAiModel(value: unknown): value is AiModel {
  return isValidModelId(value);
}

export function providerOfModel(model: string): ProviderId {
  const prefixed = /^([a-z][a-z0-9-]{1,31}):/.exec(model);
  return prefixed ? prefixed[1]! : 'nvidia';
}

export function modelSpec(model: string, dynamicCatalog?: ReadonlyMap<string, ModelSpec>, providerNameOverride?: string): ModelSpec {
  const fromDynamic = dynamicCatalog?.get(model);
  if (fromDynamic) return fromDynamic;
  const fromBuiltin = modelSpecs[model];
  if (fromBuiltin) return fromBuiltin;
  const provider = providerOfModel(model);
  const prefixed = /^([a-z][a-z0-9-]{1,31}):(.+)$/.exec(model);
  const apiModel = prefixed ? prefixed[2]! : model;
  const providerLabel = providerNameOverride ?? (isBuiltinProviderId(provider) ? providers[provider].name : provider);
  return {
    id: model,
    apiModel,
    provider,
    label: `${apiModel.replace(/^models\//, '')} (${providerLabel})`,
    tools: !/embed|rerank|whisper|tts-|dall-e|imagen|veo-|moderation/i.test(apiModel),
    vision: /vl|vision|vlm|pixtral|gemini-|gpt-4o|gpt-4\.1|gpt-4\.5|gpt-5|o3|o4/i.test(apiModel),
    free: provider === 'nvidia' || apiModel.endsWith(':free'),
    ...(provider === 'nvidia' && /nemotron-3\.5/i.test(apiModel) ? { extraBody: { chat_template_kwargs: { enable_thinking: false } } } : {}),
  };
}

export function selectWorkspaceModel(chatModel: string, workspace: boolean, dynamicCatalog?: ReadonlyMap<string, ModelSpec>): AiModel {
  if (!workspace) return chatModel;
  return chatModel === defaultAiModel && !modelSpec(chatModel, dynamicCatalog).tools ? fallbackToolModel : chatModel;
}

export function modelSupportsVision(model: string, dynamicCatalog?: ReadonlyMap<string, ModelSpec>): boolean {
  return modelSpec(model, dynamicCatalog).vision;
}

export function workspaceModelMap(specs: readonly ModelSpec[] = Object.values(modelSpecs)): Record<string, string> {
  const map = new Map(specs.map((spec) => [spec.id, spec]));
  return Object.fromEntries(specs.map((spec) => [spec.id, selectWorkspaceModel(spec.id, true, map)]));
}

function positiveTokens(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function outputTokens(spec: ModelSpec, withTools: boolean): number {
  const preferred = withTools ? (spec.provider === 'nvidia' ? 16_384 : 8_192) : 4_096;
  const context = spec.contextLength ?? 128_000;
  return Math.max(1, Math.min(preferred, spec.maxOutputTokens ?? preferred, Math.floor(context / 4)));
}

export function modelContextBytes(spec: ModelSpec, withTools: boolean): number {
  return Math.max(0, ((spec.contextLength ?? 128_000) - outputTokens(spec, withTools) - 256) * 2);
}

function outputTokenParameter(spec: ModelSpec, provider: ProviderConfig): 'max_tokens' | 'max_completion_tokens' {
  return spec.outputTokenParameter ?? (provider.presetId === 'openai' ||
    /^https:\/\/api\.openai\.com\//i.test(provider.endpoint) ? 'max_completion_tokens' : 'max_tokens');
}

const maxEventLength = 256 * 1024;
const maxResponseLength = 64 * 1024;
const retryableStatuses = new Set([408, 429, 500, 502, 503, 504]);
const maxTransientRetries = 2;
const maxRateLimitRetries = 3;
const maxRetryWaitMs = 30_000;

function parsePositiveMilliseconds(value: string | null, scale = 1): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!/^\d+(?:\.\d+)?$/.test(trimmed)) return undefined;
  const parsed = Number(trimmed) * scale;
  return Number.isFinite(parsed) && parsed >= 0 ? Math.ceil(parsed) : undefined;
}

function headerRetryDelay(headers: Headers | null, status?: number): number | undefined {
  if (!headers) return undefined;
  const retryAfterMs = parsePositiveMilliseconds(headers.get('retry-after-ms'), 1);
  if (retryAfterMs !== undefined) return retryAfterMs;
  const retryAfter = headers.get('retry-after');
  if (retryAfter) {
    const seconds = parsePositiveMilliseconds(retryAfter, 1000);
    if (seconds !== undefined) return seconds;
    const timestamp = Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(timestamp)) return Math.max(0, Math.ceil(timestamp));
  }
  if (status === 429) {
    const resetRaw = parsePositiveMilliseconds(headers.get('x-ratelimit-reset'), 1);
    if (resetRaw !== undefined && resetRaw > 0) {
      // OpenRouter sends epoch milliseconds (>= 1e12); other APIs may send epoch seconds or delta seconds.
      const diff = resetRaw >= 1e12 ? resetRaw - Date.now()
        : resetRaw >= 1e9 ? resetRaw * 1000 - Date.now()
        : resetRaw * 1000;
      if (Number.isFinite(diff) && diff > 0) return Math.ceil(diff);
    }
  }
  return undefined;
}

function retryDelay(
  headers: Headers | null,
  attempt: number,
  status?: number,
  transientBaseMs = 500,
  rateLimitBaseMs = 2_000,
): number {
  const fromHeader = headerRetryDelay(headers, status);
  if (fromHeader !== undefined) return fromHeader;
  const base = status === 429 ? rateLimitBaseMs : transientBaseMs;
  return base * 2 ** attempt;
}

function invalidToolCall(providerName: string, detail: string): ChatError {
  return new ChatError(`${providerName} sent an invalid tool call: ${detail}`, 'provider_tool_call');
}

export function normalizeApiKey(value: string, providerName = 'provider'): string {
  const key = value.trim();
  if (!/^[\x21-\x7e]{1,256}$/.test(key)) {
    throw new ChatError(`Enter a valid ${providerName} API key.`);
  }
  return key;
}

const quotaCodes = new Set(['insufficient_quota', 'quota_exceeded', 'quota_exhausted', 'billing_hard_limit_reached', 'insufficient_credits']);
type RateLimitReason = 'daily_quota' | 'rpm_limit' | 'upstream_busy';
interface ProviderErrorInfo {
  fields: string[];
  message?: string;
  reason?: RateLimitReason;
}

async function providerErrorFields(response: Response): Promise<ProviderErrorInfo> {
  if (!response.body) return { fields: [] };
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let source = '';
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 8 * 1024) return { fields: [] };
      source += decoder.decode(value, { stream: true });
    }
    const payload: unknown = JSON.parse(source + decoder.decode());
    if (!isRecord(payload)) return { fields: [] };
    const detail = isRecord(payload.error) ? payload.error : payload;
    const fields = [detail.code, detail.type].filter((value): value is string => typeof value === 'string')
      .map((value) => value.trim().toLowerCase());
    const metadata = isRecord(detail.metadata) ? detail.metadata : undefined;
    const hints = [detail.message, metadata?.raw]
      .filter((value): value is string => typeof value === 'string')
      .join(' ')
      .toLowerCase();
    let reason: RateLimitReason | undefined;
    if (/(?:free-models-per-day|per[- ]day\b|daily\s+(?:free\s+)?(?:rate\s+)?limit|insufficient\s+credits?|credits?\s+(?:exhausted|exceeded))/i.test(hints)) {
      reason = 'daily_quota';
    } else if (/(?:free-models-per-min|per[- ]min(?:ute)?\b|requests?\s+per\s+min|\brpm\b)/i.test(hints)) {
      reason = 'rpm_limit';
    } else if (/(?:upstream|temporarily\s+rate[- ]limited|provider\s+returned\s+error|overloaded)/i.test(hints)) {
      reason = 'upstream_busy';
    }
    return {
      fields,
      reason,
      message: typeof detail.message === 'string' ? detail.message : typeof payload.error === 'string' ? payload.error : undefined,
    };
  } catch {
    return { fields: [] };
  } finally {
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function sanitizeProviderDiagnostic(raw: string, key: string): string {
  let clean = key ? raw.replaceAll(key, '[withheld]') : raw;
  clean = clean.replace(/\b(?:Bearer|Basic)\s+[A-Za-z0-9_./+=~-]{8,}/gi, '[withheld]');
  clean = clean.replace(/\b(?:nvapi-|gh[pousr]_|github_pat_|sk-|gsk_|csk-|xox[baprs]-|AIza)[A-Za-z0-9_-]{12,}/g, '[withheld]');
  return clean.replace(/[\x00-\x1f\x7f]+/g, ' ').trim().slice(0, 360);
}

function httpError(providerName: string, status: number, info: ProviderErrorInfo, key = ''): ChatError {
  const { fields, reason } = info;
  const message = info.message ?? '';
  if (status === 402) return new ChatError(`${providerName} quota or credits exhausted. Check your ${providerName} account.`, 'provider_quota');
  if (status === 413) return new ChatError(`${providerName} rejected the request size. Reduce the prompt or attachments.`, 'provider_payload_limit');
  if (fields.some((field) => ['context_length_exceeded', 'max_context_length_exceeded', 'context_window_exceeded'].includes(field)) ||
      /context (?:window|length|limit)|(?:maximum|too many|exceed).{0,40}(?:input|prompt) tokens/i.test(message)) {
    return new ChatError(`This request exceeds the ${providerName} model context window.`, 'provider_context_limit');
  }
  if (fields.some((field) => quotaCodes.has(field)) || reason === 'daily_quota') {
    return new ChatError(
      reason === 'daily_quota'
        ? `${providerName} daily free or credit limit exhausted. Wait for daily reset or check your ${providerName} account.`
        : `${providerName} API quota exhausted. Check your ${providerName} account.`,
      'provider_quota',
    );
  }
  if (status === 401) return new ChatError(`${providerName} rejected the API key. Check Settings and your ${providerName} account.`, 'provider_auth');
  if (status === 403) return new ChatError(`${providerName} rejected the API key or model access. Check Settings and your ${providerName} account.`, 'provider_auth');
  if (status === 404) return new ChatError(`The selected ${providerName} model is unavailable. Choose another model in Settings.`, 'provider_unavailable');
  if (status === 408 || status === 504) return new ChatError(`${providerName} timed out. Try again.`, 'provider_timeout');
  if (status === 429) {
    if (reason === 'rpm_limit') {
      return new ChatError(`${providerName} per-minute rate limit reached. Wait a few seconds before retrying.`, 'provider_rate_limit');
    }
    if (reason === 'upstream_busy') {
      return new ChatError(`${providerName} upstream provider hit a temporary rate limit. Retry in a few seconds.`, 'provider_rate_limit');
    }
    return fields.some((field) => field === 'rate_limit_exceeded' || field === 'rate_limit')
      ? new ChatError(`${providerName} API rate limit reached. Wait before retrying.`, 'provider_rate_limit')
      : new ChatError(`${providerName} rate limit or another request limit reached. Wait before retrying.`, 'provider_request_limit');
  }
  if (status === 400 || status === 422) {
    const unsupported = fields.some((field) => ['model_not_found', 'unsupported_model', 'model_not_supported'].includes(field)) ||
      /(?:model|endpoint).{0,50}(?:does not support|not supported|not compatible)|(?:tool calling|vision).{0,30}not supported/i.test(message);
    const diagnostic = sanitizeProviderDiagnostic(message, key);
    return new ChatError((unsupported
      ? `${providerName} does not support this model or mode. Choose a compatible model in Settings.`
      : `${providerName} rejected the request parameters (HTTP ${status}).`) +
      (diagnostic ? ' ' + diagnostic : ''), unsupported ? 'provider_incompatible_model' : 'provider_invalid_request');
  }
  if (status >= 500) return new ChatError(`${providerName} is temporarily unavailable. Try again later.`, 'provider_unavailable');
  return new ChatError(`${providerName} could not process the request. Check the model and your message.`);
}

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
      positiveTokens(item.inputTokenLimit) ?? positiveTokens(topProvider?.context_length);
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
    const free = rawId.endsWith(':free') || (Boolean(pricing) && isZeroPrice(pricing?.prompt) && isZeroPrice(pricing?.completion));
    const params = Array.isArray(item.supported_parameters) ? item.supported_parameters : undefined;
    const tools = params ? params.includes('tools') : providerId !== 'openrouter' && !/^(?:o1-mini|o1-preview)$/i.test(rawId);
    const inputs = Array.isArray(arch?.input_modalities) ? arch.input_modalities : [];
    const vision = inputs.includes('image') || /vl|vision|vlm|pixtral|gemini-|gpt-4o|gpt-4\.1|gpt-4\.5|gpt-5|o3|o4|llama-4/i.test(rawId);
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
