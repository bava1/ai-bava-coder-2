import type { AiModel } from './provider.cjs';
import type { ExecutionLimits } from './agent/index.cjs';
import type { ChatMetrics } from '../utils/metrics.cjs';

export type { ChatMetrics };

export type ChatMode = 'demo' | 'chat' | 'inspect' | 'coding';
export type ChatFormat = 'markdown' | 'text' | 'json';
export type AttemptStatus = 'running' | 'completed' | 'partial' | 'error' | 'stopped' | 'interrupted';
export type AttachmentInfo = { id: string; name: string; mime: string; size: number; parts: number; part: number };
export type StoredAttachment = AttachmentInfo & { textParts?: string[]; image?: string };
export type ContextSource = { kind?: 'memory' | 'history'; chatId?: string; messageId?: string; title: string; text: string };
export type ConversationMessage = { role: 'user' | 'assistant'; content: string };

export interface ChatAttempt {
  id: string;
  messageId: string;
  text: string;
  updates?: string[];
  status: AttemptStatus;
  mode: ChatMode;
  model: AiModel;
  limits: ExecutionLimits;
  notice?: string;
  noticeCode?: string;
  summary?: string;
  files?: string;
  tests?: string;
  runId?: string;
  toolsStarted?: boolean;
  sources: ContextSource[];
  context: ConversationMessage[];
  metrics?: ChatMetrics;
}

export interface ChatTurnRecord {
  id: string;
  text: string;
  at: number;
  attachments: AttachmentInfo[];
  attempts: ChatAttempt[];
}

export const memoryFields = ['purpose', 'architecture', 'stack', 'decisions', 'status', 'issues', 'next'] as const;
export type ProjectMemory = Record<typeof memoryFields[number], string>;

export interface ChatHeader {
  id: string;
  workspaceId: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  mode: ChatMode;
  renamed: boolean;
}

export interface ChatDocument extends ChatHeader {
  draft: string;
  attachments: AttachmentInfo[];
  turns: ChatTurnRecord[];
  approvals?: ChatApproval[];
  metrics?: ChatMetrics;
}

export type ChatApproval = {
  id: string;
  requestId?: string;
  at: number;
  kind: 'command' | 'changes' | 'test' | 'undo';
  status: 'pending' | 'approved' | 'rejected' | 'cancelled' | 'interrupted';
  details?: {
    title: string;
    lines: string[];
    files?: { path: string; operation: string; diff: { kind: 'added' | 'removed' | 'same'; text: string }[] }[];
  };
  result?: { status: string; exitCode?: number };
};

export interface ChatLibrary {
  workspaceId: string;
  chats: ChatHeader[];
  current: ChatDocument;
  memory: ProjectMemory;
  useHistory: boolean;
  memoryNeedsReview: boolean;
  warning?: string;
  earlier: number;
}

export type ChatTarget = { workspaceId: string; chatId: string };
export type ChatLibraryAction =
  | { type: 'load' }
  | ({ type: 'new' | 'select' | 'clear' | 'delete' } & ChatTarget)
  | ({ type: 'draft' | 'rename'; text: string } & ChatTarget)
  | ({ type: 'mode'; mode: ChatMode } & ChatTarget)
  | ({ type: 'memory'; memory: ProjectMemory; useHistory: boolean } & ChatTarget)
  | ({ type: 'remove-attachment'; id: string } & ChatTarget)
  | ({ type: 'attachment-preview'; id: string; part?: number } & ChatTarget)
  | ({ type: 'attachment-part'; id: string; part: number } & ChatTarget)
  | ({ type: 'attach'; imagesOnly?: boolean } & ChatTarget)
  | ({ type: 'search'; text: string } & ChatTarget)
  | ({ type: 'earlier'; before: string } & ChatTarget)
  | ({ type: 'copy' | 'export'; format: ChatFormat } & ChatTarget);

export type ChatSearchResult = { chatId: string; title: string; messageId?: string; excerpt: string };
export type ChatAttachmentPreview = { mime: string; content: string; parts: number };
export type ChatLibraryResult = ChatLibrary | ChatSearchResult[] | ChatTurnRecord[] | ChatAttachmentPreview | boolean;

export type ProjectChatRequest = ChatTarget & (
  { id: string; action: 'send'; content: string } |
  { id: string; action: 'retry' | 'regenerate' | 'rerun'; turnId: string; attemptId: string }
);
export type ProjectChatResult = { turn?: ChatTurnRecord; error?: string };
export type ChatIdentity = ChatTarget & { requestId: string };
export type ChatAccepted = ChatIdentity & { turn: ChatTurnRecord; title: string };
export type AppConfirmation = {
  title: string; message: string; detail?: string; confirmLabel: string; destructive?: boolean;
};

export const localDraftBytes = 2 * 1024 * 1024;
export const chatRequestBytes = 128 * 1024;
