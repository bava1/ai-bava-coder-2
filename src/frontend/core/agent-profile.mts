import type { ChatMode } from '../../shared/types/chat.cjs';

export type FeatureSlot = 'left-panel' | 'center-chat' | 'right-panel' | 'settings-modal';

export interface AgentProfileManifest {
  readonly id: string;
  readonly name: string;
  readonly slots: readonly FeatureSlot[];
  readonly enabledModules: readonly string[];
  readonly chatModes: readonly ChatMode[];
  readonly settingsTabs: readonly string[];
}

export const codingAgentProfile: AgentProfileManifest = {
  id: 'coding-agent',
  name: 'Coding Agent',
  slots: ['left-panel', 'center-chat', 'right-panel', 'settings-modal'],
  enabledModules: ['explorer', 'coding-review', 'activity', 'chat', 'settings'],
  chatModes: ['demo', 'chat', 'inspect', 'coding'],
  settingsTabs: [
    'settings-general',
    'settings-appearance',
    'settings-providers',
    'settings-agent',
    'settings-workspace',
    'settings-memory',
    'settings-tools',
    'settings-security',
    'settings-history',
    'settings-shortcuts',
    'settings-about',
  ],
};

export const assistantProfile: AgentProfileManifest = {
  id: 'chat-assistant',
  name: 'Chat Assistant',
  slots: ['left-panel', 'center-chat', 'settings-modal'],
  enabledModules: ['chat', 'settings'],
  chatModes: ['demo', 'chat'],
  settingsTabs: [
    'settings-general',
    'settings-appearance',
    'settings-providers',
    'settings-workspace',
    'settings-history',
    'settings-shortcuts',
    'settings-about',
  ],
};

export const agentProfiles: Record<string, AgentProfileManifest> = {
  [codingAgentProfile.id]: codingAgentProfile,
  [assistantProfile.id]: assistantProfile,
};

export function resolveAgentProfile(profileId?: string): AgentProfileManifest {
  const configuredId = profileId ?? (typeof document !== 'undefined' ? document.body?.dataset.agentProfile : undefined);
  return (configuredId && agentProfiles[configuredId]) || codingAgentProfile;
}
