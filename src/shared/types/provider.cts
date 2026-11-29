export const providerIds = ['nvidia', 'openrouter'] as const;
export type BuiltinProviderId = (typeof providerIds)[number];
export type ProviderId = string;
export type AiModel = string;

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
