import { ChatError } from '../../../shared/utils/errors.cjs';
import {
  providerIds,
  type AiModel,
  type BuiltinProviderId,
  type ModelSpec,
  type ProviderConfig,
  type ProviderId,
  type ProviderPreset,
} from '../../../shared/types/provider.cjs';

export {
  providerIds,
  type AiModel,
  type BuiltinProviderId,
  type ModelSpec,
  type ProviderConfig,
  type ProviderId,
  type ProviderPreset,
};

export const providerSlugPattern = /^[a-z][a-z0-9-]{1,31}$/;

export const providerPresets: readonly ProviderPreset[] = [
  { id: 'bava-connector', name: 'AI Bava Connector', baseUrl: 'http://127.0.0.1:11435/v1', placeholder: 'bava_... (токен из Client Apps Коннектора)' },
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

function isLoopbackHost(hostname: string): boolean {
  return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1' || hostname === '[::1]';
}

export function normalizeProviderBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ChatError('Enter a valid provider Base URL (for example, https://api.openai.com/v1 or http://127.0.0.1:11435/v1).');
  }
  const host = parsed.hostname.toLowerCase();
  const loopback = isLoopbackHost(host);
  const allowedProtocol = parsed.protocol === 'https:' || (parsed.protocol === 'http:' && loopback);
  if (!allowedProtocol || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw new ChatError('Provider Base URL must use HTTPS (or local loopback HTTP) without credentials or query parameters.');
  }
  if (!host || host.endsWith('.local')) {
    throw new ChatError('Enter a public HTTPS provider hostname or a local loopback address.');
  }
  let pathname = parsed.pathname.replace(/\/+$/, '');
  pathname = pathname.replace(/\/(?:chat\/completions|models)$/i, '');
  return `${parsed.origin}${pathname}`;
}

export const aiModels = [
  'nvidia/nemotron-3.5-lightning-30b-a3b',
  'nvidia/nemotron-3.5-super-vl-120b-a12b',
  'openrouter:baidu/ernie-5.5-flash-preview:free',
  'openrouter:baidu/ernie-5.5-flash-preview',
  'openrouter:nvidia/nemotron-3.5-super-vl:free',
  'openrouter:nvidia/nemotron-3.5-super-vl',
] as const;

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
  const prefixed = /^([a-z][a-z0-9-]{1,31}):([a-zA-Z0-9._:/~-]+)$/.exec(value);
  if (prefixed) return isProviderId(prefixed[1]);
  return /^[a-zA-Z0-9._~-]+\/[a-zA-Z0-9._:/~-]+$/.test(value);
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

export function positiveTokens(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

export function outputTokens(spec: ModelSpec, withTools: boolean): number {
  const preferred = withTools ? (spec.provider === 'nvidia' ? 16_384 : 8_192) : 4_096;
  const context = spec.contextLength ?? 128_000;
  return Math.max(1, Math.min(preferred, spec.maxOutputTokens ?? preferred, Math.floor(context / 4)));
}

export function modelContextBytes(spec: ModelSpec, withTools: boolean): number {
  return Math.max(0, ((spec.contextLength ?? 128_000) - outputTokens(spec, withTools) - 256) * 2);
}

export function outputTokenParameter(spec: ModelSpec, provider: ProviderConfig): 'max_tokens' | 'max_completion_tokens' {
  return spec.outputTokenParameter ?? (provider.presetId === 'openai' ||
    /^https:\/\/api\.openai\.com\//i.test(provider.endpoint) ? 'max_completion_tokens' : 'max_tokens');
}

export function normalizeApiKey(value: string, providerName = 'provider'): string {
  const key = value.trim();
  if (!/^[\x21-\x7e]{1,256}$/.test(key)) {
    throw new ChatError(`Enter a valid ${providerName} API key.`);
  }
  return key;
}
