import type { AiModel, ProviderId } from '../../backend/providers/ai-provider.cjs';
import type { AgentEvent } from '../../backend/agent/core/agent-core.cjs';
import type { AgentSettings, agentPresets, customRanges } from '../../backend/agent/execution/execution-settings.cjs';
import type { DirectoryPage, FilePage } from '../../backend/workspace/workspace-explorer.cjs';
import type { ApprovalSettings, ApprovalStatus } from '../../backend/agent/security/approval-policy.cjs';
import type { HistorySummary } from '../../backend/agent/coding/coding-journal.cjs';
import type { TestRunResult } from '../../backend/agent/coding/coding-process.cjs';
import type { PanelWidths } from '../../backend/app/window-state.cjs';
import type { AppConfirmation, ChatAccepted, ChatApproval, ChatIdentity, ChatLibrary, ChatLibraryAction, ChatLibraryResult, ChatTarget,
  ProjectChatRequest, ProjectChatResult } from '../../backend/chat/chat-data.cjs';

export type ThemeSource = 'dark' | 'light' | 'system';
export interface ApplicationSettings {
  compactLayout: boolean;
  sendWithEnter: boolean;
  theme?: ThemeSource;
}

export type WorkspaceState =
  | { status: 'empty' }
  | { status: 'ready' | 'unavailable'; path: string; name: string };

export interface ChatSettings {
  mode: 'demo' | 'ai' | 'coding';
  model: AiModel;
}

export interface NvidiaKeyStatus {
  saved: boolean;
  availability: 'available' | 'unavailable' | 'unreadable';
}

export interface NvidiaKeyResult {
  status: NvidiaKeyStatus;
  error?: string;
  state?: DesktopState;
}

export interface ProviderModelEntry {
  id: string;
  provider: ProviderId;
  label: string;
  free: boolean;
  tools: boolean;
  vision: boolean;
  contextLength?: number;
}

export type ProviderConnectionStatus = {
  checkedAt: number;
  total: number;
  freeCount: number;
  toolCount: number;
} | null;

export interface ProviderSummary {
  id: ProviderId;
  name: string;
  baseUrl: string;
  builtin: boolean;
  presetId?: string;
}

export interface ProviderPresetInfo {
  id: string;
  name: string;
  baseUrl: string;
  placeholder: string;
}

export interface AddProviderInput {
  presetId?: string;
  name: string;
  baseUrl?: string;
}

export interface ProviderMutationResult {
  ok: boolean;
  provider?: ProviderSummary;
  error?: string;
  state?: DesktopState;
}

export interface ProviderTestResult {
  ok: boolean;
  status?: ProviderConnectionStatus;
  error?: string;
  state?: DesktopState;
}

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
export type FilesChanged = { workspace: string; paths: string[] };
export type ApprovalGeometry = { id: string; x: number; y: number; width: number; height: number; top: number; bottom: number };

export type ChatResult =
  | { status: 'completed'; answer: string }
  | { status: 'partial'; message: string; summary: string; code?: string }
  | { status: 'stopped'; message?: string; summary?: string }
  | { status: 'error'; message: string; code?: string };

export interface DesktopPreferences {
  workspace: WorkspaceState;
  recentWorkspaces: { path: string; name: string }[];
  settings: ApplicationSettings;
  storageWarning: string | null;
}

export interface DesktopState extends DesktopPreferences {
  serversRunning: boolean;
  chat: ChatSettings;
  models: readonly AiModel[];
  modelCatalog: ProviderModelEntry[];
  providers: ProviderSummary[];
  nvidiaKey: NvidiaKeyStatus;
  providerKeys: Record<string, NvidiaKeyStatus>;
  providerConnections: Record<string, ProviderConnectionStatus>;
  agent: AgentSettings;
  approval: ApprovalStatus;
  panels: PanelWidths;
  configuration: {
    version: string;
    presets: typeof agentPresets;
    ranges: typeof customRanges;
    defaults: ApplicationSettings & { chat: ChatSettings; agent: AgentSettings; approval: ApprovalSettings };
    providerPresets: readonly ProviderPresetInfo[];
    modelLabels: Record<AiModel, string>;
    workspaceModel: AiModel;
    workspaceModels: Record<AiModel, AiModel>;
    fileKiB: number;
    workspaceReadKiB: number;
    directoryEntries: number;
    testTimeoutSeconds: number;
    testOutputKiB: number;
    testMaxProcesses: number;
    testMemoryMiB: number;
    historySessions: number;
    historyMiB: number;
  };
}

export type SelectWorkspaceResult =
  | { outcome: 'cancelled' }
  | { outcome: 'selected'; state: DesktopState };

export interface DesktopApi {
  getState(): Promise<DesktopState>;
  selectWorkspace(): Promise<SelectWorkspaceResult>;
  stopServers(): Promise<void>;
  onServersChanged(callback: (running: boolean) => void): () => void;
  setTheme(theme: ThemeSource): Promise<DesktopState>;
  switchWorkspace(path: string | null): Promise<SelectWorkspaceResult>;
  forgetWorkspace(path: string): Promise<SelectWorkspaceResult>;
  listProjectFiles(path: string): Promise<DirectoryPage>;
  previewProjectFile(path: string, startLine: number): Promise<FilePage>;
  revokeApproval(): Promise<DesktopState>;
  onApprovalActivity(callback: (entry: string, identity?: ChatIdentity) => void): () => void;
  onApprovalRecord(callback: (entry: { target: ChatTarget; record: ChatApproval }) => void): void;
  onApprovalScroll(callback: (delta: number) => void): void;
  positionApproval(geometry: ApprovalGeometry | null): void;
  onApprovalStorageWarning(callback: (message: string) => void): void;
  showApprovalFor(target: ChatTarget, suspended: boolean): Promise<void>;
  focusApproval(): Promise<void>;
  codingHistory(): Promise<HistorySummary[]>;
  undoCodingChanges(): Promise<boolean>;
  onTestRun(callback: (result: TestRunResult & ChatIdentity) => void): () => void;
  saveSettings(settings: ApplicationSettings & { chat?: ChatSettings; agent?: AgentSettings; approval?: ApprovalSettings }): Promise<DesktopState>;
  replaceNvidiaKey(): Promise<NvidiaKeyResult>;
  removeNvidiaKey(): Promise<NvidiaKeyResult>;
  replaceProviderKey(provider: ProviderId): Promise<NvidiaKeyResult>;
  removeProviderKey(provider: ProviderId): Promise<NvidiaKeyResult>;
  testProvider(provider: ProviderId): Promise<ProviderTestResult>;
  addProvider(input: AddProviderInput): Promise<ProviderMutationResult>;
  removeProvider(provider: ProviderId): Promise<ProviderMutationResult>;
  chatLibrary(action: ChatLibraryAction): Promise<ChatLibraryResult>;
  startChat(request: ProjectChatRequest): Promise<ProjectChatResult>;
  stopChat(id: string): Promise<void>;
  onFlushDraft(callback: () => Promise<void>): () => void;
  onChatDelta(callback: (delta: ChatDelta) => void): () => void;
  onChatAccepted(callback: (value: ChatAccepted) => void): () => void;
  onAppConfirmation(callback: (value: AppConfirmation) => Promise<boolean>): () => void;
  onAgentEvent(callback: (event: AgentEvent & ChatIdentity) => void): () => void;
  onAttachments(target: () => ChatTarget | undefined, callback: (library: ChatLibrary | null, error?: string) => void): () => void;
  openChatLink(url: string): Promise<void>;
  showContextMenu(request: DesktopMenuRequest): Promise<DesktopMenuAction>;
  copyChatText(text: string): Promise<void>;
  zoom(direction: -1 | 0 | 1): Promise<number>;
  savePanelWidths(panels: PanelWidths): Promise<void>;
  onWorkspaceDropped(callback: (state: SelectWorkspaceResult | null) => void, flush?: () => Promise<void>): () => void;
  onFilesChanged(callback: (change: FilesChanged) => void): () => void;
  onExecutionPhase(callback: (phase: ExecutionPhase) => void): () => void;
}

