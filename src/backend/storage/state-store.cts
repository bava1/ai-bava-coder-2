import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute } from 'node:path';
import type { ApplicationSettings, ChatSettings, DesktopPreferences, ThemeSource } from '../../shared/contracts/desktop-api.cjs';
import { parseChatSettings } from '../app/desktop-validation.cjs';
import { isRecord } from '../providers/llm-provider.cjs';
import { defaultAiModel, providerOfModel } from '../providers/ai-provider.cjs';
import type { AiModel, ProviderId } from '../providers/ai-provider.cjs';
import { describeWorkspace } from '../workspace/workspace.cjs';
import { defaultAgentSettings, parseAgentSettings } from '../agent/execution/execution-settings.cjs';
import type { AgentSettings } from '../agent/execution/execution-settings.cjs';
import { defaultApprovalSettings, parseApprovalSettings } from '../agent/security/approval-policy.cjs';
import type { ApprovalSettings } from '../agent/security/approval-policy.cjs';

interface StoredState {
  version: 1;
  workspacePath: string | null;
  recentWorkspaces: string[];
  settings: ApplicationSettings;
  chat?: ChatSettings;
  agent?: AgentSettings;
  approval?: ApprovalSettings;
}

const defaultChat: ChatSettings = { mode: 'coding', model: defaultAiModel };
const maxRecentWorkspaces = 12;

function validWorkspacePath(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 1024 && isAbsolute(value) && !value.includes('\0');
}

function recentPaths(paths: string[]): string[] {
  return [...new Map(paths.map((path) => [path.toLowerCase(), path])).values()].slice(0, maxRecentWorkspaces);
}
const defaultApplication: ApplicationSettings = { compactLayout: false, sendWithEnter: true };

export function desktopDefaults() {
  return { ...defaultApplication, chat: { ...defaultChat }, agent: defaultAgentSettings(), approval: defaultApprovalSettings() };
}

export function isThemeSource(value: unknown): value is ThemeSource {
  return value === 'dark' || value === 'light' || value === 'system';
}

export function parseSettings(value: unknown): ApplicationSettings {
  if (!isRecord(value) ||
      typeof value.compactLayout !== 'boolean' ||
      typeof value.sendWithEnter !== 'boolean' || (value.theme !== undefined && !isThemeSource(value.theme))) {
    throw new Error('Invalid application settings.');
  }
  return { compactLayout: value.compactLayout, sendWithEnter: value.sendWithEnter, ...(value.theme && { theme: value.theme }) };
}

function parseStoredState(value: unknown): { state: StoredState; recovered: boolean } {
  if (!isRecord(value) || value.version !== 1) {
    throw new Error('Unsupported desktop state.');
  }
  const workspacePath = validWorkspacePath(value.workspacePath) ? value.workspacePath : null;
  const recentWorkspaces = recentPaths([
    ...(workspacePath ? [workspacePath] : []),
    ...(Array.isArray(value.recentWorkspaces) ? value.recentWorkspaces.filter(validWorkspacePath) : []),
  ]);
  const settings = isRecord(value.settings) ? value.settings : {};
  const compactLayout = typeof settings.compactLayout === 'boolean' ? settings.compactLayout : defaultApplication.compactLayout;
  const sendWithEnter = typeof settings.sendWithEnter === 'boolean' ? settings.sendWithEnter : defaultApplication.sendWithEnter;
  const theme = isThemeSource(settings.theme) ? settings.theme : undefined;
  const state: StoredState = { version: 1, workspacePath, recentWorkspaces, settings: { compactLayout, sendWithEnter, ...(theme && { theme }) } };
  let recovered = value.workspacePath !== workspacePath || settings.compactLayout !== compactLayout ||
    settings.sendWithEnter !== sendWithEnter || settings.theme !== theme;
  if (value.chat !== undefined) {
    try {
      state.chat = parseChatSettings(value.chat);
    } catch {
      recovered = true;
    }
  }
  if (value.agent !== undefined) {
    try { state.agent = parseAgentSettings(value.agent); }
    catch { recovered = true; }
  }
  if (value.approval !== undefined) {
    try { state.approval = parseApprovalSettings(value.approval); }
    catch { recovered = true; }
  }
  return { state, recovered };
}

export class StateStore {
  private state: StoredState = {
    version: 1,
    workspacePath: null,
    recentWorkspaces: [],
    settings: { ...defaultApplication },
  };

  private warning: string | null = null;
  private pendingWrite: Promise<void> = Promise.resolve();

  constructor(private readonly path: string) {}

  async load(): Promise<void> {
    try {
      const { state, recovered } = parseStoredState(JSON.parse(await readFile(this.path, 'utf8')));
      this.state = state;
      this.warning = null;
      if (recovered) {
        this.warning = 'Some saved desktop settings could not be loaded. Valid settings were kept.';
        console.warn(this.warning);
      }
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      this.warning = 'Saved desktop state could not be loaded. Default values are in use.';
      console.warn('Could not load desktop state:', error);
    }
  }

  async snapshot(): Promise<DesktopPreferences> {
    const { workspacePath, settings, recentWorkspaces } = this.state;
    const storageWarning = this.warning;
    return { workspace: await describeWorkspace(workspacePath), settings: { ...settings }, storageWarning,
      recentWorkspaces: recentWorkspaces.map((path) => ({ path, name: basename(path) || path })) };
  }

  setWorkspace(workspacePath: string | null): Promise<void> {
    return this.update((state) => ({ workspacePath, recentWorkspaces: workspacePath
      ? recentPaths([workspacePath, ...state.recentWorkspaces.filter((path) => path.toLowerCase() !== workspacePath.toLowerCase())])
      : state.recentWorkspaces }));
  }

  recentWorkspace(path: unknown): string {
    const known = validWorkspacePath(path) && this.state.recentWorkspaces.find((entry) => entry.toLowerCase() === path.toLowerCase());
    if (!known) throw new Error('This folder is no longer in Recent Workspaces.');
    return known;
  }

  forgetWorkspace(path: string): Promise<void> {
    return this.update((state) => ({
      workspacePath: state.workspacePath?.toLowerCase() === path.toLowerCase() ? null : state.workspacePath,
      recentWorkspaces: state.recentWorkspaces.filter((entry) => entry.toLowerCase() !== path.toLowerCase()),
    }));
  }

  chatSettings(): ChatSettings {
    return { ...(this.state.chat ?? defaultChat) };
  }

  agentSettings(): AgentSettings {
    const settings = this.state.agent ?? defaultAgentSettings();
    return { profile: settings.profile, custom: { ...settings.custom } };
  }

  approvalSettings(): ApprovalSettings {
    return parseApprovalSettings(this.state.approval ?? defaultApprovalSettings());
  }

  workspacePath(): string | null {
    return this.state.workspacePath;
  }

  theme(): ThemeSource { return this.state.settings.theme ?? 'dark'; }

  setTheme(theme: ThemeSource): Promise<void> {
    return this.update((state) => ({ settings: { ...state.settings, theme } }));
  }

  setChatModel(model: AiModel): Promise<void> {
    return this.update((state) => ({ chat: { ...(state.chat ?? defaultChat), model } }));
  }

  setSettings(settings: ApplicationSettings, chat?: ChatSettings, agent?: AgentSettings, approval?: ApprovalSettings): Promise<void> {
    const patch: Partial<StoredState> = { settings: { ...settings } };
    if (chat) patch.chat = { ...chat };
    if (agent) patch.agent = parseAgentSettings(agent);
    if (approval) patch.approval = parseApprovalSettings(approval);
    return this.update((state) => ({ ...patch, settings: { ...state.settings, ...settings } }));
  }

  resetProviderModel(providerId: ProviderId, fallbackModel: AiModel = defaultAiModel): Promise<void> {
    return this.update((state) => state.chat && providerOfModel(state.chat.model) === providerId
      ? { chat: { mode: state.chat.mode, model: fallbackModel } } : {});
  }

  private update(patch: (state: StoredState) => Partial<Omit<StoredState, 'version'>>): Promise<void> {
    const write = this.pendingWrite.then(async () => {
      const next = { ...this.state, ...patch(this.state) };
      const tempPath = `${this.path}.${randomUUID()}.tmp`;
      await mkdir(dirname(this.path), { recursive: true });
      try {
        await writeFile(tempPath, `${JSON.stringify(next, null, 2)}\n`, { flag: 'wx' });
        await rename(tempPath, this.path);
      } catch (error: unknown) {
        await unlink(tempPath).catch(() => undefined);
        throw error;
      }
      this.state = next;
      this.warning = null;
    });
    this.pendingWrite = write.catch(() => undefined);
    return write;
  }
}
