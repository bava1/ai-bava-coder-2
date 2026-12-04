import type { AiModel, ProviderId } from '../types/provider.cjs';
import type { AgentEvent, AgentSettings, agentPresets, customRanges, HistorySummary, TestRunResult } from '../types/agent/index.cjs';
import type { DirectoryPage, FilePage, WorkspaceState } from '../types/workspace.cjs';
import type { ApprovalSettings, ApprovalStatus } from '../types/approval.cjs';
import type { HostSystemInfo } from '../utils/metrics.cjs';
import type { PanelWidths } from '../utils/panel-layout.mjs';
import type {
  AppConfirmation, ChatAccepted, ChatApproval, ChatIdentity, ChatLibrary, ChatLibraryAction,
  ChatLibraryResult, ChatTarget, ProjectChatRequest, ProjectChatResult,
} from '../types/chat.cjs';

import type { ProviderConnectionStatus, ProviderHealth, ProviderModelEntry, ProviderSummary, ProviderPresetInfo, NvidiaKeyStatus,
  NvidiaKeyResult, ProviderTestResult, ProviderLimitsResult, AddProviderInput, ProviderMutationResult } from './provider-api.cjs';
import type { ChatDelta, DesktopMenuAction, DesktopMenuRequest, ExecutionPhase, FilesChanged, ApprovalGeometry } from './chat-api.cjs';
import type { SelectWorkspaceResult } from './workspace-api.cjs';

export type * from './provider-api.cjs';
export type * from './chat-api.cjs';
export type * from './workspace-api.cjs';

export type ThemeSource = 'dark' | 'light' | 'system';
export interface ApplicationSettings {
  compactLayout: boolean;
  sendWithEnter: boolean;
  theme?: ThemeSource;
}

export interface ChatSettings {
  mode: 'demo' | 'ai' | 'coding';
  model: AiModel;
}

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
  providerHealth?: Record<string, ProviderHealth>;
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
    host?: HostSystemInfo;
  };
}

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
  selectModel(model: AiModel): Promise<DesktopState>;
  onProviderHealthChanged(callback: (state: DesktopState) => void): () => void;
  replaceNvidiaKey(): Promise<NvidiaKeyResult>;
  removeNvidiaKey(): Promise<NvidiaKeyResult>;
  replaceProviderKey(provider: ProviderId): Promise<NvidiaKeyResult>;
  removeProviderKey(provider: ProviderId): Promise<NvidiaKeyResult>;
  testProvider(provider: ProviderId): Promise<ProviderTestResult>;
  checkProviderLimits(provider: ProviderId): Promise<ProviderLimitsResult>;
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

