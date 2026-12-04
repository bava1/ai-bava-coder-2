import type { ProviderLimitsDetail, ProviderLimitsResult } from '../../../shared/contracts/provider-api.cjs';
import { isRecord } from '../../../shared/utils/errors.cjs';

export interface ProviderLimitTarget {
  id: string;
  name: string;
  baseUrl?: string;
}

function isOpenRouterTarget(target: ProviderLimitTarget): boolean {
  return target.id === 'openrouter' || (target.baseUrl?.toLowerCase().includes('openrouter.ai') ?? false);
}

function formatNumber(value: number): string {
  return Number.isInteger(value) ? String(value) : value.toFixed(4).replace(/\.?0+$/, '');
}

/** Queries supported provider quota/limit endpoints using the saved API key. */
export async function queryProviderLimits(
  target: ProviderLimitTarget,
  readApiKey: () => Promise<string | null>,
  fetchImpl: typeof fetch = fetch,
): Promise<ProviderLimitsResult> {
  if (!isOpenRouterTarget(target)) {
    return {
      ok: true,
      supported: false,
      providerId: target.id,
      providerName: target.name,
      checkedAt: Date.now(),
      summary: `${target.name} does not provide a public API endpoint to check remaining limits or quotas.`,
    };
  }

  const apiKey = await readApiKey();
  if (!apiKey) {
    return {
      ok: false,
      supported: true,
      providerId: target.id,
      providerName: target.name,
      error: `Add an ${target.name} API key first to check limits.`,
    };
  }

  try {
    const response = await fetchImpl('https://openrouter.ai/api/v1/key', {
      method: 'GET',
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok) {
      return {
        ok: false,
        supported: true,
        providerId: target.id,
        providerName: target.name,
        error: response.status === 401 || response.status === 403
          ? `${target.name} rejected the saved API key (HTTP ${response.status}).`
          : `${target.name} returned HTTP ${response.status} while checking limits.`,
      };
    }

    const payload: unknown = await response.json();
    const data = isRecord(payload) && isRecord(payload.data) ? payload.data : undefined;
    if (!data) {
      return {
        ok: false,
        supported: true,
        providerId: target.id,
        providerName: target.name,
        error: `${target.name} returned an unexpected limits payload.`,
      };
    }

    const details: ProviderLimitsDetail[] = [];
    const freeDaily = isRecord(data.free_model_daily_requests) ? data.free_model_daily_requests : undefined;
    let summary = `${target.name} key limits loaded.`;

    if (freeDaily && typeof freeDaily.remaining === 'number' && typeof freeDaily.limit === 'number') {
      const used = typeof freeDaily.used === 'number' ? freeDaily.used : Math.max(0, freeDaily.limit - freeDaily.remaining);
      details.push({
        label: 'Free daily requests',
        value: `${freeDaily.remaining} remaining (${used} / ${freeDaily.limit} used)`,
      });
      summary = `Free daily requests: ${freeDaily.remaining} remaining (${used} / ${freeDaily.limit} used)`;
    } else if (typeof data.free_model_daily_requests === 'number') {
      details.push({ label: 'Free daily requests', value: String(data.free_model_daily_requests) });
      summary = `Free daily requests: ${data.free_model_daily_requests}`;
    }

    if (typeof data.is_free_tier === 'boolean') {
      details.push({ label: 'Account tier', value: data.is_free_tier ? 'Free tier' : 'Paid / Credits' });
    }
    if (typeof data.usage_daily === 'number') {
      details.push({ label: 'Usage today', value: `$${formatNumber(data.usage_daily)}` });
    }
    if (typeof data.limit_remaining === 'number') {
      const limitStr = typeof data.limit === 'number' ? ` of $${formatNumber(data.limit)}` : '';
      details.push({ label: 'Credit remaining', value: `$${formatNumber(data.limit_remaining)}${limitStr}` });
    } else if (data.limit === null) {
      details.push({ label: 'Credit limit', value: 'Unlimited' });
    }

    return {
      ok: true,
      supported: true,
      providerId: target.id,
      providerName: target.name,
      checkedAt: Date.now(),
      summary,
      details,
    };
  } catch (error) {
    return {
      ok: false,
      supported: true,
      providerId: target.id,
      providerName: target.name,
      error: error instanceof Error && error.name === 'TimeoutError'
        ? `Timed out checking ${target.name} limits.`
        : `Could not check ${target.name} limits.`,
    };
  }
}
