import type { BrowserWindow } from 'electron';
import type { ProviderId } from '../../../shared/types/provider.cjs';
import { isBuiltinProviderId, providers } from '../../providers/index.cjs';
import { ChatError } from '../../providers/contract/llm-provider.cjs';
import { promptWindowsCredential } from '../../platform/index.cjs';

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
  try {
    if (window.isDestroyed()) return null;
    return await promptWindowsCredential({
      parentHandle: window.getNativeWindowHandle().readBigUInt64LE(),
      targetName: `AI-Bava-Coder-2 ${name} API`,
      caption: `AI-Bava-Coder-2 — ${name} API key`,
      message: id === 'nvidia'
        ? 'Paste an NVIDIA Build API key into the password field.'
        : `Paste a ${name} API key into the password field.`,
      usernameText: name,
      isCancelled: () => window.isDestroyed(),
    });
  } catch {
    throw new ChatError(invalidDialog);
  }
}

export function promptForNvidiaKey(window: BrowserWindow): Promise<string | null> {
  return promptForProviderKey(window, 'nvidia');
}
