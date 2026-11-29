import type { AgentProfileManifest, FeatureSlot } from './agent-profile.mjs';
import type { FrontendAdapter } from './adapter.mjs';
import type { StateHub } from './state-hub.mjs';

export interface ModuleContext {
  container: HTMLElement;
  adapter: FrontendAdapter;
  hub: StateHub;
  profile: AgentProfileManifest;
}

export interface MountedModule<TApi = unknown> {
  dispose(): void;
  api?: TApi;
}

export interface FeatureModule<TApi = unknown> {
  readonly id: string;
  readonly slot: FeatureSlot;
  mount(context: ModuleContext): MountedModule<TApi>;
}
