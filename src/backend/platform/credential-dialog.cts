import { join } from 'node:path';

async function loadDialog() {
  const { default: koffi } = await import('koffi');
  const library = koffi.load(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'credui.dll'));
  const dialogInfo = koffi.struct('BavaCredentialDialogInfo', {
    size: 'uint32_t',
    parent: 'uintptr_t',
    message: 'str16',
    caption: 'str16',
    banner: 'void *',
  });
  const invoke = library.func(
    'uint32_t __stdcall CredUIPromptForCredentialsW(BavaCredentialDialogInfo *info, const char16_t *target, void *reserved, uint32_t reason, void *username, uint32_t usernameLength, void *password, uint32_t passwordLength, void *save, uint32_t flags)',
  );
  return { size: koffi.sizeof(dialogInfo), invoke };
}

let dialogBinding: ReturnType<typeof loadDialog> | undefined;

export interface WindowsCredentialPromptOptions {
  parentHandle: bigint;
  targetName: string;
  caption: string;
  message: string;
  usernameText: string;
  isCancelled?: () => boolean;
}

/** Opens the native Windows CredUI password prompt via koffi without exposing FFI to app modules. */
export async function promptWindowsCredential(options: WindowsCredentialPromptOptions): Promise<string | null> {
  if (process.platform !== 'win32') return null;
  const username = Buffer.alloc(514);
  const password = Buffer.alloc(514);
  username.write(options.usernameText, 'utf16le');
  const genericCredentials = 0x40000;
  const alwaysShowUi = 0x80;
  const doNotPersist = 0x2;
  const excludeCertificates = 0x8;
  const passwordOnly = 0x200;
  const keepUsername = 0x100000;
  const flags = genericCredentials | alwaysShowUi | doNotPersist | excludeCertificates | passwordOnly | keepUsername;
  try {
    const { size, invoke } = await (dialogBinding ??= loadDialog());
    if (options.isCancelled?.()) return null;
    const info = {
      size,
      parent: options.parentHandle,
      message: options.message,
      caption: options.caption,
      banner: null,
    };
    const code = await new Promise<number>((resolve, reject) => {
      invoke.async(info, options.targetName, null, 0, username, username.length / 2,
        password, password.length / 2, null, flags, (error: unknown, result: number) => {
          if (error) reject(error);
          else resolve(result);
        });
    });
    if (code === 1223) return null; // ERROR_CANCELLED
    if (code !== 0) throw new Error(`CredUIPromptForCredentialsW failed with code ${code}`);
    return password.toString('utf16le').split('\0', 1)[0] ?? '';
  } finally {
    username.fill(0);
    password.fill(0);
  }
}
