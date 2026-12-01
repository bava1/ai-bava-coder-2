import { randomUUID } from 'node:crypto';
import { join, win32 } from 'node:path';
import type { LibraryHandle } from 'koffi';
import { ChatError } from '../../providers/contract/llm-provider.cjs';

export class WorkspaceReadSizeError extends ChatError {
  constructor(readonly bytes: number) { super('The file exceeds the current read limit.'); }
}

type Handle = number | bigint;
const directoryAttribute = 0x10;
const privateAttributes = 0x02 | 0x04; // hidden, system
const unsafeAttributes = 0x40 | 0x400 | 0x1000 | 0x4000; // device, reparse, offline, encrypted
const readAccess = 0x00100081; // SYNCHRONIZE | FILE_READ_ATTRIBUTES | FILE_READ_DATA / FILE_LIST_DIRECTORY
const editAccess = readAccess | 0x00010002; // DELETE | FILE_WRITE_DATA
const shareRead = 1;
const shareWrite = 2;
const openExisting = 3;
const backupAndNoFollow = 0x02200000;
const caseInsensitiveNoReparse = 0x1040;
const synchronousNoFollow = 0x00200020;
const noMoreFiles = 0x80000006;
const unavailable = 'The Workspace path is unavailable or blocked by the read-only safety policy.';

class PathOpenError extends ChatError {
  constructor(readonly status: number) { super(unavailable); }
}

export class WorkspaceRecoveryError extends ChatError {}

interface FileUpdate {
  path: string;
  expected: Buffer | null;
  replacement: Buffer | null;
}

const blocked = /^(?:node_modules|dist|release|logs|build|coverage|vendor|secrets?|credentials?|desktop-state\.json|nvidia-key\.bin|openrouter-key\.bin|provider-models\.json)$/i;
const sensitiveName = /(?:[._ -]|^)(?:secrets?|tokens?|credentials?|passwords?|api[._ -]?keys?|private[._ -]?keys?|id_(?:rsa|ed25519|dsa|ecdsa))(?=[._ -]|$)|\.(?:pem|key|pfx|p12|keystore|kdbx|jks|ppk|env|tfstate|log)$/i;
const invalid = /[<>:"|?*\x00-\x1f]|\p{C}/u;
const device = /^(?:con|prn|aux|nul|conin\$|conout\$|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i;

function validPart(part: string): boolean {
  return part.length > 0 && part.length <= 255 && !invalid.test(part) && !device.test(part) &&
    !/[. ]$/.test(part);
}

const allowedDotfiles = /^\.(?:gitignore|gitattributes|editorconfig|dockerignore|npmrc|python-version|nvmrc|node-version|prettierrc(?:\.[a-z]+)?|eslintrc(?:\.[a-z]+)?|ruff\.toml|flake8|coveragerc|env\.(?:example|sample|template))$/i;

export function visiblePart(part: string): boolean {
  return validPart(part) && (!part.startsWith('.') || allowedDotfiles.test(part)) && !blocked.test(part) && !sensitiveName.test(part);
}

export function workspaceParts(path: string): string[] {
  if (path === '.') return [];
  if (path.length === 0 || path.length > 240) throw new ChatError('Use a relative path inside the Workspace.');
  const parts = path.split(/[\\/]/);
  if (parts.length > 12 || !parts.every(visiblePart)) {
    throw new ChatError('The path is outside the Workspace or blocked by the read-only safety policy.');
  }
  return parts;
}

function nativeCall(fn: ReturnType<LibraryHandle['func']>, ...args: unknown[]): Promise<number> {
  return new Promise((resolve, reject) => {
    fn.async(...args, (error: unknown, value: number) => error ? reject(error) : resolve(value));
  });
}

async function bindWindows() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new ChatError(unavailable);
  const { default: koffi } = await import('koffi');
  const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  const kernel = koffi.load(join(system, 'kernel32.dll'));
  const nt = koffi.load(join(system, 'ntdll.dll'));
  koffi.struct('BavaUnicodePath', { length: 'uint16_t', capacity: 'uint16_t', text: 'void *' });
  const objectAttributes = koffi.struct('BavaWorkspaceObject', {
    length: 'uint32_t', root: 'uintptr_t', name: 'BavaUnicodePath *', attributes: 'uint32_t',
    descriptor: 'void *', qualityOfService: 'void *',
  });
  return {
    size: koffi.sizeof(objectAttributes),
    driveType: kernel.func('uint32_t __stdcall GetDriveTypeW(const char16_t *root)'),
    create: kernel.func('intptr_t __stdcall CreateFileW(const char16_t *name, uint32_t access, uint32_t share, void *security, uint32_t creation, uint32_t flags, void *templateFile)'),
    close: kernel.func('int __stdcall CloseHandle(uintptr_t handle)'),
    info: kernel.func('int __stdcall GetFileInformationByHandle(uintptr_t handle, void *info)'),
    finalName: kernel.func('uint32_t __stdcall GetFinalPathNameByHandleW(uintptr_t handle, void *name, uint32_t size, uint32_t flags)'),
    volumeInfo: kernel.func('int __stdcall GetVolumeInformationByHandleW(uintptr_t handle, void *label, uint32_t labelSize, void *serialNumber, void *maxComponent, void *flags, void *filesystemName, uint32_t filesystemNameSize)'),
    openRelative: nt.func('int __stdcall NtCreateFile(void *handle, uint32_t access, BavaWorkspaceObject *name, void *status, void *allocation, uint32_t attributes, uint32_t share, uint32_t disposition, uint32_t options, void *ea, uint32_t eaLength)'),
    query: nt.func('int __stdcall NtQueryDirectoryFile(uintptr_t handle, void *event, void *apc, void *context, void *status, void *buffer, uint32_t size, uint32_t kind, uint8_t single, void *name, uint8_t restart)'),
    read: nt.func('int __stdcall NtReadFile(uintptr_t handle, void *event, void *apc, void *context, void *status, void *buffer, uint32_t size, void *offset, void *key)'),
    write: nt.func('int __stdcall NtWriteFile(uintptr_t handle, void *event, void *apc, void *context, void *status, void *buffer, uint32_t size, void *offset, void *key)'),
    rename: nt.func('int __stdcall NtSetInformationFile(uintptr_t handle, void *status, void *value, uint32_t size, uint32_t infoClass)'),
    setInfo: kernel.func('int __stdcall SetFileInformationByHandle(uintptr_t handle, uint32_t infoClass, void *value, uint32_t size)'),
    flush: kernel.func('int __stdcall FlushFileBuffers(uintptr_t handle)'),
  };
}

let binding: ReturnType<typeof bindWindows> | undefined;
type WindowsApi = Awaited<ReturnType<typeof bindWindows>>;

function inside(parent: string, candidate: string): boolean {
  const relative = win32.relative(parent.toLowerCase(), candidate.toLowerCase());
  return !win32.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..\\');
}

export class WorkspaceRoot {
  private constructor(
    private readonly api: WindowsApi,
    private readonly path: string,
    private readonly anchors: Handle[],
  ) {}

  static async open(path: string, signal: AbortSignal): Promise<WorkspaceRoot> {
    signal.throwIfAborted();
    if (!/^[a-z]:\\/i.test(path)) throw new ChatError(unavailable);
    const parts = path.slice(3).split('\\');
    if (parts.length > 40 || !parts.every(validPart)) throw new ChatError(unavailable);
    const api = await (binding ??= bindWindows());
    signal.throwIfAborted();
    const drive = path.slice(0, 3);
    if (api.driveType(drive) !== 3) throw new ChatError(unavailable); // DRIVE_FIXED
    const volume = api.create(drive, readAccess, shareRead | shareWrite, null, openExisting, backupAndNoFollow, null) as Handle;
    if (volume === -1 || volume === -1n) throw new ChatError(unavailable);
    const root = new WorkspaceRoot(api, path, [volume]);
    try {
      const filesystem = Buffer.alloc(32);
      if (!api.volumeInfo(volume, null, 0, null, null, null, filesystem, 16) ||
          filesystem.toString('utf16le').split('\0', 1)[0] !== 'NTFS') throw new ChatError(unavailable);
      if (root.name(volume).toLowerCase() !== drive.toLowerCase()) throw new ChatError(unavailable);
      let parent = volume;
      for (const part of parts) {
        signal.throwIfAborted();
        parent = await root.openPart(parent, part, true, false);
        root.anchors.push(parent);
      }
      if (root.name(parent).toLowerCase() !== path.toLowerCase()) throw new ChatError(unavailable);
      signal.throwIfAborted();
      return root;
    } catch (error) {
      root.close();
      throw error;
    }
  }

  close(): void {
    for (let handle = this.anchors.pop(); handle !== undefined; handle = this.anchors.pop()) this.api.close(handle);
  }

  identity(): string {
    const handle = this.anchors.at(-1);
    const info = Buffer.alloc(52);
    if (handle === undefined || !this.api.info(handle, info)) throw new ChatError(unavailable);
    return [info.readUInt32LE(28), info.readUInt32LE(44), info.readUInt32LE(48)].join(':');
  }

  private name(handle: Handle): string {
    const output = Buffer.alloc(2048);
    const length: number = this.api.finalName(handle, output, output.length / 2, 0);
    if (length <= 4 || length >= output.length / 2) throw new ChatError(unavailable);
    const path = output.toString('utf16le', 0, length * 2);
    if (!/^\\\\\?\\[a-z]:\\/i.test(path)) throw new ChatError(unavailable);
    return path.slice(4);
  }

  private inspect(handle: Handle, directory: boolean, checkVisibility: boolean, installedExecutable = false): number {
    const info = Buffer.alloc(52);
    if (!this.api.info(handle, info)) throw new ChatError(unavailable);
    const attributes = info.readUInt32LE(0);
    if (attributes & unsafeAttributes || (checkVisibility && attributes & privateAttributes) ||
        Boolean(attributes & directoryAttribute) !== directory) throw new ChatError(unavailable);
    if (directory) return 0;
    if ((!installedExecutable && info.readUInt32LE(40) !== 1) || info.readUInt32LE(32) !== 0) {
      throw new ChatError('The file is a hard link or exceeds the size limit.');
    }
    return info.readUInt32LE(36);
  }

  private async openPart(parent: Handle, part: string, directory: boolean, checkVisibility: boolean,
    access = readAccess, disposition = 1, installedExecutable = false): Promise<Handle> {
    const handleOut = Buffer.alloc(8);
    const text = Buffer.from(part, 'utf16le');
    const name = {
      length: this.api.size, root: parent, name: { length: text.length, capacity: text.length, text },
      attributes: caseInsensitiveNoReparse, descriptor: null, qualityOfService: null,
    };
    const share = directory ? shareRead | shareWrite : access === readAccess ? shareRead : 0;
    const options = directory && disposition !== 1 ? synchronousNoFollow | 0x01 /* FILE_DIRECTORY_FILE */ : synchronousNoFollow;
    const result = await nativeCall(this.api.openRelative, handleOut, access, name, Buffer.alloc(16),
      null, directory ? directoryAttribute : 0, share, disposition, options, null, 0);
    if (result !== 0) throw new PathOpenError(result >>> 0);
    const handle = handleOut.readBigUInt64LE();
    try {
      this.inspect(handle, directory, checkVisibility, installedExecutable);
      return handle;
    } catch (error) {
      this.api.close(handle);
      throw error;
    }
  }

  private async *openPath(path: string, directory: boolean, signal: AbortSignal, installedExecutable = false, createDirectories = false): AsyncGenerator<Handle> {
    const parts = workspaceParts(path);
    let parent = this.anchors.at(-1);
    if (parent === undefined || (!directory && parts.length === 0)) throw new ChatError(unavailable);
    const handles: Handle[] = [];
    try {
      for (const [index, part] of parts.entries()) {
        signal.throwIfAborted();
        const isDirectory = directory || index < parts.length - 1;
        const disposition = isDirectory && createDirectories ? 3 /* FILE_OPEN_IF */ : 1;
        parent = await this.openPart(parent, part, isDirectory, true, readAccess, disposition, installedExecutable && !isDirectory);
        handles.push(parent);
      }
      const actual = this.name(parent);
      const expected = win32.join(this.path, ...parts);
      if (!inside(this.path, actual) || actual.toLowerCase() !== expected.toLowerCase()) throw new ChatError(unavailable);
      signal.throwIfAborted();
      yield parent;
    } finally {
      for (const handle of handles.reverse()) this.api.close(handle);
    }
  }

  async withEntryPath<T>(path: string, directory: boolean, signal: AbortSignal, use: (absolute: string) => T): Promise<Awaited<T>> {
    for await (const handle of this.openPath(path, directory, signal)) return await use(this.name(handle));
    throw new ChatError(unavailable);
  }

  static async withInstalledExecutable<T>(absolute: string, signal: AbortSignal, use: (file: string) => Promise<T>): Promise<T> {
    // Git for Windows can hard-link its own installed executables. This path
    // is supplied only by the trusted program resolver, outside the Workspace.
    const root = await WorkspaceRoot.open(win32.dirname(absolute), signal);
    try {
      for await (const handle of root.openPath(win32.basename(absolute), false, signal, true)) return await use(root.name(handle));
      throw new ChatError(unavailable);
    } finally { root.close(); }
  }

  async withProjectPython<T>(cwd: string, signal: AbortSignal, use: (file: string, config: Buffer) => Promise<T>): Promise<T> {
    for await (const parent of this.openPath(cwd, true, signal)) {
      const handles: Handle[] = [];
      const open = async (dir: Handle, name: string, directory: boolean) => {
        const entry = await this.openPart(dir, name, directory, false);
        handles.push(entry);
        return entry;
      };
      try {
        const venv = await open(parent, '.venv', true);
        const cfg = await open(venv, 'pyvenv.cfg', false);
        const launcher = await open(await open(venv, 'Scripts', true), 'python.exe', false);
        const size = this.inspect(cfg, false, false);
        if (size < 1 || size > 4096 || this.inspect(launcher, false, false) > 1024 * 1024) {
          throw new ChatError('Invalid project Python environment.');
        }
        const config = Buffer.alloc(size);
        const status = Buffer.alloc(16);
        const result = await nativeCall(this.api.read, cfg, null, null, null, status, config, size, Buffer.alloc(8), null);
        if (result !== 0 || status.readBigUInt64LE(8) !== BigInt(size)) throw new ChatError(unavailable);
        signal.throwIfAborted();
        return await use(this.name(launcher), config);
      } catch (error) {
        if (error instanceof PathOpenError) throw new ChatError('Project .venv is missing or inaccessible. For read-only checks of system packages, use environment: "system" with pip list or pip show. Request permission if the task requires creating .venv.', 'venv_unavailable');
        throw error;
      } finally {
        for (const entry of handles.reverse()) this.api.close(entry);
      }
    }
    throw new ChatError(unavailable);
  }

  async withGitMetadata<T>(cwd: string, signal: AbortSignal, use: (directory: string, config: Buffer) => Promise<T>): Promise<T> {
    for await (const handle of this.openPath(cwd, true, signal)) {
      const handles: Handle[] = [];
      const open = async (parent: Handle, name: string, directory: boolean) => {
        const entry = await this.openPart(parent, name, directory, false);
        handles.push(entry);
        return entry;
      };
      const requireMissing = async (parent: Handle, name: string) => {
        try { await open(parent, name, false); }
        catch (error) {
          if (error instanceof PathOpenError && error.status === 0xc0000034) return;
          throw error;
        }
        throw new ChatError('Linked Git metadata and alternate object stores are unavailable.');
      };
      try {
        // This is private access for built-in Git commands only. Keep the
        // exact repository and its validated configuration pinned while Git runs.
        const directory = await open(handle, '.git', true);
        await requireMissing(directory, 'commondir');
        await requireMissing(directory, 'config.worktree');
        const objects = await open(directory, 'objects', true);
        const info = await open(objects, 'info', true);
        await requireMissing(info, 'alternates');
        const config = await open(directory, 'config', false);
        const size = this.inspect(config, false, false);
        if (size > 16 * 1024) throw new ChatError('Git repository configuration exceeds the safe read limit.');
        const text = Buffer.alloc(size);
        if (size) {
          const state = Buffer.alloc(16);
          const code = await nativeCall(this.api.read, config, null, null, null, state, text, size, Buffer.alloc(8), null);
          if (code !== 0 || state.readBigUInt64LE(8) !== BigInt(size)) throw new ChatError(unavailable);
        }
        signal.throwIfAborted();
        return await use(this.name(directory), text);
      } catch (error) {
        if (error instanceof PathOpenError) throw new ChatError('Git requires a regular .git directory in the selected working directory.');
        throw error;
      } finally {
        for (const entry of handles.reverse()) this.api.close(entry);
      }
    }
    throw new ChatError(unavailable);
  }

  async *entries(path: string, signal: AbortSignal): AsyncGenerator<{ name: string; directory: boolean } | null> {
    // Use a fresh handle for the root so directory cursor state never survives a tool call.
    const target = path === '.' ? await this.openPart(this.anchors.at(-2)!, win32.basename(this.path), true, false) : undefined;
    try {
      const directories = target === undefined ? this.openPath(path, true, signal) : [target];
      for await (const handle of directories) {
        if (target !== undefined && this.name(handle).toLowerCase() !== this.path.toLowerCase()) throw new ChatError(unavailable);
        const buffer = Buffer.alloc(8192);
        const status = Buffer.alloc(16);
        while (true) {
          signal.throwIfAborted();
          const code = await nativeCall(this.api.query, handle, null, null, null, status,
            buffer, buffer.length, 1 /* FileDirectoryInformation */, 0, null, 0);
          signal.throwIfAborted();
          if ((code >>> 0) === noMoreFiles) return;
          if (code !== 0) throw new ChatError(unavailable);
          const used = Number(status.readBigUInt64LE(8));
          if (used === 0 || used > buffer.length) throw new ChatError(unavailable);
          let offset = 0;
          while (offset < used) {
            signal.throwIfAborted();
            if (offset + 64 > used) throw new ChatError(unavailable);
            const next = buffer.readUInt32LE(offset);
            const attributes = buffer.readUInt32LE(offset + 56);
            const length = buffer.readUInt32LE(offset + 60);
            const end = offset + 64 + length;
            if (length % 2 || end > used || (next && (next < 64 + length || offset + next >= used))) throw new ChatError(unavailable);
            const name = buffer.toString('utf16le', offset + 64, end);
            yield visiblePart(name) && !(attributes & (unsafeAttributes | privateAttributes))
              ? { name, directory: Boolean(attributes & directoryAttribute) } : null;
            if (next === 0) break;
            offset += next;
          }
        }
      }
    } finally {
      if (target !== undefined) this.api.close(target);
    }
  }

  async read(path: string, maximum: number, signal: AbortSignal): Promise<Buffer> {
    for await (const handle of this.openPath(path, false, signal)) {
      const buffer = await this.readHandle(handle, maximum);
      signal.throwIfAborted();
      return buffer;
    }
    throw new ChatError(unavailable);
  }

  private async readHandle(handle: Handle, maximum: number): Promise<Buffer> {
    const size = this.inspect(handle, false, true);
    if (size > maximum) throw new WorkspaceReadSizeError(size);
    const buffer = Buffer.alloc(size);
    if (size !== 0) {
      const status = Buffer.alloc(16);
      const code = await nativeCall(this.api.read, handle, null, null, null, status, buffer, size, Buffer.alloc(8), null);
      if (code !== 0 || status.readBigUInt64LE(8) !== BigInt(size)) throw new ChatError(unavailable);
    }
    if (this.inspect(handle, false, true) !== size) throw new ChatError('The file changed during the read.');
    return buffer;
  }

  async assertMissing(path: string, signal: AbortSignal): Promise<void> {
    const parts = workspaceParts(path);
    const leaf = parts.pop();
    if (!leaf) throw new ChatError(unavailable);
    try {
      for await (const parent of this.openPath(parts.join('/') || '.', true, signal)) {
        const opened = await this.openPart(parent, leaf, false, true);
        this.api.close(opened);
        throw new ChatError('A file already exists at the proposed path.');
      }
    } catch (error) {
      if (error instanceof PathOpenError && error.status === 0xc0000034) return; // STATUS_OBJECT_NAME_NOT_FOUND
      throw error;
    }
  }

  private async writeHandle(handle: Handle, bytes: Buffer): Promise<void> {
    this.inspect(handle, false, true);
    if (bytes.length) {
      const status = Buffer.alloc(16);
      const code = await nativeCall(this.api.write, handle, null, null, null, status, bytes, bytes.length, Buffer.alloc(8), null);
      if (code || status.readBigUInt64LE(8) !== BigInt(bytes.length)) throw new ChatError('Workspace write failed.');
    }
    const size = Buffer.alloc(8);
    size.writeBigInt64LE(BigInt(bytes.length));
    if (!await nativeCall(this.api.setInfo, handle, 6 /* FileEndOfFileInfo */, size, size.length) ||
        !await nativeCall(this.api.flush, handle)) throw new ChatError('Workspace write could not be flushed.');
    if (!(await this.readHandle(handle, bytes.length)).equals(bytes)) throw new ChatError('Workspace write verification failed.');
  }

  private async deleteOnClose(handle: Handle, remove: boolean): Promise<void> {
    const disposition = Buffer.from([Number(remove)]);
    if (!await nativeCall(this.api.setInfo, handle, 4 /* FileDispositionInfo */, disposition, disposition.length)) {
      throw new ChatError('Could not update the file deletion state.');
    }
  }

  private async publishFile(file: Handle, parent: Handle, leaf: string): Promise<void> {
    const name = Buffer.from(leaf, 'utf16le');
    const rename = Buffer.alloc(24 + name.length);
    // FILE_RENAME_INFO on Windows x64. ReplaceIfExists remains false.
    rename.writeBigUInt64LE(BigInt(parent), 8);
    rename.writeUInt32LE(name.length, 16);
    name.copy(rename, 20);
    if (await nativeCall(this.api.rename, file, Buffer.alloc(16), rename, rename.length, 10 /* FileRenameInformation */)) {
      throw new ChatError('Could not publish the new file. Its destination may have changed.');
    }
  }

  async updateFiles(updates: readonly FileUpdate[], signal: AbortSignal): Promise<void> {
    type LockedFile = { update: FileUpdate; handle: Handle; parent: Handle; leaf: string; touched: boolean; deleted: boolean };
    const locked: LockedFile[] = [];
    const directories: AsyncGenerator<Handle>[] = [];
    const distinct = new Set<string>();
    try {
      for (const update of updates) {
        signal.throwIfAborted();
        const parts = workspaceParts(update.path);
        const key = parts.join('/').toLowerCase();
        const leaf = parts.pop();
        if (!leaf || distinct.has(key) || (update.expected === null && update.replacement === null)) {
          throw new ChatError('Invalid or duplicate file change.');
        }
        distinct.add(key);
        const parentLease = this.openPath(parts.join('/') || '.', true, signal, false, update.expected === null);
        directories.push(parentLease);
        const parent = await parentLease.next();
        if (parent.done) throw new ChatError(unavailable);
        const name = update.expected === null ? 'bava-stage-' + randomUUID() + '.tmp' : leaf;
        const handle = await this.openPart(parent.value, name, false, true, editAccess, update.expected === null ? 2 /* FILE_CREATE */ : 1);
        locked.push({ update, handle, parent: parent.value, leaf, touched: false, deleted: false });
        const expectedPath = win32.join(this.path, ...parts, name);
        if (this.name(handle).toLowerCase() !== expectedPath.toLowerCase()) throw new ChatError(unavailable);
        if (update.expected !== null && (this.inspect(handle, false, true) !== update.expected.length ||
            !(await this.readHandle(handle, update.expected.length)).equals(update.expected))) {
          throw new ChatError('A file changed since the preview. Review a fresh proposal.');
        }
      }
      for (const file of locked) {
        signal.throwIfAborted();
        const { update, handle } = file;
        file.touched = true;
        if (update.replacement === null) {
          await this.deleteOnClose(handle, true);
          file.deleted = true;
        } else {
          await this.writeHandle(handle, update.replacement);
          if (update.expected === null) await this.publishFile(handle, file.parent, file.leaf);
        }
      }
      signal.throwIfAborted();
    } catch (error) {
      let recoveryError = false;
      for (const file of locked.reverse()) {
        try {
          if (file.update.expected === null) await this.deleteOnClose(file.handle, true);
          else if (file.deleted) await this.deleteOnClose(file.handle, false);
          else if (file.touched) await this.writeHandle(file.handle, file.update.expected);
        } catch { recoveryError = true; }
      }
      if (recoveryError) throw new WorkspaceRecoveryError('Workspace rollback was incomplete. Review the saved recovery record.');
      throw error;
    } finally {
      for (const file of locked) this.api.close(file.handle);
      for (const directory of directories.reverse()) await directory.return(undefined);
    }
  }
}
