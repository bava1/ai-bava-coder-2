import { ChatError, isRecord } from '../../../shared/utils/errors.cjs';

export const maxEventLength = 256 * 1024;
export const maxResponseLength = 64 * 1024;
export const retryableStatuses = new Set([408, 429, 500, 502, 503, 504]);
export const maxTransientRetries = 2;
export const maxRateLimitRetries = 5;
export const maxRetryWaitMs = 60_000;
export const maxBackoffDelayMs = 30_000;

const quotaCodes = new Set([
  'insufficient_quota',
  'quota_exceeded',
  'quota_exhausted',
  'billing_hard_limit_reached',
  'insufficient_credits',
]);

type RateLimitReason = 'daily_quota' | 'rpm_limit' | 'upstream_busy';
export interface ProviderErrorInfo {
  fields: string[];
  message?: string;
  reason?: RateLimitReason;
}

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

export function retryDelay(
  headers: Headers | null,
  attempt: number,
  status?: number,
  transientBaseMs = 500,
  rateLimitBaseMs = 2_000,
): number {
  const fromHeader = headerRetryDelay(headers, status);
  if (fromHeader !== undefined) return fromHeader;
  const base = status === 429 ? rateLimitBaseMs : transientBaseMs;
  return Math.min(maxBackoffDelayMs, base * 2 ** attempt);
}

export function invalidToolCall(providerName: string, detail: string): ChatError {
  return new ChatError(`${providerName} sent an invalid tool call: ${detail}`, 'provider_tool_call');
}

export async function providerErrorFields(response: Response): Promise<ProviderErrorInfo> {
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

export function httpError(providerName: string, status: number, info: ProviderErrorInfo, key = ''): ChatError {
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
