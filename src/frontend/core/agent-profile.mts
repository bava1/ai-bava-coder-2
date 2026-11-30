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
