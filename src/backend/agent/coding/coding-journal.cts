import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { ChatError, isRecord } from '../../providers/llm-provider.cjs';
import type { FileEdit } from './change-proposals.cjs';

export interface ChangeBatch {
  identity: string;
  phase: 'prepared' | 'applied' | 'undoing' | 'undone';
  edits: FileEdit[];
}

export interface CodingRecord {
  id: string;
  workspace: string;
  at: number;
  prompt: string;
  status: 'running' | 'completed' | 'partial' | 'stopped' | 'error';
  actions: string[];
  batch?: ChangeBatch;
  earlierBatches?: ChangeBatch[];
}

export type HistorySummary = Omit<CodingRecord, 'batch' | 'earlierBatches'> & {
  recovery?: ChangeBatch['phase'];
  paths: string[];
};

interface JournalEncryption {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(value: string): Promise<Buffer>;
  decryptStringAsync(value: Buffer): Promise<{ result: string }>;
}

export const maxRecords = 12;
export const maxBytes = 4 * 1024 * 1024;

export class CodingJournal {
  private pending: Promise<unknown> = Promise.resolve();

  constructor(private readonly path: string, private readonly encryption: JournalEncryption) {}

  private async load(): Promise<CodingRecord[]> {
    if (process.platform !== 'win32' || !(await this.encryption.isAsyncEncryptionAvailable())) {
      throw new ChatError('Protected Coding Agent history is unavailable.');
    }
    try {
      if ((await stat(this.path)).size > maxBytes) throw new Error('Oversize coding history');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new ChatError('Could not inspect the Coding Agent journal.');
    }
    try {
      const bytes = await readFile(this.path);
      if (bytes.length > maxBytes) throw new Error('Oversize coding history');
      const { result } = await this.encryption.decryptStringAsync(bytes);
      const data: unknown = JSON.parse(result);
      if (!Array.isArray(data) || data.length > maxRecords ||
          data.some((entry: unknown) => !isRecord(entry) || typeof entry.id !== 'string' ||
            typeof entry.workspace !== 'string' || typeof entry.prompt !== 'string' ||
            !Array.isArray(entry.actions))) throw new Error('Invalid coding history');
      return data as CodingRecord[];
    } catch {
      throw new ChatError('The protected Coding Agent journal could not be opened.');
    }
  }

  async list(workspace: string): Promise<HistorySummary[]> {
    await this.pending.catch(() => undefined);
    return (await this.load()).filter((record) => record.workspace === workspace).reverse().map(({ batch, earlierBatches, ...record }) => ({
      ...record, recovery: batch?.phase,
      paths: [...new Set([...(earlierBatches ?? []), ...(batch ? [batch] : [])].flatMap(({ edits }) => edits.map(({ path }) => path)))],
    }));
  }

  async latestBatch(workspace: string): Promise<CodingRecord | undefined> {
    await this.pending.catch(() => undefined);
    return (await this.load()).reverse().find((record) => record.workspace === workspace && record.batch && record.batch.phase !== 'undone');
  }

  save(record: CodingRecord): Promise<void> {
    const snapshot = structuredClone(record);
    const write = this.pending.catch(() => undefined).then(async () => {
      const records = await this.load();
      const index = records.findIndex(({ id }) => id === snapshot.id);
      if (index >= 0) records[index] = snapshot;
      else records.push(snapshot);

      while (records.length > maxRecords) {
        const removable = records.findIndex((entry) => entry.id !== snapshot.id && entry.batch?.phase !== 'prepared' &&
          entry.batch?.phase !== 'undoing');
        if (removable < 0) throw new ChatError('Recover pending edits before starting another coding session.');
        records.splice(removable, 1);
      }
      const bytes = await this.encryption.encryptStringAsync(JSON.stringify(records));
      if (bytes.length > maxBytes) throw new ChatError('Coding Agent history reached its storage limit.');
      const temporary = this.path + '.' + randomUUID() + '.tmp';
      await mkdir(dirname(this.path), { recursive: true });
      try {
        const file = await open(temporary, 'wx', 0o600);
        try { await file.writeFile(bytes); await file.sync(); }
        finally { await file.close(); }
        await rename(temporary, this.path);
      } catch {
        await unlink(temporary).catch(() => undefined);
        throw new ChatError('Could not save the protected Coding Agent journal.');
      }
    });
    this.pending = write;
    return write;
  }
}
