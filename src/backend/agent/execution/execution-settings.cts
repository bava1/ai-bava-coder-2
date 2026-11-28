import { isRecord } from '../../providers/llm-provider.cjs';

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

export function defaultAgentSettings(): AgentSettings {
  return { profile: 'standard', custom: { ...agentPresets.standard } };
}

export function parseAgentSettings(input: unknown): AgentSettings {
  if (!isRecord(input) || typeof input.profile !== 'string' ||
      (input.profile !== 'custom' && !Object.hasOwn(agentPresets, input.profile)) || !isRecord(input.custom)) {
    throw new Error('Select a valid execution profile and enter all Custom limits.');
  }
  const values = input.custom;
  for (const [key, { min, max }] of Object.entries(customRanges)) {
    const value = values[key];
    if (typeof value !== 'number' || !Number.isInteger(value) || value < min || value > max) {
      throw new Error(`Custom ${key} must be an integer from ${min} to ${max}.`);
    }
  }
  const { steps, calls, timeoutSeconds, readKiB } = values as AgentValues;
  return { profile: input.profile as AgentProfile, custom: { steps, calls, timeoutSeconds, readKiB } };
}

export const fixedAgentBudgets = { resultBytes: 24 * 1024, totalResultBytes: 256 * 1024, contextBytes: 400 * 1024 };

export function executionLimits(settings: AgentSettings) {
  const values = settings.profile === 'custom' ? settings.custom : agentPresets[settings.profile];
  return {
    profile: settings.profile,
    steps: values.steps,
    calls: values.calls,
    timeoutMs: values.timeoutSeconds * 1000,
    readBytes: values.readKiB * 1024,
    ...fixedAgentBudgets,
  };
}

export type ExecutionLimits = ReturnType<typeof executionLimits>;
