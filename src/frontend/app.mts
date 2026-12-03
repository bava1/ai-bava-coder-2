import type { DesktopApi } from '../shared/contracts/desktop-api.cjs';
import { createDesktopAdapter } from './core/adapter.mjs';
import { resolveAgentProfile } from './core/agent-profile.mjs';
import { StateHub } from './core/state-hub.mjs';
import { createActivityModule, type AgentActivityApi } from './modules/activity/agent-activity.mjs';
import { createChatModule } from './modules/chat/chat-module.mjs';
import { createExplorerModule, type ExplorerApi } from './modules/explorer/project-explorer.mjs';
import { createReviewModule, type CodingReviewApi } from './modules/review/coding-review.mjs';
import { createSettingsModule, type SettingsCenterApi } from './modules/settings/settings-center.mjs';
import { createAppShell } from './shell/app-shell.mjs';

declare global {
  interface Window {
    desktop: DesktopApi;
  }
}

const adapter = createDesktopAdapter(window.desktop);
const hub = new StateHub();
const profile = resolveAgentProfile();
const shell = createAppShell(profile, adapter, hub);

shell.register(createExplorerModule());
shell.register(createReviewModule());
shell.register(createActivityModule((chatId) => shell.getApi<CodingReviewApi>('coding-review')?.diagnostics(chatId) ?? ''));
shell.register(createSettingsModule());
shell.register(createChatModule({
  getActivity: () => shell.getApi<AgentActivityApi>('activity'),
  getExplorer: () => shell.getApi<ExplorerApi>('explorer'),
  getReview: () => shell.getApi<CodingReviewApi>('coding-review'),
  getSettings: () => shell.getApi<SettingsCenterApi>('settings'),
  setShellStatus: (status, warning) => shell.setStatus(status, warning),
}));

shell.mountAll();
