import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { NvidiaKeyStatus } from '../../../shared/contracts/desktop-api.cjs';
import { ChatError } from '../contract/llm-provider.cjs';
import { isBuiltinProviderId, isProviderId, normalizeApiKey, providers } from '../index.cjs';
import type { ProviderId } from '../index.cjs';

interface KeyEncryption {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(value: string): Promise<Buffer>;
  decryptStringAsync(value: Buffer): Promise<{ result: string }>;
}

function isMissing(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

export class NvidiaKeyStore {
  private readonly unavailable: string;
  private readonly unreadable: string;

  constructor(
    private readonly path: string,
    private readonly encryption: KeyEncryption,
    private readonly providerName = 'NVIDIA',
  ) {
    this.unavailable = `Protected storage is unavailable. The ${providerName} API key cannot be used or saved.`;
    this.unreadable = `The saved ${providerName} API key could not be read. Replace it in Settings.`;
  }

  private async available(): Promise<boolean> {
    // The Windows build uses DPAPI. Do not accept a platform with a plaintext-backed fallback.
    return process.platform === 'win32' && await this.encryption.isAsyncEncryptionAvailable().catch(() => false);
  }

  async status(): Promise<NvidiaKeyStatus> {
    let saved = false;
    try {
      const file = await stat(this.path);
      saved = true;
      if (!file.isFile() || file.size === 0) return { saved, availability: 'unreadable' };
    } catch (error) {
      if (!isMissing(error)) return { saved, availability: 'unreadable' };
    }
    return { saved, availability: await this.available() ? 'available' : 'unavailable' };
  }

  async read(): Promise<string | null> {
    let encrypted: Buffer;
    try {
      encrypted = await readFile(this.path);
    } catch (error) {
      if (isMissing(error)) return null;
      throw new ChatError(this.unreadable);
    }
    if (!(await this.available())) throw new ChatError(this.unavailable);
    try {
      const { result } = await this.encryption.decryptStringAsync(encrypted);
      return normalizeApiKey(result, this.providerName);
    } catch {
      throw new ChatError(this.unreadable);
    }
  }

  async replace(value: string): Promise<void> {
    if (!(await this.available())) throw new ChatError(this.unavailable);
    const key = normalizeApiKey(value, this.providerName);
    const pendingPath = `${this.path}.${randomUUID()}.tmp`;
    try {
      const encrypted = await this.encryption.encryptStringAsync(key);
      await mkdir(dirname(this.path), { recursive: true });
      await writeFile(pendingPath, encrypted, { flag: 'wx', mode: 0o600 });
      await rename(pendingPath, this.path);
    } catch {
      await unlink(pendingPath).catch(() => undefined);
      throw new ChatError(`Could not save the ${this.providerName} API key in protected storage.`);
    }
  }

  async remove(): Promise<void> {
    try {
      await unlink(this.path);
    } catch (error) {
      if (!isMissing(error)) throw new ChatError(`Could not remove the saved ${this.providerName} API key.`);
    }
  }
}

export class ProviderKeyStore {
  private readonly stores = new Map<ProviderId, NvidiaKeyStore>();

  constructor(
    private readonly directory: string,
    private readonly encryption: KeyEncryption,
  ) {
    this.stores.set('nvidia', new NvidiaKeyStore(join(directory, 'nvidia-key.bin'), encryption, providers.nvidia.name));
    this.stores.set('openrouter', new NvidiaKeyStore(join(directory, 'openrouter-key.bin'), encryption, providers.openrouter.name));
  }

  private filePath(provider: ProviderId): string {
    if (provider === 'nvidia') return join(this.directory, 'nvidia-key.bin');
    if (provider === 'openrouter') return join(this.directory, 'openrouter-key.bin');
    return join(this.directory, `provider-${provider}-key.bin`);
  }

  for(provider: ProviderId, providerName?: string): NvidiaKeyStore {
    if (!isProviderId(provider)) throw new ChatError('Select a supported AI provider.');
    const resolvedName = providerName ?? (isBuiltinProviderId(provider) ? providers[provider].name : undefined);
    const existing = this.stores.get(provider);
    if (existing && (!resolvedName || existing['providerName'] === resolvedName)) return existing;
    const store = new NvidiaKeyStore(
      this.filePath(provider),
      this.encryption,
      resolvedName ?? provider,
    );
    this.stores.set(provider, store);
    return store;
  }

  async statuses(providerList: readonly { id: ProviderId; name: string }[] = [providers.nvidia, providers.openrouter]): Promise<Record<string, NvidiaKeyStatus>> {
    const entries = await Promise.all(
      providerList.map(async ({ id, name }) => [id, await this.for(id, name).status()] as const),
    );
    return Object.fromEntries(entries);
  }

  async readAll(providerList: readonly { id: ProviderId; name: string }[]): Promise<string[]> {
    const keys = await Promise.all(providerList.map(({ id, name }) => this.read(id, name).catch(() => null)));
    return keys.filter((key): key is string => Boolean(key));
  }

  read(provider: ProviderId = 'nvidia', providerName?: string): Promise<string | null> {
    return this.for(provider, providerName).read();
  }

  async remove(provider: ProviderId): Promise<void> {
    await this.for(provider).remove();
    if (provider !== 'nvidia' && provider !== 'openrouter') this.stores.delete(provider);
  }
}
