import { randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';
import { gunzipSync, gzipSync } from 'node:zlib';
import { ChatError, isRecord } from '../../../shared/utils/errors.cjs';
import type { ChangeBatch, CodingRecord, FileEdit, HistorySummary } from '../../../shared/types/agent/index.cjs';

export type { ChangeBatch, CodingRecord, HistorySummary };

interface JournalEncryption {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(value: string): Promise<Buffer>;
  decryptStringAsync(value: Buffer): Promise<{ result: string }>;
}

export const maxRecords = 12;
export const maxBytes = 16 * 1024 * 1024;
const compressedPrefix = 'gz:';

function isProtectedRecord(entry: CodingRecord, currentId?: string): boolean {
  return entry.id === currentId || entry.batch?.phase === 'prepared' || entry.batch?.phase === 'undoing';
}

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
      const jsonText = result.startsWith(compressedPrefix)
        ? gunzipSync(Buffer.from(result.slice(compressedPrefix.length), 'base64')).toString('utf8')
        : result;
      const data: unknown = JSON.parse(jsonText);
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

  private async encode(records: CodingRecord[]): Promise<Buffer> {
    const payload = compressedPrefix + gzipSync(Buffer.from(JSON.stringify(records), 'utf8')).toString('base64');
    return this.encryption.encryptStringAsync(payload);
  }

  save(record: CodingRecord): Promise<void> {
    const snapshot = structuredClone(record);
    const write = this.pending.catch(() => undefined).then(async () => {
      const records = await this.load();
      const index = records.findIndex(({ id }) => id === snapshot.id);
      if (index >= 0) records[index] = snapshot;
      else records.push(snapshot);

      while (records.length > maxRecords) {
        const removable = records.findIndex((entry) => !isProtectedRecord(entry, snapshot.id));
        if (removable < 0) throw new ChatError('Recover pending edits before starting another coding session.');
        records.splice(removable, 1);
      }
      let bytes = await this.encode(records);
      while (bytes.length > maxBytes) {
        const removable = records.findIndex((entry) => !isProtectedRecord(entry, snapshot.id));
        if (removable >= 0) {
          records.splice(removable, 1);
          bytes = await this.encode(records);
          continue;
        }
        const current = records.find((entry) => entry.id === snapshot.id);
        if (current?.earlierBatches?.length) {
          current.earlierBatches.shift();
          bytes = await this.encode(records);
          continue;
        }
        throw new ChatError('Coding Agent history reached its storage limit.');
      }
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
