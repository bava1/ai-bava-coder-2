import { dialog, ipcMain } from 'electron';
import type { NvidiaKeyResult, ProviderMutationResult, ProviderTestResult } from '../../../shared/contracts/desktop-api.cjs';
import type { ProviderId } from '../../../shared/types/provider.cjs';
import { ChatError, isRecord } from '../../../shared/utils/errors.cjs';
import { defaultAiModel, testProviderConnection } from '../../providers/ai-provider.cjs';
import { promptForProviderKey } from '../windows-key-prompt.cjs';
import type { AppIpcContext } from './ipc-context.cjs';

export function registerProviderIpc(ctx: AppIpcContext): void {
  let changingKey = false;

  async function syncProviderCatalog(providerId: ProviderId): Promise<void> {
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
      if (!key) throw new ChatError(`Add an ${target.name} API key first.`);
      refresh.signal.throwIfAborted();
      const result = await testProviderConnection(target, key, AbortSignal.any([refresh.signal, AbortSignal.timeout(25_000)]));
      await ctx.catalog.saveProvider(target.id, result.models, result.checkedAt, isCurrent);
      if (!isCurrent()) throw new ChatError('This catalog refresh was superseded.');
    } finally {
      if (ctx.providerRefreshes.get(providerId) === refresh) ctx.providerRefreshes.delete(providerId);
    }
  }

  async function manageKey(providerId: ProviderId, action: () => Promise<string | undefined>): Promise<NvidiaKeyResult> {
    const target = ctx.providerRegistry.get(providerId);
    if (!target) throw new ChatError('Select a configured AI provider.');
    if (ctx.removingProviders.has(providerId)) throw new ChatError('This provider is being removed.');
    const keyStore = ctx.credentials.for(target.id, target.name);
    const providerName = target.name;
    if (changingKey) return { status: await keyStore.status(), error: 'Another key operation is in progress.' };
    changingKey = true;
    try {
      const warning = await action();
      return { status: await keyStore.status(), state: await ctx.snapshot(), ...(warning ? { error: warning } : {}) };
    } catch (error) {
      return {
        status: await keyStore.status(),
        state: await ctx.snapshot(),
        error: error instanceof ChatError ? error.message : `Could not update the ${providerName} API key.`,
      };
    } finally {
      changingKey = false;
    }
  }

  async function replaceKeyFor(providerId: ProviderId): Promise<NvidiaKeyResult> {
    const target = ctx.providerRegistry.get(providerId);
    if (!target) throw new ChatError('Select a configured AI provider.');
    const keyStore = ctx.credentials.for(target.id, target.name);
    const providerName = target.name;
    return manageKey(target.id, async () => {
      if ((await keyStore.status()).availability === 'unavailable') {
        throw new ChatError(`Protected storage is unavailable. The ${providerName} API key cannot be saved.`);
      }
      if (!ctx.window.isFocused()) throw new ChatError('Activate AI-Bava-Coder-2 before entering an API key.');
      const key = await promptForProviderKey(ctx.window, target);
      if (key !== null) {
        await keyStore.replace(key);
        ctx.runs.stop();
        try {
          await syncProviderCatalog(target.id);
        } catch (error) {
          return error instanceof ChatError ? error.message : `Key saved, but could not load ${providerName} models.`;
        }
      }
      return undefined;
    });
  }

  async function removeKeyFor(providerId: ProviderId): Promise<NvidiaKeyResult> {
    const target = ctx.providerRegistry.get(providerId);
    if (!target) throw new ChatError('Select a configured AI provider.');
    const keyStore = ctx.credentials.for(target.id, target.name);
    const providerName = target.name;
    return manageKey(target.id, async () => {
      const confirmation = await dialog.showMessageBox(ctx.window, {
        type: 'question',
        title: `Remove ${providerName} API key`,
        message: `Remove the saved ${providerName} API key?`,
        buttons: ['Cancel', 'Remove'],
        defaultId: 0,
        cancelId: 0,
      });
      if (confirmation.response === 1) {
        ctx.providerRefreshes.get(providerId)?.abort();
        await keyStore.remove();
        ctx.runs.stop();
      }
      return undefined;
    });
  }

  ipcMain.handle('desktop:replace-nvidia-key', (event, ...args: unknown[]) => {
    ctx.validate(event, args, 0);
    return replaceKeyFor('nvidia');
  });

  ipcMain.handle('desktop:remove-nvidia-key', (event, ...args: unknown[]) => {
    ctx.validate(event, args, 0);
    return removeKeyFor('nvidia');
  });

  ipcMain.handle('desktop:replace-provider-key', (event, ...args: unknown[]) => {
    ctx.validate(event, args, 1);
    const target = ctx.providerRegistry.get(args[0]);
    if (!target) throw new ChatError('Select a configured AI provider.');
    return replaceKeyFor(target.id);
  });

  ipcMain.handle('desktop:remove-provider-key', (event, ...args: unknown[]) => {
    ctx.validate(event, args, 1);
    const target = ctx.providerRegistry.get(args[0]);
    if (!target) throw new ChatError('Select a configured AI provider.');
    return removeKeyFor(target.id);
  });

  ipcMain.handle('desktop:test-provider', async (event, ...args: unknown[]): Promise<ProviderTestResult> => {
    ctx.validate(event, args, 1);
    const target = ctx.providerRegistry.get(args[0]);
    if (!target) throw new ChatError('Select a configured AI provider.');
    const providerId = target.id;
    try {
      await syncProviderCatalog(providerId);
      const state = await ctx.snapshot();
      return { ok: true, status: state.providerConnections[providerId], state };
    } catch (error) {
      return {
        ok: false,
        status: ctx.catalog.connections([providerId])[providerId] ?? null,
        error: error instanceof ChatError ? error.message : `Could not connect to ${target.name}.`,
      };
    }
  });

  ipcMain.handle('desktop:add-provider', async (event, ...args: unknown[]): Promise<ProviderMutationResult> => {
    ctx.validate(event, args, 1);
    if (changingKey || ctx.isSavingSettings()) return { ok: false, error: 'Wait for the pending settings operation to finish.' };
    if (!isRecord(args[0])) return { ok: false, error: 'Invalid provider configuration.' };
    try {
      const added = await ctx.providerRegistry.add({
        ...(typeof args[0].presetId === 'string' && { presetId: args[0].presetId }),
        name: typeof args[0].name === 'string' ? args[0].name : '',
        ...(typeof args[0].baseUrl === 'string' && { baseUrl: args[0].baseUrl }),
      });
      const state = await ctx.snapshot();
      const summary = state.providers.find((item) => item.id === added.id);
      return { ok: true, ...(summary ? { provider: summary } : {}), state };
    } catch (error) {
      return { ok: false, error: error instanceof ChatError ? error.message : 'Could not add the AI provider.' };
    }
  });

  ipcMain.handle('desktop:remove-provider', async (event, ...args: unknown[]): Promise<ProviderMutationResult> => {
    ctx.validate(event, args, 1);
    if (changingKey || ctx.isSavingSettings()) return { ok: false, error: 'Wait for the pending settings operation to finish.' };
    const target = ctx.providerRegistry.get(args[0]);
    if (!target || target.builtin) {
      return { ok: false, error: 'Built-in NVIDIA and OpenRouter providers cannot be removed.' };
    }
    if (ctx.removingProviders.has(target.id)) return { ok: false, error: 'This provider is already being removed.' };
    ctx.removingProviders.add(target.id);
    try {
      const confirmation = await dialog.showMessageBox(ctx.window, {
        type: 'question',
        title: `Remove ${target.name}`,
        message: `Remove provider "${target.name}"?`,
        detail: 'This deletes the provider entry, its saved API key, and its cached model list.',
        buttons: ['Cancel', 'Remove'],
        defaultId: 0,
        cancelId: 0,
      });
      if (confirmation.response !== 1) return { ok: false };
      if (changingKey || ctx.isSavingSettings()) return { ok: false, error: 'Wait for the pending settings operation to finish.' };
      ctx.providerRefreshes.get(target.id)?.abort();
      ctx.runs.stop();
      await ctx.credentials.remove(target.id);
      await ctx.catalog.removeProvider(target.id);
      await ctx.providerRegistry.remove(target.id);
      await ctx.store.resetProviderModel(target.id, defaultAiModel);
      return { ok: true, state: await ctx.snapshot() };
    } catch (error) {
      return { ok: false, error: error instanceof ChatError ? error.message : `Could not remove ${target.name}.` };
    } finally {
      ctx.removingProviders.delete(target.id);
    }
  });
}
