import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { ModelSpec, ProviderId } from '../index.cjs';
import { aiModelLabels, aiModels, isProviderId, isValidModelId, modelSpec, modelSpecs, providerOfModel, selectWorkspaceModel } from '../index.cjs';
import type { ProviderConnectionStatus, ProviderModelEntry } from '../../../shared/contracts/desktop-api.cjs';
import { isRecord } from '../contract/llm-provider.cjs';

interface StoredCatalog {
  version: 1;
  providers: Record<string, { checkedAt: number; models: ModelSpec[] }>;
}

function parseEntry(raw: unknown): ModelSpec | undefined {
  if (!isRecord(raw) || !isValidModelId(raw.id) || typeof raw.apiModel !== 'string' || !raw.apiModel.trim() ||
      !isProviderId(raw.provider) || typeof raw.label !== 'string' || !raw.label.trim() ||
      typeof raw.tools !== 'boolean' || typeof raw.vision !== 'boolean') {
    return undefined;
  }
  return {
    id: raw.id,
    apiModel: raw.apiModel,
    provider: raw.provider,
    label: raw.label,
    tools: raw.tools,
    vision: raw.vision,
    ...(typeof raw.free === 'boolean' ? { free: raw.free } : {}),
    ...(typeof raw.contextLength === 'number' && Number.isSafeInteger(raw.contextLength) && raw.contextLength > 0 ? { contextLength: raw.contextLength } : {}),
    ...(typeof raw.maxOutputTokens === 'number' && Number.isSafeInteger(raw.maxOutputTokens) && raw.maxOutputTokens > 0 ? { maxOutputTokens: raw.maxOutputTokens } : {}),
    ...(raw.outputTokenParameter === 'max_tokens' || raw.outputTokenParameter === 'max_completion_tokens' ? { outputTokenParameter: raw.outputTokenParameter } : {}),
    ...(isRecord(raw.extraBody) ? { extraBody: raw.extraBody } : {}),
  };
}

export class ProviderCatalogStore {
  private data: StoredCatalog = { version: 1, providers: {} };
  private pendingWrite: Promise<void> = Promise.resolve();

  constructor(private readonly path: string) {}

  async load(): Promise<void> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.path, 'utf8'));
      if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.providers)) return;
      const providers: StoredCatalog['providers'] = {};
      for (const [providerId, entry] of Object.entries(parsed.providers)) {
        if (!isProviderId(providerId) || !isRecord(entry) || typeof entry.checkedAt !== 'number' || !Array.isArray(entry.models)) continue;
        const models = entry.models.map(parseEntry).filter((item): item is ModelSpec =>
          item !== undefined && item.provider === providerId && providerOfModel(item.id) === providerId);
        if (models.length) providers[providerId] = { checkedAt: entry.checkedAt, models };
      }
      this.data = { version: 1, providers };
    } catch {
      // Fall back cleanly to built-in model presets if no catalog exists yet.
    }
  }

  private update(transform: (current: StoredCatalog) => StoredCatalog | undefined): Promise<void> {
    const write = this.pendingWrite.then(async () => {
      const nextData = transform(this.data);
      if (!nextData) return;
      const tempPath = `${this.path}.${randomUUID()}.tmp`;
      await mkdir(dirname(this.path), { recursive: true });
      try {
        await writeFile(tempPath, `${JSON.stringify(nextData, null, 2)}\n`, { flag: 'wx' });
        await rename(tempPath, this.path);
        this.data = nextData;
      } catch (error) {
        await unlink(tempPath).catch(() => undefined);
        throw error;
      }
    });
    this.pendingWrite = write.catch(() => undefined);
    return write;
  }

  saveProvider(provider: ProviderId, models: ModelSpec[], checkedAt = Date.now(), isCurrent = () => true): Promise<void> {
    return this.update((current) => {
      if (!isCurrent() || (current.providers[provider]?.checkedAt ?? 0) > checkedAt) return undefined;
      return { version: 1, providers: { ...current.providers, [provider]: { checkedAt, models } } };
    });
  }

  removeProvider(provider: ProviderId): Promise<void> {
    return this.update((current) => {
      if (!Object.hasOwn(current.providers, provider)) return undefined;
      const providers = { ...current.providers };
      delete providers[provider];
      return { version: 1, providers };
    });
  }

  resolve(modelId: string, providerNameLookup?: (providerId: ProviderId) => string | undefined): ModelSpec {
    for (const entry of Object.values(this.data.providers)) {
      const found = entry.models.find((m) => m.id === modelId);
      if (found) return found;
    }
    const spec = modelSpec(modelId);
    const customName = providerNameLookup?.(spec.provider);
    return customName ? modelSpec(modelId, undefined, customName) : spec;
  }

  allSpecs(activeProviderIds: readonly ProviderId[] = [...new Set(['nvidia', 'openrouter', ...Object.keys(this.data.providers)])]): ModelSpec[] {
    const combined = new Map<string, ModelSpec>();
    for (const providerId of activeProviderIds) {
      const cached = this.data.providers[providerId]?.models;
      if (cached?.length) {
        for (const item of cached) combined.set(item.id, item);
      } else {
        for (const id of aiModels) {
          const spec = modelSpecs[id]!;
          if (spec.provider === providerId) combined.set(spec.id, spec);
        }
      }
    }
    return [...combined.values()].sort((a, b) => {
      if (Boolean(a.free) !== Boolean(b.free)) return a.free ? -1 : 1;
      const aBuiltin = Object.hasOwn(modelSpecs, a.id) ? 0 : 1;
      const bBuiltin = Object.hasOwn(modelSpecs, b.id) ? 0 : 1;
      if (aBuiltin !== bBuiltin) return aBuiltin - bBuiltin;
      return a.label.localeCompare(b.label);
    });
  }

  entries(activeProviderIds?: readonly ProviderId[]): ProviderModelEntry[] {
    return this.allSpecs(activeProviderIds).map(({ id, provider, label, free, tools, vision, contextLength }) => ({
      id,
      provider,
      label,
      free: Boolean(free),
      tools,
      vision,
      ...(contextLength ? { contextLength } : {}),
    }));
  }

  labels(activeProviderIds?: readonly ProviderId[]): Record<string, string> {
    const record: Record<string, string> = { ...aiModelLabels };
    for (const spec of this.allSpecs(activeProviderIds)) record[spec.id] = spec.label;
    return record;
  }

  workspaceMap(activeProviderIds?: readonly ProviderId[]): Record<string, string> {
    const specs = this.allSpecs(activeProviderIds);
    const lookup = new Map(specs.map((spec) => [spec.id, spec]));
    return Object.fromEntries(specs.map((spec) => [spec.id, selectWorkspaceModel(spec.id, true, lookup)]));
  }

  connections(activeProviderIds: readonly ProviderId[] = [...new Set(['nvidia', 'openrouter', ...Object.keys(this.data.providers)])]): Record<string, ProviderConnectionStatus> {
    const summarize = (providerId: ProviderId): ProviderConnectionStatus => {
      const entry = this.data.providers[providerId];
      if (!entry) return null;
      return {
        checkedAt: entry.checkedAt,
        total: entry.models.length,
        freeCount: entry.models.filter((m) => m.free).length,
        toolCount: entry.models.filter((m) => m.tools).length,
      };
    };
    return Object.fromEntries(activeProviderIds.map((id) => [id, summarize(id)]));
  }
}
