import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { ProviderConfig, ProviderId } from '../index.cjs';
import {
  isBuiltinProviderId,
  isProviderId,
  normalizeProviderBaseUrl,
  providerPresets,
  providers as builtinProviders,
} from '../index.cjs';
import type { AddProviderInput, ProviderSummary } from '../../../shared/contracts/desktop-api.cjs';
import { ChatError, isRecord } from '../contract/llm-provider.cjs';

export interface StoredProviderEntry {
  id: ProviderId;
  name: string;
  baseUrl: string;
  presetId?: string;
  createdAt: number;
}

interface StoredProviders {
  version: 1;
  custom: StoredProviderEntry[];
}

export function validateProviderName(rawName: string): string {
  const name = rawName.replace(/\s+/g, ' ').trim();
  if (name.length < 2 || name.length > 40 || /[\x00-\x1f\x7f<>]/.test(name)) {
    throw new ChatError('Enter a provider name between 2 and 40 characters.');
  }
  return name;
}

export function toProviderConfig(entry: StoredProviderEntry): ProviderConfig {
  return {
    id: entry.id,
    name: entry.name,
    baseUrl: entry.baseUrl,
    endpoint: `${entry.baseUrl}/chat/completions`,
    modelsEndpoint: `${entry.baseUrl}/models`,
    headers: { 'X-Title': 'AI-Bava-Coder-2' },
    builtin: false,
    presetId: entry.presetId,
  };
}

function nextProviderSlug(base: string, existing: ReadonlySet<string>): ProviderId {
  let clean = base.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 26);
  if (!/^[a-z]/.test(clean)) clean = `custom-${clean || 'api'}`;
  if (clean.length < 2) clean = `${clean}-api`;
  if (clean === 'all' || clean === 'nvidia' || clean === 'openrouter') clean = `custom-${clean}`;
  let candidate = clean.slice(0, 32);
  let suffix = 2;
  while (existing.has(candidate) || !isProviderId(candidate)) {
    const tail = `-${suffix++}`;
    candidate = `${clean.slice(0, 32 - tail.length)}${tail}`;
  }
  return candidate;
}

function parseEntry(raw: unknown): StoredProviderEntry | undefined {
  if (!isRecord(raw) || !isProviderId(raw.id) || isBuiltinProviderId(raw.id) ||
      typeof raw.name !== 'string' || typeof raw.baseUrl !== 'string') {
    return undefined;
  }
  try {
    const name = validateProviderName(raw.name);
    const baseUrl = normalizeProviderBaseUrl(raw.baseUrl);
    const presetId = typeof raw.presetId === 'string' && raw.presetId.trim() ? raw.presetId.trim() : undefined;
    const createdAt = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : 0;
    return { id: raw.id, name, baseUrl, ...(presetId ? { presetId } : {}), createdAt };
  } catch {
    return undefined;
  }
}

export class ProviderRegistryStore {
  private custom: StoredProviderEntry[] = [];
  private pendingWrite: Promise<void> = Promise.resolve();

  constructor(private readonly path: string) {}

  async load(): Promise<void> {
    try {
      const parsed: unknown = JSON.parse(await readFile(this.path, 'utf8'));
      if (!isRecord(parsed) || parsed.version !== 1 || !Array.isArray(parsed.custom)) return;
      const seen = new Set<string>(['nvidia', 'openrouter', 'all']);
      const entries: StoredProviderEntry[] = [];
      for (const item of parsed.custom) {
        const entry = parseEntry(item);
        if (!entry || seen.has(entry.id)) continue;
        seen.add(entry.id);
        entries.push(entry);
      }
      this.custom = entries;
    } catch {
      // No custom providers file yet; start cleanly with built-in providers.
    }
  }

  private async persist(nextCustom: StoredProviderEntry[]): Promise<void> {
    const nextData: StoredProviders = { version: 1, custom: nextCustom };
    const tempPath = `${this.path}.${randomUUID()}.tmp`;
    await mkdir(dirname(this.path), { recursive: true });
    try {
      await writeFile(tempPath, `${JSON.stringify(nextData, null, 2)}\n`, { flag: 'wx' });
      await rename(tempPath, this.path);
      this.custom = nextCustom;
    } catch (error) {
      await unlink(tempPath).catch(() => undefined);
      throw error;
    }
  }

  private update<T>(change: () => Promise<T>): Promise<T> {
    const write = this.pendingWrite.then(change);
    this.pendingWrite = write.then(() => undefined, () => undefined);
    return write;
  }

  list(): ProviderConfig[] {
    return [
      { ...builtinProviders.nvidia, builtin: true },
      { ...builtinProviders.openrouter, builtin: true },
      ...this.custom.map(toProviderConfig),
    ];
  }

  summaries(): ProviderSummary[] {
    return this.list().map((item) => ({
      id: item.id,
      name: item.name,
      baseUrl: item.baseUrl ?? item.endpoint.replace(/\/chat\/completions$/, ''),
      builtin: item.builtin !== false && isBuiltinProviderId(item.id),
      ...(item.presetId ? { presetId: item.presetId } : {}),
    }));
  }

  get(id: unknown): ProviderConfig | undefined {
    if (!isProviderId(id)) return undefined;
    if (isBuiltinProviderId(id)) return { ...builtinProviders[id], builtin: true };
    const found = this.custom.find((entry) => entry.id === id);
    return found ? toProviderConfig(found) : undefined;
  }

  add(input: AddProviderInput): Promise<ProviderConfig> {
    return this.update(async () => {
      if (!isRecord(input)) throw new ChatError('Invalid provider configuration.');
      const preset = typeof input.presetId === 'string' && input.presetId && input.presetId !== 'custom'
        ? providerPresets.find((item) => item.id === input.presetId)
        : undefined;
      if (typeof input.presetId === 'string' && input.presetId && input.presetId !== 'custom' && !preset) {
        throw new ChatError('Selected provider preset was not found.');
      }
      const name = validateProviderName(
        typeof input.name === 'string' && input.name.trim() ? input.name : (preset?.name ?? ''),
      );
      const rawUrl = typeof input.baseUrl === 'string' && input.baseUrl.trim() ? input.baseUrl : (preset?.baseUrl ?? '');
      const baseUrl = normalizeProviderBaseUrl(rawUrl);
      if (this.list().some((item) => item.name.toLowerCase() === name.toLowerCase())) {
        throw new ChatError(`A provider named "${name}" already exists.`);
      }
      const existingIds = new Set(this.list().map((item) => item.id));
      const slugSeed = preset && !existingIds.has(preset.id) ? preset.id : name;
      const id = nextProviderSlug(slugSeed, existingIds);
      const entry: StoredProviderEntry = {
        id,
        name,
        baseUrl,
        ...(preset ? { presetId: preset.id } : {}),
        createdAt: Date.now(),
      };
      const nextCustom = [...this.custom, entry];
      await this.persist(nextCustom);
      return toProviderConfig(entry);
    });
  }

  remove(id: unknown): Promise<void> {
    return this.update(async () => {
      if (!isProviderId(id) || isBuiltinProviderId(id)) {
        throw new ChatError('Built-in NVIDIA and OpenRouter providers cannot be removed.');
      }
      const nextCustom = this.custom.filter((entry) => entry.id !== id);
      if (nextCustom.length === this.custom.length) {
        throw new ChatError('Selected provider was not found.');
      }
      await this.persist(nextCustom);
    });
  }
}
