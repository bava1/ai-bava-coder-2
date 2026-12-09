import { ChatError } from '../../../../shared/utils/errors.cjs';
import type { ProviderId } from '../../../../shared/types/provider.cjs';
import { testProviderConnection } from '../../../providers/index.cjs';
import type { AppIpcContext } from '../ipc-context.cjs';

export async function syncProviderCatalog(
  ctx: AppIpcContext,
  providerId: ProviderId,
  timeoutMs = 25_000,
): Promise<void> {
  const target = ctx.providerRegistry.get(providerId);
  if (!target || ctx.removingProviders.has(providerId)) throw new ChatError('Select a configured AI provider.');
  ctx.providerRefreshes.get(providerId)?.abort();
  const refresh = new AbortController();
  ctx.providerRefreshes.set(providerId, refresh);
  const isCurrent = () =>
    !refresh.signal.aborted &&
    ctx.providerRefreshes.get(providerId) === refresh &&
    !ctx.removingProviders.has(providerId) &&
    Boolean(ctx.providerRegistry.get(providerId));

  try {
    const key = await ctx.credentials.read(target.id, target.name);
    if (!key) {
      ctx.providerHealth.set(target.id, { status: 'idle' });
      throw new ChatError(`Add an ${target.name} API key first.`);
    }
    refresh.signal.throwIfAborted();
    ctx.providerHealth.set(target.id, { status: 'checking' });
    const result = await testProviderConnection(target, key, AbortSignal.any([refresh.signal, AbortSignal.timeout(timeoutMs)]));
    await ctx.catalog.saveProvider(target.id, result.models, result.checkedAt, isCurrent);
    if (!isCurrent()) throw new ChatError('This catalog refresh was superseded.');
    ctx.providerHealth.set(target.id, { status: 'connected', checkedAt: result.checkedAt });
  } catch (error) {
    if (isCurrent() && ctx.providerHealth.get(target.id)?.status !== 'idle') {
      const message = error instanceof ChatError ? error.message : `Could not connect to ${target.name}.`;
      ctx.providerHealth.set(target.id, { status: 'error', checkedAt: Date.now(), error: message });
    }
    throw error;
  } finally {
    if (ctx.providerRefreshes.get(providerId) === refresh) ctx.providerRefreshes.delete(providerId);
  }
}

export async function checkProvidersOnStartup(ctx: AppIpcContext): Promise<void> {
  const list = ctx.providerRegistry.list();
  const withKeys: ProviderId[] = [];
  await Promise.all(
    list.map(async (provider) => {
      if (ctx.removingProviders.has(provider.id) || ctx.providerRefreshes.has(provider.id)) return;
      const key = await ctx.credentials.read(provider.id, provider.name).catch(() => undefined);
      if (key) {
        ctx.providerHealth.set(provider.id, { status: 'checking' });
        withKeys.push(provider.id);
      } else {
        ctx.providerHealth.set(provider.id, { status: 'idle' });
      }
    }),
  );
  if (!withKeys.length || ctx.isClosing() || ctx.window.isDestroyed()) return;
  ctx.sendDesktop('desktop:providers-updated', await ctx.snapshot().catch(() => undefined));

  await Promise.allSettled(
    withKeys.map(async (providerId) => {
      if (ctx.isClosing() || ctx.window.isDestroyed() || ctx.providerRefreshes.has(providerId)) return;
      await syncProviderCatalog(ctx, providerId, 20_000).catch(() => undefined);
      if (!ctx.isClosing() && !ctx.window.isDestroyed()) {
        ctx.sendDesktop('desktop:providers-updated', await ctx.snapshot().catch(() => undefined));
      }
    }),
  );
}
