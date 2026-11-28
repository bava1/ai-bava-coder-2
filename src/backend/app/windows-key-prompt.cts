import { join } from 'node:path';
import type { BrowserWindow } from 'electron';
import type { ProviderId } from '../providers/ai-provider.cjs';
import { isBuiltinProviderId, providers } from '../providers/ai-provider.cjs';
import { ChatError } from '../providers/llm-provider.cjs';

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

export async function promptForProviderKey(
  window: BrowserWindow,
  provider: ProviderId | { id: ProviderId; name: string } = 'nvidia',
): Promise<string | null> {
  const id = typeof provider === 'string' ? provider : provider.id;
  const name = typeof provider === 'string'
    ? (isBuiltinProviderId(provider) ? providers[provider].name : provider)
    : provider.name;
  const invalidDialog = `Could not open the protected ${name} API key prompt.`;
  if (process.platform !== 'win32') throw new ChatError(invalidDialog);
  const username = Buffer.alloc(514);
  const password = Buffer.alloc(514);
  username.write(name, 'utf16le');
  const genericCredentials = 0x40000;
  const alwaysShowUi = 0x80;
  const doNotPersist = 0x2;
  const excludeCertificates = 0x8;
  const passwordOnly = 0x200;
  const keepUsername = 0x100000;
  const flags = genericCredentials | alwaysShowUi | doNotPersist | excludeCertificates | passwordOnly | keepUsername;
  try {
    const { size, invoke } = await (dialogBinding ??= loadDialog());
    if (window.isDestroyed()) return null;
    const info = {
      size,
      parent: window.getNativeWindowHandle().readBigUInt64LE(),
      message: id === 'nvidia'
        ? 'Paste an NVIDIA Build API key into the password field.'
        : `Paste a ${name} API key into the password field.`,
      caption: `AI-Bava-Coder-2 — ${name} API key`,
      banner: null,
    };
    const code = await new Promise<number>((resolve, reject) => {
      invoke.async(info, `AI-Bava-Coder-2 ${name} API`, null, 0, username, username.length / 2,
        password, password.length / 2, null, flags, (error: unknown, result: number) => {
          if (error) reject(error);
          else resolve(result);
        });
    });
    if (code === 1223) return null; // ERROR_CANCELLED
    if (code !== 0) throw new ChatError(invalidDialog);
    return password.toString('utf16le').split('\0', 1)[0] ?? '';
  } catch {
    throw new ChatError(invalidDialog);
  } finally {
    username.fill(0);
    password.fill(0);
  }
}

export function promptForNvidiaKey(window: BrowserWindow): Promise<string | null> {
  return promptForProviderKey(window, 'nvidia');
}
