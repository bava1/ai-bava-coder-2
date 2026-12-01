/** Agent execution profiles, user-adjustable ranges and fixed budgets. */
export const agentPresets = {
  quick: { steps: 30, calls: 80, timeoutSeconds: 300, readKiB: 4096 },
  standard: { steps: 80, calls: 200, timeoutSeconds: 1800, readKiB: 16384 },
  deep: { steps: 150, calls: 400, timeoutSeconds: 3600, readKiB: 32768 },
} as const;

export type AgentProfile = keyof typeof agentPresets | 'custom' | 'unlimited';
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
