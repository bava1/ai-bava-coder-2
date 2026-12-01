import { clipboard, dialog, shell, type BrowserWindow } from 'electron';
import { writeFile } from 'node:fs/promises';
import { parseChatContent, parseRequestId } from '../ipc-validation.cjs';
import { ChatLibraryStore, isChatMode, suggestedExportName, visibleTurn } from '../../../chat/chat-library.cjs';
import { localDraftBytes, memoryFields, type AppConfirmation, type ChatFormat, type ChatMode, type ChatTarget, type ProjectChatRequest,
  type ProjectMemory, type StoredAttachment } from '../../../chat/chat-data.cjs';
import { imageAttachment, imageExtensions, maxImageBytes, readAttachment } from '../../../chat/chat-attachments.cjs';
import { serializeChat, type ProjectChat } from '../../../chat/project-chat.cjs';
import { ChatError, isRecord } from '../../../providers/contract/llm-provider.cjs';
import { WorkspaceRoot } from '../../../agent/security/workspace-security.cjs';

function string(value: unknown, max: number): string {
  if (typeof value !== 'string' || value.length > max || value.includes('\0')) throw new ChatError('Invalid chat text.');
  return value;
}

function target(value: Record<string, unknown>): ChatTarget {
  return { chatId: parseRequestId(value.chatId), workspaceId: parseRequestId(value.workspaceId) };
}

export function parseProjectRequest(value: unknown): ProjectChatRequest {
  if (!isRecord(value)) throw new ChatError('Invalid chat request.');
  const base = { ...target(value), id: parseRequestId(value.id) };
  if (value.action === 'send') return { ...base, action: 'send', content: parseChatContent(value.content, true) };
  if (value.action === 'retry' || value.action === 'regenerate' || value.action === 'rerun') {
    return { ...base, action: value.action, turnId: parseRequestId(value.turnId), attemptId: parseRequestId(value.attemptId) };
  }
  throw new ChatError('Invalid chat action.');
}

export async function openChatWorkspace(store: ChatLibraryStore, path: string | null, mode: ChatMode, resetActiveMode: boolean): Promise<void> {
  const identity = path ? await chatRootIdentity(path).catch(() => null) : null;
  await store.serial(() => store.open(path, identity, mode, resetActiveMode));
}

export async function chatRootIdentity(path: string): Promise<string> {
  const root = await WorkspaceRoot.open(path, AbortSignal.timeout(5000));
  try { return root.identity(); } finally { root.close(); }
}

export class DesktopChats {
  constructor(private readonly window: BrowserWindow, private readonly store: ChatLibraryStore,
    private readonly runs: ProjectChat, private readonly defaultMode: ChatMode,
    private readonly load: () => Promise<void>, private readonly savedKeys: () => Promise<string[]>,
    private readonly confirm: (prompt: AppConfirmation) => Promise<boolean>) {}

  async attachments(value: unknown, fromImage: boolean, imagesOnly = false) {
    if (!isRecord(value) || !this.window.isFocused()) throw new ChatError('Activate AI-Bava-Coder-2 before adding attachments.');
    const destination = target(value);
    if (this.runs.identity()?.chatId === destination.chatId) throw new ChatError('Wait for this chat to finish before adding attachments.');
    let files: StoredAttachment[];
    if (fromImage) {
      if (!(value.data instanceof Uint8Array) || value.data.byteLength > maxImageBytes) throw new ChatError('Clipboard image exceeds 4 MiB.');
      files = [imageAttachment(string(value.name, 255), string(value.mime, 40), Buffer.from(value.data))];
    } else {
      if (!Array.isArray(value.paths) || !value.paths.length || value.paths.length > 8) throw new ChatError('Drop one to eight files.');
      files = await this.readFiles(value.paths);
      if (imagesOnly && files.some((file) => !file.image)) throw new ChatError('Choose a supported PNG, JPEG or WebP image.');
    }
    return this.store.serial(async () => {
      await this.store.addFiles(destination.chatId, destination.workspaceId, files);
      return this.store.view();
    });
  }

  private async readFiles(paths: unknown[]): Promise<StoredAttachment[]> {
    const files: StoredAttachment[] = [];
    for (const path of paths) {
      try { files.push(await readAttachment(string(path, 2048))); }
      catch (error) { throw error instanceof ChatError ? error : new ChatError('Could not read a selected attachment.'); }
    }
    return files;
  }

  async action(value: unknown): Promise<unknown> {
    if (!isRecord(value)) throw new ChatError('Invalid chat operation.');
    if (value.type === 'load') {
      await this.load();
      return this.store.serial(async () => this.store.view());
    }
    const { chatId, workspaceId } = target(value);
    const type = value.type;
    if (type === 'attach') {
      if (!this.window.isFocused()) throw new ChatError('Activate AI-Bava-Coder-2 to select attachments.');
      this.store.require(chatId, workspaceId);
      const imagePicker = value.imagesOnly === true;
      const result = await dialog.showOpenDialog(this.window, {
        title: imagePicker ? 'Add images' : 'Add files', properties: ['openFile', 'multiSelections'],
        ...(imagePicker && { filters: [{ name: 'Images', extensions: imageExtensions }] }),
      });
      if (result.canceled) return this.store.view();
      return this.attachments({ chatId, workspaceId, paths: result.filePaths }, false, imagePicker);
    }
    if (type === 'clear' || type === 'delete') {
      this.store.require(chatId, workspaceId);
      const active = this.runs.identity()?.chatId === chatId;
      const action = type === 'clear' ? 'Clear chat' : 'Delete chat';
      const confirmed = await this.confirm({ title: active ? 'Stop the request and ' + action.toLowerCase() + '?' : action + '?',
        message: 'Messages, draft and attachments in this chat will be removed.',
        detail: 'Project files, Project Memory and Undo History will be kept.',
        confirmLabel: active ? 'Stop and ' + action.toLowerCase() : action, destructive: true });
      if (!confirmed) return this.store.view();
      this.store.require(chatId, workspaceId);
      if (this.runs.identity()?.chatId === chatId) await this.runs.stopAndWait();
    }
    if (type === 'copy' || type === 'export') return this.output(chatId, workspaceId, type, value.format);
    return this.store.serial(async () => {
      const chat = this.store.require(chatId, workspaceId);
      switch (type) {
        case 'new': await this.store.create(this.defaultMode); break;
        case 'select': await this.store.select(chatId); break;
        case 'clear':
        case 'delete':
          if (this.runs.identity()?.chatId === chatId) throw new ChatError('Wait for the response to stop.');
          if (type === 'clear') await this.store.clear(chatId, workspaceId);
          else await this.store.delete(chatId, workspaceId, this.defaultMode);
          break;
        case 'draft': {
          const text = string(value.text, localDraftBytes);
          if (Buffer.byteLength(text) > localDraftBytes) throw new ChatError('Draft exceeds the 2 MiB local limit. Copy it to a file before closing.');
          if (chat.draft !== text) await this.store.edit(chatId, workspaceId, (entry) => { entry.draft = text; });
          return true;
        }
        case 'rename': {
          const title = string(value.text, 160).trim();
          if (!title) throw new ChatError('Enter a chat name.');
          await this.store.edit(chatId, workspaceId, (entry) => { entry.title = title; entry.renamed = true; entry.updatedAt = Date.now(); });
          break;
        }
        case 'mode': {
          if (this.runs.identity()?.chatId === chatId) throw new ChatError('Wait for this chat to finish before switching mode.');
          if (!isChatMode(value.mode)) throw new ChatError('Invalid chat mode.');
          const mode = value.mode;
          await this.store.edit(chatId, workspaceId, (entry) => { entry.mode = mode; });
          break;
        }
        case 'memory': {
          const fields = value.memory;
          if (!isRecord(fields) || typeof value.useHistory !== 'boolean') throw new ChatError('Invalid project memory.');
          const memory = Object.fromEntries(memoryFields.map((key) => [key, string(fields[key], 2500)])) as ProjectMemory;
          await this.store.setMemory(memory, value.useHistory);
          break;
        }
        case 'search': return this.store.search(string(value.text, 200));
        case 'earlier': {
          const position = chat.turns.findIndex(({ id }) => id === parseRequestId(value.before));
          return position < 0 ? [] : chat.turns.slice(Math.max(0, position - 60), position).map(visibleTurn);
        }
        case 'remove-attachment': await this.store.removeFile(chatId, workspaceId, parseRequestId(value.id)); break;
        case 'attachment-preview': {
          const id = parseRequestId(value.id);
          const attachment = chat.attachments.find((entry) => entry.id === id) ??
            chat.turns.flatMap(({ attachments }) => attachments).find((entry) => entry.id === id);
          const file = chat.files.find((entry) => entry.id === id);
          if (!file || !attachment) throw new ChatError('This attachment is unavailable.');
          const part = value.part === undefined ? attachment.part : value.part;
          if (typeof part !== 'number' || !Number.isSafeInteger(part) || part < 0 || part >= attachment.parts) throw new ChatError('Invalid document part.');
          return { mime: file.mime, content: file.image ? 'data:' + file.mime + ';base64,' + file.image :
            file.textParts?.[part] ?? '', parts: file.parts };
        }
        case 'attachment-part': {
          const id = parseRequestId(value.id);
          const info = chat.attachments.find((file) => file.id === id);
          const part = value.part;
          if (!info || typeof part !== 'number' || !Number.isSafeInteger(part) || part < 0 || part >= info.parts) {
            throw new ChatError('Invalid document part.');
          }
          await this.store.edit(chatId, workspaceId, (entry) => {
            const attachment = entry.attachments.find((file) => file.id === id)!;
            attachment.part = part;
          });
          break;
        }
        default: throw new ChatError('Invalid chat operation.');
      }
      return this.store.view();
    });
  }

  private async output(chatId: string, workspaceId: string, type: 'copy' | 'export', format: unknown): Promise<boolean> {
    if (!this.window.isFocused()) throw new ChatError('Activate AI-Bava-Coder-2 before copying or exporting.');
    if (format !== 'markdown' && format !== 'text' && format !== 'json') throw new ChatError('Invalid export format.');
    const chat = this.store.require(chatId, workspaceId);
    const keys = await this.savedKeys().catch(() => []);
    const text = serializeChat(chat, format, keys);
    if (type === 'copy') {
      if (Buffer.byteLength(text) > 24 * 1024 * 1024) throw new ChatError('This conversation exceeds the clipboard limit. Use Export Chat.');
      if (!this.window.isFocused()) throw new ChatError('Activate AI-Bava-Coder-2 before copying.');
      await clipboard.writeText(text);
      return true;
    }
    const extensions: Record<ChatFormat, string> = { markdown: 'md', text: 'txt', json: 'json' };
    const extension = extensions[format];
    const save = await dialog.showSaveDialog(this.window, { title: 'Export Chat',
      defaultPath: suggestedExportName(chat.title, extension), filters: [{ name: format.toUpperCase(), extensions: [extension] }] });
    if (save.canceled || !save.filePath) return false;
    await writeFile(save.filePath, text, 'utf8');
    return true;
  }
}

export async function openChatLink(window: BrowserWindow, value: unknown, confirm: (prompt: AppConfirmation) => Promise<boolean>): Promise<void> {
  if (!window.isFocused() || typeof value !== 'string' || value.length > 2048) throw new ChatError('This link is unavailable.');
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password) throw new ChatError('This link is unavailable.');
  if (await confirm({ title: 'Open link?', message: 'Open this link in your browser?', detail: url.href, confirmLabel: 'Open link' })) {
    await shell.openExternal(url.href);
  }
}
