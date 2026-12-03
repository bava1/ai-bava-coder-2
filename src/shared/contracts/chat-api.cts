import type { ChatIdentity } from '../types/chat.cjs';

/** Chat streaming, execution phases, menus and file-change notifications exchanged over IPC. */
export interface ChatRequest {
  id: string;
  content: string;
  inspectWorkspace?: boolean;
  codingWorkspace?: boolean;
}

export interface ChatDelta extends ChatIdentity {
  id: string;
  text: string;
}

export type DesktopMenuAction = 'open' | 'refresh' | 'select' | 'copy-conversation' | 'clear-chat' | 'none';
export type DesktopMenuRequest = { kind: 'project'; workspace: string; path: string; directory: boolean } |
  { kind: 'chat'; role: string; selection: string; plain: string; markdown: string; code?: string } |
  { kind: 'conversation'; hasMessages: boolean; canClear: boolean };
export type ExecutionPhase = ChatIdentity & { id: string; phase: 'thinking' | 'workspace' | 'approval' | 'tests'; startedAt: number };
export type FileChangeKind = 'created' | 'modified' | 'removed';
export type FileChangeEntry = { path: string; kind: FileChangeKind };
export type FilesChanged = { workspace: string; paths: string[]; changes?: FileChangeEntry[] };
export type ApprovalGeometry = { id: string; x: number; y: number; width: number; height: number; top: number; bottom: number };

export type ChatResult =
  | { status: 'completed'; answer: string }
  | { status: 'partial'; message: string; summary: string; code?: string }
  | { status: 'stopped'; message?: string; summary?: string }
  | { status: 'error'; message: string; code?: string };
