import type { WorkspaceState } from '../types/workspace.cjs';
import type { DesktopState } from './desktop-api.cjs';

export type { WorkspaceState };

/** Workspace selection results exchanged over IPC. */
export type SelectWorkspaceResult =
  | { outcome: 'cancelled' }
  | { outcome: 'selected'; state: DesktopState };
