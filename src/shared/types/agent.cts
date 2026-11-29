export const agentPresets = {
  quick: { steps: 30, calls: 80, timeoutSeconds: 300, readKiB: 4096 },
  standard: { steps: 80, calls: 200, timeoutSeconds: 1800, readKiB: 16384 },
  deep: { steps: 150, calls: 400, timeoutSeconds: 3600, readKiB: 32768 },
} as const;

export type AgentProfile = keyof typeof agentPresets | 'custom';
export type AgentValues = { steps: number; calls: number; timeoutSeconds: number; readKiB: number };
export type AgentSettings = { profile: AgentProfile; custom: AgentValues };

export const customRanges = {
  steps: { min: 2, max: 300 },
  calls: { min: 1, max: 600 },
  timeoutSeconds: { min: 15, max: 7200 },
  readKiB: { min: 96, max: 65536 },
} as const satisfies Record<keyof AgentValues, { min: number; max: number }>;

export const fixedAgentBudgets = {
  resultBytes: 24 * 1024,
  totalResultBytes: 256 * 1024,
  contextBytes: 400 * 1024,
};

export interface ExecutionLimits {
  profile: AgentProfile;
  steps: number;
  calls: number;
  timeoutMs: number;
  readBytes: number;
  resultBytes: number;
  totalResultBytes: number;
  contextBytes: number;
}

export type AgentEventType =
  | 'agent_started'
  | 'llm_request_started'
  | 'agent_responding'
  | 'tool_requested'
  | 'tool_started'
  | 'tool_status'
  | 'tool_completed'
  | 'tool_reused'
  | 'tool_failed'
  | 'agent_completed'
  | 'agent_cancelled'
  | 'agent_failed'
  | 'agent_usage';

export interface AgentUsage {
  profile: ExecutionLimits['profile'];
  steps: number;
  maxSteps: number;
  calls: number;
  maxCalls: number;
  elapsedMs: number;
  timeoutMs: number;
  readBytes: number;
  maxReadBytes: number;
}

export interface AgentEvent {
  id: string;
  time: number;
  type: AgentEventType;
  state: 'Thinking' | 'ToolRunning' | 'Responding' | 'Completed' | 'Cancelled' | 'Failed';
  step?: number;
  tool?: string;
  detail: string;
  usage?: AgentUsage;
  operation?: { callId: string; status: string; exitCode?: number };
}

export interface NodeTestDiagnostic {
  command: string;
  status: TestRunResult['status'] | 'no tests found';
  counts?: { total: number; passed: number; failed: number };
  error?: string;
  location?: string;
  testName?: string;
  expected?: string;
  actual?: string;
  stack?: string;
  stdout: string;
  stderr: string;
}

export interface TestRunResult {
  status: 'passed' | 'failed' | 'timeout' | 'cancelled';
  exitCode: number | null;
  stdout: string;
  stderr: string;
  truncated: boolean;
  diagnostic?: NodeTestDiagnostic;
}

export type ChangeOperation = 'create' | 'replace' | 'replace_fragment' | 'remove';

export interface DiffLine {
  kind: 'same' | 'added' | 'removed';
  text: string;
}

export interface FilePreview {
  path: string;
  operation: 'create' | 'replace' | 'remove';
  originalHash: string | null;
  diff: DiffLine[];
}

export type FileEdit = {
  path: string;
  before: string | null;
  after: string | null;
  originalHash: string | null;
};

export interface ChangeBatch {
  identity: string;
  phase: 'prepared' | 'applied' | 'undoing' | 'undone';
  edits: FileEdit[];
}

export interface CodingRecord {
  id: string;
  workspace: string;
  at: number;
  prompt: string;
  status: 'running' | 'completed' | 'partial' | 'stopped' | 'error';
  actions: string[];
  batch?: ChangeBatch;
  earlierBatches?: ChangeBatch[];
}

export type HistorySummary = Omit<CodingRecord, 'batch' | 'earlierBatches'> & {
  recovery?: ChangeBatch['phase'];
  paths: string[];
};
