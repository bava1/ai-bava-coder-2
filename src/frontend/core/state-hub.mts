import type { DesktopState } from '../../shared/contracts/desktop-api.cjs';
import type { ChatIdentity, ChatLibrary } from '../../shared/types/chat.cjs';

export function errorText(error: unknown): string {
  return error instanceof Error
    ? error.message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, '')
    : 'Could not complete the chat action.';
}

export type StateDomain = 'desktop' | 'workspace' | 'providers' | 'settings' | 'library' | 'run';

export interface ActivityEvent {
  title: string;
  detail: string;
  chatId?: string;
  time?: number;
}

type DomainPayloads = {
  desktop: DesktopState;
  workspace: DesktopState['workspace'];
  providers: DesktopState;
  settings: DesktopState['settings'];
  library: ChatLibrary | undefined;
  run: string | undefined;
};

/**
 * Central frontend event & state hub decoupling UI modules from each other.
 */
export class StateHub {
  private desktop?: DesktopState;
  private currentLibrary?: ChatLibrary;
  private activeRunChatId?: string;
  private choosingWorkspace = false;
  private visiblePredicate: (identity: ChatIdentity) => boolean = () => false;

  private readonly domainListeners = new Map<StateDomain, Set<(payload: never) => void>>();
  private readonly activityListeners = new Set<(event: ActivityEvent) => void>();
  private readonly noticeListeners = new Set<(message: string) => void>();
  private readonly settingsListeners = new Set<(category?: string) => void>();
  private readonly librarySyncListeners = new Set<(view: ChatLibrary) => void>();

  desktopState(): DesktopState | undefined {
    return this.desktop;
  }

  library(): ChatLibrary | undefined {
    return this.currentLibrary;
  }

  activeRun(): string | undefined {
    return this.activeRunChatId;
  }

  isChoosingWorkspace(): boolean {
    return this.choosingWorkspace;
  }

  setChoosingWorkspace(value: boolean): void {
    this.choosingWorkspace = value;
  }

  setVisibleCheck(predicate: (identity: ChatIdentity) => boolean): void {
    this.visiblePredicate = predicate;
  }

  isVisible(identity: ChatIdentity): boolean {
    return this.visiblePredicate(identity);
  }

  setDesktopState(next: DesktopState): void {
    const prev = this.desktop;
    this.desktop = next;
    this.emit('desktop', next);

    const prevWs = prev?.workspace.status === 'empty' ? null : prev?.workspace.path;
    const nextWs = next.workspace.status === 'empty' ? null : next.workspace.path;
    if (!prev || prev.workspace.status !== next.workspace.status || prevWs !== nextWs) {
      this.emit('workspace', next.workspace);
    }
    this.emit('providers', next);
    this.emit('settings', next.settings);
  }

  setLibrary(next: ChatLibrary | undefined): void {
    this.currentLibrary = next;
    this.emit('library', next);
  }

  setActiveRun(chatId: string | undefined): void {
    if (this.activeRunChatId === chatId) return;
    this.activeRunChatId = chatId;
    this.emit('run', chatId);
  }

  subscribe<K extends StateDomain>(domain: K, listener: (payload: DomainPayloads[K]) => void, immediate = false): () => void {
    let bucket = this.domainListeners.get(domain);
    if (!bucket) {
      bucket = new Set();
      this.domainListeners.set(domain, bucket);
    }
    const fn = listener as (payload: never) => void;
    bucket.add(fn);
    if (immediate && domain === 'desktop' && this.desktop) listener(this.desktop as DomainPayloads[K]);
    return () => { bucket?.delete(fn); };
  }

  onActivity(listener: (event: ActivityEvent) => void): () => void {
    this.activityListeners.add(listener);
    return () => { this.activityListeners.delete(listener); };
  }

  emitActivity(title: string, detail: string, chatId?: string, time?: number): void {
    const entry: ActivityEvent = { title, detail, ...(chatId ? { chatId } : {}), ...(time ? { time } : {}) };
    for (const listener of this.activityListeners) listener(entry);
  }

  onNotice(listener: (message: string) => void): () => void {
    this.noticeListeners.add(listener);
    return () => { this.noticeListeners.delete(listener); };
  }

  emitNotice(message: string): void {
    for (const listener of this.noticeListeners) listener(message);
  }

  onOpenSettings(listener: (category?: string) => void): () => void {
    this.settingsListeners.add(listener);
    return () => { this.settingsListeners.delete(listener); };
  }

  requestSettings(category?: string): void {
    for (const listener of this.settingsListeners) listener(category);
  }

  onLibraryApplied(listener: (view: ChatLibrary) => void): () => void {
    this.librarySyncListeners.add(listener);
    return () => { this.librarySyncListeners.delete(listener); };
  }

  notifyLibraryApplied(view: ChatLibrary): void {
    for (const listener of this.librarySyncListeners) listener(view);
  }

  private emit<K extends StateDomain>(domain: K, payload: DomainPayloads[K]): void {
    const bucket = this.domainListeners.get(domain);
    if (!bucket) return;
    for (const listener of bucket) (listener as (value: DomainPayloads[K]) => void)(payload);
  }
}
