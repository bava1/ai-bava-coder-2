import { opendir, realpath } from 'node:fs/promises';
import { basename } from 'node:path';
import type { WorkspaceState } from '../../shared/contracts/desktop-api.cjs';

export async function checkDirectory(path: string): Promise<string> {
  const resolved = await realpath(path);
  const directory = await opendir(resolved);
  await directory.close();
  return resolved;
}

export async function describeWorkspace(path: string | null): Promise<WorkspaceState> {
  if (path === null) return { status: 'empty' };

  const name = basename(path) || path;
  try {
    await checkDirectory(path);
    return { status: 'ready', path, name };
  } catch {
    return { status: 'unavailable', path, name };
  }
}
