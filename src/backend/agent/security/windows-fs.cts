import { join } from 'node:path';
import type { LibraryHandle } from 'koffi';
import { ChatError } from '../../providers/contract/llm-provider.cjs';
import { unavailableWorkspaceMessage } from './types.cjs';

export type Handle = number | bigint;
export const directoryAttribute = 0x10;
export const privateAttributes = 0x02 | 0x04; // hidden, system
export const unsafeAttributes = 0x40 | 0x400 | 0x1000 | 0x4000; // device, reparse, offline, encrypted
export const readAccess = 0x00100081; // SYNCHRONIZE | FILE_READ_ATTRIBUTES | FILE_READ_DATA / FILE_LIST_DIRECTORY
export const editAccess = readAccess | 0x00010002; // DELETE | FILE_WRITE_DATA
export const shareRead = 1;
export const shareWrite = 2;
export const openExisting = 3;
export const backupAndNoFollow = 0x02200000;
export const caseInsensitiveNoReparse = 0x1040;
export const synchronousNoFollow = 0x00200020;
export const noMoreFiles = 0x80000006;

export function nativeCall(fn: ReturnType<LibraryHandle['func']>, ...args: unknown[]): Promise<number> {
  return new Promise((resolve, reject) => {
    fn.async(...args, (error: unknown, value: number) => error ? reject(error) : resolve(value));
  });
}

async function bindWindows() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new ChatError(unavailableWorkspaceMessage);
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
export type WindowsApi = Awaited<ReturnType<typeof bindWindows>>;

export function getWindowsApi(): Promise<WindowsApi> {
  return (binding ??= bindWindows());
}
