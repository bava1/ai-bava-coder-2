import type { WorkspaceState } from '../../shared/contracts/desktop-api.cjs';

export function createDemoReply(workspace: WorkspaceState): string {
  if (workspace.status === 'ready') {
    return `Message received. The selected Workspace is “${workspace.name}”. This Demo reply was generated locally without reading project files.`;
  }
  return 'Message received. This Demo reply was generated locally. You can choose a Workspace with Open Folder.';
}
