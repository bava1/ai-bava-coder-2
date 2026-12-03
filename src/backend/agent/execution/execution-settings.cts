import { isRecord } from '../../../shared/utils/errors.cjs';
import {
  agentPresets,
  customRanges,
  fixedAgentBudgets,
  type AgentProfile,
  type AgentSettings,
  type AgentValues,
  type ExecutionLimits,
} from '../../../shared/types/agent/index.cjs';

export {
  agentPresets,
  customRanges,
  fixedAgentBudgets,
  type AgentProfile,
  type AgentSettings,
  type AgentValues,
  type ExecutionLimits,
};

export function defaultAgentSettings(): AgentSettings {
  return { profile: 'unlimited', custom: { ...agentPresets.standard } };
}

export function parseAgentSettings(input: unknown): AgentSettings {
  if (!isRecord(input) || typeof input.profile !== 'string' ||
      (input.profile !== 'custom' && input.profile !== 'unlimited' && !Object.hasOwn(agentPresets, input.profile)) || !isRecord(input.custom)) {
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

export function executionLimits(settings: AgentSettings): ExecutionLimits {
  if (settings.profile === 'unlimited') {
    return {
      profile: 'unlimited',
      steps: Number.MAX_SAFE_INTEGER,
      calls: Number.MAX_SAFE_INTEGER,
      timeoutMs: Number.MAX_SAFE_INTEGER,
      readBytes: Number.MAX_SAFE_INTEGER,
      resultBytes: fixedAgentBudgets.resultBytes,
      totalResultBytes: Number.MAX_SAFE_INTEGER,
      contextBytes: fixedAgentBudgets.contextBytes,
    };
  }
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
