import { randomUUID } from 'node:crypto';
import { copyFile, mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import {
  memoryFields, type AttachmentInfo, type ChatApproval, type ChatAttempt, type ChatDocument, type ChatHeader, type ChatTarget,
  type ChatLibrary, type ChatMode, type ChatSearchResult, type ChatTurnRecord, type ContextSource,
  type ProjectMemory, type StoredAttachment,
} from './chat-data.cjs';
import { ChatError, isRecord } from '../providers/contract/llm-provider.cjs';
import { cloneMetrics, mergeMetrics, type ChatMetrics } from '../../shared/utils/metrics.cjs';
import { isAiModel } from '../providers/index.cjs';

export const chatPageSize = 60;
const maxSnapshotBytes = 24 * 1024 * 1024;
const maxProjectBytes = 128 * 1024 * 1024;
const maxChats = 200;
const maxTurns = 1000;
const maxAttempts = 12;
const idPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const emptyMemory = () => Object.fromEntries(memoryFields.map((key) => [key, ''])) as ProjectMemory;
const isId = (value: unknown): value is string => typeof value === 'string' && idPattern.test(value);
export const isChatMode = (value: unknown): value is ChatMode =>
  value === 'demo' || value === 'chat' || value === 'inspect' || value === 'coding';

interface Encryption {
  isAsyncEncryptionAvailable(): Promise<boolean>;
  encryptStringAsync(value: string): Promise<Buffer>;
  decryptStringAsync(value: Buffer): Promise<{ result: string }>;
}

interface Project {
  id: string;
  path: string | null;
  rootIdentity: string | null;
  active: string | null;
  memory: ProjectMemory;
  useHistory: boolean;
  historyOptInVersion?: 1;
  filesChangedAt?: number;
  memoryReviewedAt?: number;
}

interface Catalog { version: 1; projects: Project[] }
type StoredChat = Omit<ChatDocument, 'attachments'> & {
  version: 1;
  attachments: AttachmentInfo[];
  files: StoredAttachment[];
};

const isAttachment = (value: unknown): value is AttachmentInfo => isRecord(value) && isId(value.id) &&
  typeof value.name === 'string' && typeof value.mime === 'string' && typeof value.size === 'number' && value.size > 0 &&
  typeof value.parts === 'number' && Number.isSafeInteger(value.parts) && value.parts > 0 &&
  typeof value.part === 'number' && Number.isSafeInteger(value.part) && value.part >= 0 && value.part < value.parts;

function isMetrics(value: unknown): value is ChatMetrics {
  return isRecord(value) &&
    ['activeMs', 'llmMs', 'toolMs', 'requests', 'succeeded', 'errors', 'retries',
      'inputTokens', 'outputTokens', 'totalTokens', 'cachedTokens', 'costUsd'].every((k) =>
      typeof value[k] === 'number' && Number.isFinite(value[k]) && (value[k] as number) >= 0) &&
    typeof value.hasTokenUsage === 'boolean' &&
    typeof value.hasCost === 'boolean' &&
    typeof value.freeOnly === 'boolean' &&
    Array.isArray(value.models) && value.models.every((m: unknown) => typeof m === 'string');
}

function isAttempt(value: unknown): value is ChatAttempt {
  if (!isRecord(value) || !isId(value.id) || !isId(value.messageId) || typeof value.text !== 'string' || !isAiModel(value.model) ||
      !['running', 'completed', 'partial', 'error', 'stopped', 'interrupted'].includes(String(value.status)) ||
      !isChatMode(value.mode) || !Array.isArray(value.context) || !Array.isArray(value.sources) || !isRecord(value.limits)) return false;
  return value.context.every((item: unknown) => isRecord(item) && typeof item.content === 'string' &&
    (item.role === 'user' || item.role === 'assistant')) &&
    value.sources.every((item: unknown) => isRecord(item) && typeof item.text === 'string' && typeof item.title === 'string' &&
      (item.chatId === undefined || isId(item.chatId)) && (item.messageId === undefined || isId(item.messageId))) &&
    (value.updates === undefined || Array.isArray(value.updates) && value.updates.every((item: unknown) => typeof item === 'string')) &&
    (value.metrics === undefined || isMetrics(value.metrics)) &&
    ['steps', 'calls', 'timeoutMs', 'readBytes', 'resultBytes', 'totalResultBytes', 'contextBytes'].every((key) => {
      const limits = value.limits as Record<string, unknown>;
      return typeof limits[key] === 'number' && Number.isSafeInteger(limits[key]) && limits[key] > 0;
    });
}

function isStoredChat(value: unknown): value is StoredChat {
  return isRecord(value) && value.version === 1 && isId(value.id) && isId(value.workspaceId) &&
    typeof value.title === 'string' && typeof value.draft === 'string' && isChatMode(value.mode) &&
    typeof value.createdAt === 'number' && typeof value.updatedAt === 'number' && typeof value.renamed === 'boolean' &&
    Array.isArray(value.attachments) && value.attachments.every(isAttachment) &&
    Array.isArray(value.files) && value.files.every((file: unknown) => isRecord(file) &&
      (file.image === undefined || typeof file.image === 'string') &&
      (file.textParts === undefined || (Array.isArray(file.textParts) && file.textParts.every((part: unknown) => typeof part === 'string'))) &&
      isAttachment(file)) &&
    (value.approvals === undefined || Array.isArray(value.approvals) && value.approvals.every((item: unknown) =>
      isRecord(item) && isId(item.id) && (item.requestId === undefined || isId(item.requestId)) &&
      typeof item.at === 'number' && Number.isSafeInteger(item.at) &&
      ['command', 'changes', 'test', 'undo'].includes(String(item.kind)) &&
      ['pending', 'approved', 'rejected', 'cancelled', 'interrupted'].includes(String(item.status)) &&
      (item.details === undefined || isRecord(item.details) && typeof item.details.title === 'string' &&
        Array.isArray(item.details.lines) && item.details.lines.every((line: unknown) => typeof line === 'string') &&
        (item.details.files === undefined || Array.isArray(item.details.files) && item.details.files.every((file: unknown) =>
          isRecord(file) && typeof file.path === 'string' && typeof file.operation === 'string' && Array.isArray(file.diff) &&
          file.diff.every((line: unknown) => isRecord(line) && ['same', 'added', 'removed'].includes(String(line.kind)) && typeof line.text === 'string')))) &&
      (item.result === undefined || isRecord(item.result) && typeof item.result.status === 'string' &&
        (item.result.exitCode === undefined || Number.isInteger(item.result.exitCode))))) &&
    (value.metrics === undefined || isMetrics(value.metrics)) &&
    Array.isArray(value.turns) && value.turns.every((turn: unknown) => isRecord(turn) && isId(turn.id) &&
      typeof turn.text === 'string' && typeof turn.at === 'number' && Array.isArray(turn.attachments) &&
      turn.attachments.every(isAttachment) && Array.isArray(turn.attempts) &&
      turn.attempts.every(isAttempt));
}

function isCatalog(value: unknown): value is Catalog {
  return isRecord(value) && value.version === 1 && Array.isArray(value.projects) &&
    value.projects.every((project: unknown) => {
      if (!isRecord(project) || !isId(project.id) || (project.path !== null && typeof project.path !== 'string') ||
          (project.rootIdentity !== null && typeof project.rootIdentity !== 'string') ||
          (project.active !== null && !isId(project.active)) || typeof project.useHistory !== 'boolean') return false;
      const memory = project.memory;
      return isRecord(memory) && memoryFields.every((field) => typeof memory[field] === 'string');
    });
}

function header(chat: StoredChat): ChatHeader {
  const { id, workspaceId, title, createdAt, updatedAt, mode, renamed } = chat;
  return { id, workspaceId, title, createdAt, updatedAt, mode, renamed };
}

function attachmentInfo(file: StoredAttachment): AttachmentInfo {
  const { id, name, mime, size, parts, part } = file;
  return { id, name, mime, size, parts, part };
}

export class ChatLibraryStore {
  private catalog?: Catalog;
  private readonly chats = new Map<string, StoredChat>();
  private readonly sizes = new Map<string, number>();
  private project?: Project;
  private queue: Promise<unknown> = Promise.resolve();
  private warning?: string;
  private readonly restored = new Set<string>();

  constructor(private readonly folder: string, private readonly encryption: Encryption) {}

  serial<T>(operation: () => Promise<T>): Promise<T> {
    const task = this.queue.then(operation);
    this.queue = task.catch(() => undefined);
    return task;
  }

  private async read<T>(path: string, check: (data: unknown) => data is T): Promise<T | undefined> {
    let missing = 0;
    for (const file of [path, path + '.previous']) {
      try {
        if ((await stat(file)).size > maxSnapshotBytes) throw new Error('Oversize snapshot');
        const result = await this.encryption.decryptStringAsync(await readFile(file));
        const data: unknown = JSON.parse(result.result);
        if (!check(data)) throw new Error('Invalid snapshot');
        if (file !== path) {
          this.warning = 'A protected chat snapshot was restored from its backup.';
          this.restored.add(path);
        }
        return data;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') missing++;
      }
    }
    if (missing === 2) return undefined;
    throw new ChatError('A protected chat snapshot could not be opened. Its files were retained.', 'chat_storage');
  }

  private async write(path: string, value: unknown, retainPrevious = true): Promise<void> {
    if (!await this.encryption.isAsyncEncryptionAvailable()) {
      throw new ChatError('Protected chat storage is unavailable.', 'chat_storage');
    }
    const source = JSON.stringify(value);
    if (Buffer.byteLength(source) > maxSnapshotBytes - 4096) throw new ChatError('This chat reached its local storage limit.', 'chat_storage');
    const bytes = await this.encryption.encryptStringAsync(source);
    if (bytes.length > maxSnapshotBytes) throw new ChatError('This chat reached its local storage limit.', 'chat_storage');
    const temporary = path + '.' + randomUUID() + '.tmp';
    const backup = temporary + '.previous';
    try {
      await mkdir(dirname(path), { recursive: true });
      const handle = await open(temporary, 'wx', 0o600);
      try { await handle.writeFile(bytes); await handle.sync(); } finally { await handle.close(); }
      if (retainPrevious && !this.restored.has(path)) {
        try {
          await copyFile(path, backup);
          await rename(backup, path + '.previous');
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        }
      } else if (!retainPrevious) {
        try { await unlink(path + '.previous'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      }
      await rename(temporary, path);
      this.restored.delete(path);
    } catch {
      throw new ChatError('Could not save protected chat data. Try again.', 'chat_storage');
    } finally {
      await unlink(temporary).catch(() => undefined);
      await unlink(backup).catch(() => undefined);
    }
  }

  private catalogPath(): string { return join(this.folder, 'workspaces.bin'); }
  private chatPath(id: string): string { return join(this.folder, id + '.bin'); }

  async open(path: string | null, rootIdentity: string | null, defaultMode: ChatMode, resetActiveMode = false): Promise<void> {
    if (!this.catalog) {
      if (!await this.encryption.isAsyncEncryptionAvailable()) throw new ChatError('Protected chat storage is unavailable.', 'chat_storage');
      const catalog = await this.read(this.catalogPath(), isCatalog) ?? { version: 1, projects: [] };
      if (catalog.projects.some((project) => project.historyOptInVersion !== 1)) {
        const migrated: Catalog = { ...catalog, projects: catalog.projects.map((project) => project.historyOptInVersion === 1 ?
          project : { ...project, useHistory: false, historyOptInVersion: 1 }) };
        await this.write(this.catalogPath(), migrated);
        this.catalog = migrated;
      } else this.catalog = catalog;
    }
    const candidates = this.catalog.projects.filter((entry) => entry.path?.toLowerCase() === path?.toLowerCase());
    if (!rootIdentity && candidates.length > 1) throw new ChatError('This Workspace folder is offline and its saved identity is ambiguous.');
    const known = candidates.find((entry) => entry.rootIdentity === rootIdentity) ??
      candidates.find((entry) => !rootIdentity || !entry.rootIdentity);
    if (known && (known !== this.project || !this.chats.size)) {
      // Chat IDs are stored with the project so a deleted chat can never be rediscovered as an orphan.
      const ids = await this.read(this.projectPath(known.id), isProjectChats) ?? [];
      this.chats.clear();
      this.sizes.clear();
      for (const id of ids) {
        try {
          const chat = await this.read(this.chatPath(id), isStoredChat);
          if (!chat || chat.id !== id || chat.workspaceId !== known.id) throw new Error('Chat ownership mismatch');
          let interrupted = false;
          for (const approval of chat.approvals ?? []) {
            if (approval.status !== 'pending') continue;
            approval.status = 'interrupted';
            interrupted = true;
          }
          for (const turn of chat.turns) for (const attempt of turn.attempts) {
            if (attempt.status === 'running') {
              attempt.status = 'interrupted';
              attempt.notice = 'The previous application session ended during generation. Check History & Undo for file operations.';
              interrupted = true;
            }
          }
          this.chats.set(id, chat);
          this.sizes.set(id, Buffer.byteLength(JSON.stringify(chat)));
          if (interrupted) await this.write(this.chatPath(id), chat);
        } catch { this.warning = 'Some protected chats could not be restored. Their files were retained.'; }
      }
    }
    if (!known) {
      const project: Project = { id: randomUUID(), path, rootIdentity, active: null, memory: emptyMemory(), useHistory: false, historyOptInVersion: 1 };
      const catalog: Catalog = { version: 1, projects: [...this.catalog.projects, project] };
      await this.write(this.catalogPath(), catalog);
      this.catalog = catalog;
      this.chats.clear();
      this.sizes.clear();
      this.project = project;
    } else {
      this.project = known;
      if (!known.rootIdentity && rootIdentity) await this.updateProject({ rootIdentity });
    }
    if (!this.chats.size) await this.create(defaultMode);
    else if (!this.project?.active || !this.chats.has(this.project.active)) await this.select(sorted(this.chats)[0]!.id);
    if (resetActiveMode) {
      const { active, id } = this.project!;
      const chat = this.require(active!, id);
      if (chat.mode !== defaultMode) await this.edit(chat.id, id, (entry) => { entry.mode = defaultMode; });
    }
  }

  private projectPath(id: string): string { return join(this.folder, id + '.project.bin'); }

  private async updateProject(patch: Partial<Project>): Promise<void> {
    const catalog = this.catalog!;
    const project = { ...this.project!, ...patch };
    const updated: Catalog = { version: 1, projects: catalog.projects.map((item) => item.id === project.id ? project : item) };
    await this.write(this.catalogPath(), updated);
    this.catalog = updated;
    this.project = project;
  }

  require(chatId: string, workspaceId: string): StoredChat {
    const chat = this.chats.get(chatId);
    if (!chat || chat.workspaceId !== workspaceId || this.project?.id !== workspaceId) {
      throw new ChatError('This chat is not in the active Workspace.', 'chat_scope');
    }
    return chat;
  }

  checkRoot(workspaceId: string, identity: string): void {
    if (this.project?.id !== workspaceId || this.project.rootIdentity && this.project.rootIdentity !== identity) {
      throw new ChatError('The Workspace folder was replaced. Reopen it before sending a message.', 'chat_scope');
    }
  }

  selectedChat(): ChatTarget | undefined {
    const project = this.project;
    return project?.active ? { chatId: project.active, workspaceId: project.id } : undefined;
  }

  async recordApproval({ chatId, workspaceId }: ChatTarget, record: ChatApproval): Promise<void> {
    const { id, requestId, at, kind, status, details, result } = record;
    const entry = { id, requestId, at, kind, status, ...(details && { details }), ...(result && { result }) };
    await this.edit(chatId, workspaceId, (chat) => {
      const records = chat.approvals ??= [];
      const index = records.findIndex((item) => item.id === id);
      if (index === -1) records.push(entry);
      else if (records[index]?.status === 'pending') records[index] = entry;
      else if (result && records[index]?.status === status && !records[index]?.result) records[index]!.result = result;
    });
  }

  view(): ChatLibrary {
    const project = this.project!;
    const chat = this.require(project.active!, project.id);
    const { draft, attachments, turns, approvals } = chat;
    return {
      workspaceId: project.id, chats: sorted(this.chats).map(header),
      current: { ...header(chat), draft, attachments, approvals, ...(chat.metrics && { metrics: chat.metrics }), turns: turns.slice(-chatPageSize).map(visibleTurn) },
      memory: project.memory, useHistory: project.useHistory, warning: this.warning,
      memoryNeedsReview: (project.filesChangedAt ?? 0) > (project.memoryReviewedAt ?? 0),
      earlier: Math.max(0, turns.length - chatPageSize),
    };
  }

  async create(mode: ChatMode): Promise<void> {
    if (this.chats.size >= maxChats) throw new ChatError('This Workspace reached its chat limit.');
    const id = randomUUID();
    const now = Date.now();
    const chat: StoredChat = {
      version: 1, id, workspaceId: this.project!.id, title: 'New chat', mode, createdAt: now,
      updatedAt: now, renamed: false, draft: '', attachments: [], turns: [], files: [],
    };
    await this.write(this.chatPath(id), chat);
    await this.updateChatIds([...this.chats.keys(), id]);
    this.chats.set(id, chat);
    this.sizes.set(id, Buffer.byteLength(JSON.stringify(chat)));
    await this.select(id);
  }

  private async updateChatIds(ids: string[], retainPrevious = true): Promise<void> {
    const path = this.projectPath(this.project!.id);
    const oldIds = await this.read(path, isProjectChats) ?? [];
    const unavailable = oldIds.filter((id) => !this.chats.has(id));
    await this.write(path, [...new Set([...ids, ...unavailable])], retainPrevious);
  }

  async select(id: string): Promise<void> {
    if (!this.chats.has(id)) throw new ChatError('This chat is unavailable.');
    if (this.project?.active !== id) await this.updateProject({ active: id });
  }

  async edit(id: string, workspaceId: string, edit: (chat: StoredChat) => void, retainPrevious = true): Promise<void> {
    const chat = structuredClone(this.require(id, workspaceId));
    edit(chat);
    chat.updatedAt = Date.now();
    const size = Buffer.byteLength(JSON.stringify(chat));
    const other = [...this.sizes.values()].reduce((sum, bytes) => sum + bytes, 0) - (this.sizes.get(id) ?? 0);
    if (other + size > maxProjectBytes && size > (this.sizes.get(id) ?? 0)) {
      throw new ChatError('This Workspace reached its 128 MiB chat storage limit. Export or remove an older chat.', 'chat_storage');
    }
    await this.write(this.chatPath(id), chat, retainPrevious);
    this.chats.set(id, chat);
    this.sizes.set(id, size);
  }

  async clear(id: string, workspaceId: string): Promise<void> {
    await this.edit(id, workspaceId, (chat) => {
      chat.draft = '';
      chat.attachments = [];
      chat.turns = [];
      delete chat.approvals;
      delete chat.metrics;
      chat.files = [];
      if (!chat.renamed) chat.title = 'New chat';
      chat.updatedAt = Date.now();
    }, false);
  }

  async delete(id: string, workspaceId: string, defaultMode: ChatMode): Promise<void> {
    this.require(id, workspaceId);
    if (this.chats.size === 1) await this.create(defaultMode);
    if (this.project?.active === id) await this.select(sorted(this.chats).find((chat) => chat.id !== id)!.id);
    await this.updateChatIds([...this.chats.keys()].filter((candidate) => candidate !== id), false);
    this.chats.delete(id);
    this.sizes.delete(id);
    const path = this.chatPath(id);
    for (const file of [path, path + '.previous']) {
      try { await unlink(file); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') this.warning = 'A deleted chat snapshot could not be removed from disk.';
      }
    }
  }

  async setMemory(memory: ProjectMemory, useHistory: boolean): Promise<void> {
    await this.updateProject({ memory, useHistory, memoryReviewedAt: Date.now() });
  }

  async noteFilesChanged(path: string): Promise<void> {
    if (this.project?.path?.toLowerCase() === path.toLowerCase()) await this.updateProject({ filesChangedAt: Date.now() });
  }

  async addFiles(chatId: string, workspaceId: string, files: StoredAttachment[]): Promise<void> {
    await this.edit(chatId, workspaceId, (chat) => {
      if (chat.attachments.length + files.length > 8) throw new ChatError('Attach up to eight files per message.');
      chat.files.push(...files);
      chat.attachments.push(...files.map(attachmentInfo));
    });
  }

  async removeFile(chatId: string, workspaceId: string, id: string): Promise<void> {
    await this.edit(chatId, workspaceId, (chat) => {
      if (!chat.attachments.some((file) => file.id === id)) throw new ChatError('This draft attachment is unavailable.');
      chat.attachments = chat.attachments.filter((file) => file.id !== id);
      chat.files = chat.files.filter((file) => file.id !== id);
    }, false);
  }

  async begin(chatId: string, workspaceId: string, turn: ChatTurnRecord, attempt: ChatAttempt, send: boolean): Promise<void> {
    await this.edit(chatId, workspaceId, (chat) => {
      if (send) {
        if (chat.turns.length >= maxTurns) throw new ChatError('This chat reached its message limit. Open a new chat to continue.');
        chat.turns.push({ ...turn, attempts: [attempt] });
        if (!chat.renamed && chat.turns.length === 1) {
          chat.title = [...(turn.text.trim().split(/\r?\n/, 1)[0]?.replace(/\s+/g, ' ') || turn.attachments[0]?.name || 'New chat')].slice(0, 65).join('');
        }
        chat.draft = '';
        chat.attachments = [];
      } else {
        const saved = chat.turns.find(({ id }) => id === turn.id);
        if (!saved || saved.attempts.length >= maxAttempts) throw new ChatError('This message reached its response attempt limit.');
        saved.attempts.push(attempt);
      }
      chat.updatedAt = Date.now();
    });
  }

  async checkpoint(chatId: string, workspaceId: string, turnId: string, attempt: ChatAttempt): Promise<ChatTurnRecord> {
    let saved!: ChatTurnRecord;
    await this.edit(chatId, workspaceId, (chat) => {
      saved = chat.turns.find(({ id }) => id === turnId)!;
      const index = saved.attempts.findIndex(({ id }) => id === attempt.id);
      if (index < 0) throw new ChatError('This response attempt is unavailable.');
      saved.attempts[index] = structuredClone(attempt);
      let total: ChatMetrics | undefined;
      for (const turn of chat.turns) {
        for (const item of turn.attempts) {
          if (item.metrics) total = total ? mergeMetrics(total, item.metrics) : cloneMetrics(item.metrics);
        }
      }
      if (total) chat.metrics = total;
      chat.updatedAt = Date.now();
    });
    return saved;
  }

  search(query: string): ChatSearchResult[] {
    const words = chatWords(query).slice(0, 16);
    if (!words.length) return [];
    const matches: (ChatSearchResult & { score: number })[] = [];
    for (const chat of this.chats.values()) {
      const score = relevance(chat.title, words);
      if (score) matches.push({ chatId: chat.id, title: chat.title, excerpt: chat.title, score });
      for (const turn of chat.turns) {
        const latest = turn.attempts.at(-1);
        for (const content of [turn.text, latest?.text ?? '']) {
          const score = relevance(content, words);
          if (score) {
            const lower = content.toLowerCase();
            const first = Math.min(...words.map((word) => lower.indexOf(word)).filter((index) => index >= 0));
            matches.push({ chatId: chat.id, title: chat.title, messageId: turn.id, excerpt: content.slice(Math.max(0, first - 45), first + 650), score });
          }
        }
      }
    }
    return matches.sort((a, b) => b.score - a.score).slice(0, 40).map(({ chatId, title, messageId, excerpt }) =>
      ({ chatId, title, messageId, excerpt }));
  }

  sources(query: string, chatId: string): ContextSource[] {
    const project = this.project!;
    if (!project.path) return [];
    const review = (project.filesChangedAt ?? 0) > (project.memoryReviewedAt ?? 0);
    const memory: ContextSource[] = memoryFields.flatMap((field) => project.memory[field].trim() ?
      [{ kind: 'memory', title: field + (review ? ' · review advised' : ''), text: project.memory[field] }] : []);
    if (!project.useHistory) return memory;
    const terms = chatWords(query).filter((word) => !commonContextWords.has(word)).slice(0, 24);
    const anchors = new Set((query.match(/[\p{L}\p{N}_-]{3,}/gu) ?? []).filter((word) =>
      /\p{Ll}\p{Lu}|\p{L}\d|\d\p{L}|_/u.test(word)).map((word) => word.toLowerCase()).filter((word) => terms.includes(word)));
    const current = this.chats.get(chatId);
    const seen = new Set([query, ...(current?.turns ?? []).flatMap((turn) =>
      [turn.text, ...turn.attempts.map((attempt) => attempt.text)])].map(normalizeContext));
    const history: ContextSource[] = [];
    if (terms.length) {
      const candidates: (ContextSource & { score: number; at: number })[] = [];
      for (const chat of this.chats.values()) {
        if (chat.id === chatId) continue;
        for (const turn of chat.turns) {
          const answer = turn.attempts.at(-1);
          const matches = [turn.text, answer?.status === 'completed' ? answer.text : ''].filter((content) => content.trim() && !seen.has(normalizeContext(content)))
            .map((content) => contextExcerpt(content, terms, anchors)).filter((match) => match !== undefined);
          const best = matches.sort((a, b) => b.score - a.score)[0];
          if (best && !seen.has(normalizeContext(best.text))) candidates.push({
            ...best, kind: 'history', chatId: chat.id, messageId: turn.id, title: chat.title, at: turn.at,
          });
        }
      }
      for (const source of candidates.sort((a, b) => b.score - a.score || b.at - a.at)) {
        const normalized = normalizeContext(source.text);
        if (seen.has(normalized)) continue;
        seen.add(normalized);
        const { kind, chatId, messageId, title, text } = source;
        history.push({ kind, chatId, messageId, title, text });
        if (history.length === 4) break;
      }
    }
    if (!history.length && !terms.length) {
      for (const chat of sorted(this.chats)) {
        if (chat.id === chatId) continue;
        const completedTurn = [...chat.turns].reverse().find((turn) => turn.attempts.at(-1)?.status === 'completed');
        const answer = completedTurn?.attempts.at(-1);
        if (!completedTurn || !answer) continue;
        const outcome = (answer.summary?.trim() || answer.text.trim()).slice(0, 280);
        const parts = [
          completedTurn.text.trim() ? `Request: ${completedTurn.text.trim().slice(0, 160)}` : '',
          outcome ? `Outcome: ${outcome}` : '',
          answer.files && answer.files !== 'not proposed' ? `Files: ${answer.files}` : '',
          answer.tests && answer.tests !== 'not run' ? `Tests: ${answer.tests}` : '',
        ].filter(Boolean);
        const text = parts.join('\n');
        if (!text) continue;
        const normalized = normalizeContext(text);
        if (seen.has(normalized)) continue;
        seen.add(normalized);
        history.push({ kind: 'history', chatId: chat.id, messageId: completedTurn.id, title: chat.title, text });
        if (history.length === 3) break;
      }
    }
    return [...memory, ...history];
  }
}

function isProjectChats(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 1000 && value.every(isId);
}

export function visibleTurn(turn: ChatTurnRecord): ChatTurnRecord {
  return { ...turn, attempts: turn.attempts.map((attempt) => ({ ...attempt, context: [] })) };
}

function sorted(chats: Map<string, StoredChat>): StoredChat[] {
  return [...chats.values()].sort((a, b) => b.updatedAt - a.updatedAt);
}

function chatWords(query: string): string[] {
  return [...new Set(query.toLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu) ?? [])];
}

function relevance(content: string, words: string[]): number {
  const lower = content.toLowerCase();
  return words.reduce((score, word) => score + Number(lower.includes(word)), 0);
}

const commonContextWords = new Set(('the a an and for or of in to is are be this that it what which when where how does do use used with from ' +
  'about using should can need make task project app application agent agents ai system code architecture help create build ' +
  'hello hi continue next status summary ' +
  'это как что где когда или для из по под над про который нужно сделать задача проект приложение агент агентов система код архитектура ' +
  'привет дальше далее продолжай продолжим статус итог ' +
  'использовать создать добавить исправить работа описание руководство новый новое').split(' '));

function normalizeContext(text: string): string {
  return text.toLowerCase().replace(/\s+/g, ' ').trim();
}

function contextExcerpt(content: string, terms: string[], anchors: Set<string>) {
  const tokens = [...content.matchAll(/[\p{L}\p{N}_-]{2,}/gu)].filter((match) => terms.includes(match[0].toLowerCase()));
  let best: { score: number; text: string } | undefined;
  const minimum = anchors.size && terms.length === 1 ? 1 : Math.max(2, Math.ceil(terms.length / 3));
  for (let i = 0; i < tokens.length; i++) {
    const start = tokens[i]!.index;
    const found = new Set<string>();
    let end = i;
    while (end < tokens.length && tokens[end]!.index - start <= 300) found.add(tokens[end++]![0].toLowerCase());
    const named = [...anchors].filter((word) => found.has(word)).length;
    if (found.size < minimum || (anchors.size && !named)) continue;
    const score = found.size + 4 * named;
    if (!best || score > best.score) best = { score, text: content.slice(Math.max(0, start - 80), Math.min(content.length, start + 570)) };
  }
  return best;
}

export function suggestedExportName(title: string, extension: string): string {
  const safe = basename(title).replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/g, '').slice(0, 80);
  return (safe || 'Chat') + '.' + extension;
}
