import { ChatError } from '../providers/llm-provider.cjs';
import { WorkspaceRoot } from '../agent/security/workspace-security.cjs';
import { createWorkspaceTools, workspaceLimits } from '../agent/execution/workspace-tools.cjs';

export interface DirectoryPage {
  entries: { path: string; type: 'file' | 'directory' }[];
  truncated: boolean;
}

export interface FilePage {
  path: string;
  lines: { line: number; text: string; truncated?: boolean }[];
  nextLine: number | null;
}

export async function browseWorkspace(
  getWorkspace: () => string | null, operation: 'directory' | 'file', path: unknown, startLine?: unknown,
): Promise<DirectoryPage | FilePage> {
  const workspace = getWorkspace();
  if (!workspace) throw new ChatError('Open a Workspace folder first.');
  if (typeof path !== 'string' || (operation === 'file' && (!Number.isInteger(startLine) ||
      (startLine as number) < 1 || (startLine as number) > 100_000))) throw new ChatError('Invalid file preview request.');
  const signal = AbortSignal.timeout(15_000);
  const root = await WorkspaceRoot.open(workspace, signal);
  try {
    const args = operation === 'directory' ? { path, limit: workspaceLimits.results } : { path, startLine };
    const result = await createWorkspaceTools(root).execute(operation === 'directory' ? 'list_directory' : 'read_file', JSON.stringify(args), signal);
    if (getWorkspace() !== workspace) throw new ChatError('The Workspace changed while browsing.');
    if (!result.ok) throw new ChatError(result.error);
    return result.data as DirectoryPage | FilePage;
  } finally {
    root.close();
  }
}
