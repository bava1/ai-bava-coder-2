import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { IpcRendererEvent } from 'electron';
import type { ChatDelta, DesktopApi, DesktopState, ExecutionPhase, FilesChanged } from '../../../shared/contracts/desktop-api.cjs';
import type { AgentEvent } from '../../../shared/types/agent/index.cjs';
import type { TestRunResult } from '../../../shared/types/agent/index.cjs';
import type { AppConfirmation, ChatAccepted, ChatIdentity } from '../../../shared/types/chat.cjs';

const desktop: DesktopApi = {
  getState: () => ipcRenderer.invoke('desktop:get-state'),
  selectWorkspace: () => ipcRenderer.invoke('desktop:select-workspace'),
  stopServers: () => ipcRenderer.invoke('desktop:stop-servers'),
  setTheme: (theme) => ipcRenderer.invoke('desktop:set-theme', theme),
  onServersChanged: (callback) => {
    const listener = (_event: IpcRendererEvent, running: boolean) => { if (typeof running === 'boolean') callback(running); };
    ipcRenderer.on('desktop:servers-changed', listener);
    return () => ipcRenderer.removeListener('desktop:servers-changed', listener);
  },
  switchWorkspace: (path) => ipcRenderer.invoke('desktop:switch-workspace', path),
  forgetWorkspace: (path) => ipcRenderer.invoke('desktop:forget-workspace', path),
  listProjectFiles: (path) => ipcRenderer.invoke('desktop:list-project-files', path),
  previewProjectFile: (path, startLine) => ipcRenderer.invoke('desktop:preview-project-file', path, startLine),
  revokeApproval: () => ipcRenderer.invoke('desktop:revoke-approval'),
  onApprovalRecord: (callback) => { ipcRenderer.on('desktop:approval-record', (_event, entry) => callback(entry)); },
  onApprovalScroll: (callback) => { ipcRenderer.on('desktop:approval-scroll', (_event, delta) => callback(delta)); },
  positionApproval: (geometry) => ipcRenderer.send('desktop:approval-position', geometry),
  onApprovalStorageWarning: (callback) => { ipcRenderer.on('desktop:approval-storage-warning', (_event, message) => callback(message)); },
  showApprovalFor: (target, suspended) => ipcRenderer.invoke('desktop:approval-ui', target.workspaceId, target.chatId, suspended),
  focusApproval: () => ipcRenderer.invoke('desktop:focus-approval'),
  onApprovalActivity: (callback) => {
    const listener = (_event: IpcRendererEvent, payload: { entry: string; identity?: ChatIdentity }) => callback(payload.entry, payload.identity);
    ipcRenderer.on('desktop:approval-activity', listener);
    return () => ipcRenderer.removeListener('desktop:approval-activity', listener);
  },
  codingHistory: () => ipcRenderer.invoke('desktop:coding-history'),
  undoCodingChanges: () => ipcRenderer.invoke('desktop:undo-coding'),
  onTestRun: (callback) => {
    const listener = (_event: IpcRendererEvent, result: TestRunResult & ChatIdentity): void => callback(result);
    ipcRenderer.on('desktop:test-run', listener);
    return () => ipcRenderer.removeListener('desktop:test-run', listener);
  },
  saveSettings: (settings) => ipcRenderer.invoke('desktop:save-settings', settings),
  selectModel: (model) => ipcRenderer.invoke('desktop:select-model', model),
  onProviderHealthChanged: (callback) => {
    const listener = (_event: IpcRendererEvent, state: DesktopState) => callback(state);
    ipcRenderer.on('desktop:providers-updated', listener);
    return () => ipcRenderer.removeListener('desktop:providers-updated', listener);
  },
  replaceNvidiaKey: () => ipcRenderer.invoke('desktop:replace-nvidia-key'),
  removeNvidiaKey: () => ipcRenderer.invoke('desktop:remove-nvidia-key'),
  replaceProviderKey: (provider) => ipcRenderer.invoke('desktop:replace-provider-key', provider),
  removeProviderKey: (provider) => ipcRenderer.invoke('desktop:remove-provider-key', provider),
  testProvider: (provider) => ipcRenderer.invoke('desktop:test-provider', provider),
  checkProviderLimits: (provider) => ipcRenderer.invoke('desktop:check-provider-limits', provider),
  addProvider: (input) => ipcRenderer.invoke('desktop:add-provider', input),
  removeProvider: (provider) => ipcRenderer.invoke('desktop:remove-provider', provider),
  chatLibrary: (action) => ipcRenderer.invoke('desktop:chat-library', action),
  startChat: (request) => ipcRenderer.invoke('desktop:start-chat', request),
  stopChat: (id) => ipcRenderer.invoke('desktop:stop-chat', id),
  onFlushDraft: (callback) => {
    const listener = () => {
      void callback().then(() => ipcRenderer.invoke('desktop:draft-flushed', true),
        () => ipcRenderer.invoke('desktop:draft-flushed', false)).catch(() => undefined);
    };
    ipcRenderer.on('desktop:flush-draft', listener);
    return () => ipcRenderer.removeListener('desktop:flush-draft', listener);
  },
  openChatLink: (url) => ipcRenderer.invoke('desktop:chat-link', url),
  onChatDelta: (callback) => {
    const listener = (_event: IpcRendererEvent, delta: ChatDelta): void => callback(delta);
    ipcRenderer.on('desktop:chat-delta', listener);
    return () => ipcRenderer.removeListener('desktop:chat-delta', listener);
  },
  onChatAccepted: (callback) => {
    const listener = (_event: IpcRendererEvent, accepted: ChatAccepted) => callback(accepted);
    ipcRenderer.on('desktop:chat-accepted', listener);
    return () => ipcRenderer.removeListener('desktop:chat-accepted', listener);
  },
  onAppConfirmation: (callback) => {
    const listener = (_event: IpcRendererEvent, { id, ...prompt }: AppConfirmation & { id: string }) => {
      void Promise.resolve().then(() => callback(prompt)).catch(() => false)
        .then((confirmed) => ipcRenderer.invoke('desktop:app-confirmation-result', id, confirmed === true))
        .catch(() => undefined);
    };
    ipcRenderer.on('desktop:app-confirmation', listener);
    return () => ipcRenderer.removeListener('desktop:app-confirmation', listener);
  },
  onAgentEvent: (callback) => {
    const listener = (_event: IpcRendererEvent, data: AgentEvent & ChatIdentity): void => callback(data);
    ipcRenderer.on('desktop:agent-event', listener);
    return () => ipcRenderer.removeListener('desktop:agent-event', listener);
  },
  showContextMenu: (request) => ipcRenderer.invoke('desktop:context-menu', request),
  copyChatText: (text) => ipcRenderer.invoke('desktop:copy-chat', text),
  zoom: (direction) => ipcRenderer.invoke('desktop:zoom', direction),
  savePanelWidths: (panels) => ipcRenderer.invoke('desktop:panel-widths', panels),
  onFilesChanged: (callback) => {
    const listener = (_event: IpcRendererEvent, change: FilesChanged) => callback(change);
    ipcRenderer.on('desktop:files-changed', listener);
    return () => ipcRenderer.removeListener('desktop:files-changed', listener);
  },
  onExecutionPhase: (callback) => {
    const listener = (_event: IpcRendererEvent, phase: ExecutionPhase) => callback(phase);
    ipcRenderer.on('desktop:execution-phase', listener);
    return () => ipcRenderer.removeListener('desktop:execution-phase', listener);
  },
  onWorkspaceDropped: (callback, flush) => {
    const dragover = (event: DragEvent) => {
      if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
    };
    const drop = (event: DragEvent) => {
      if (!event.dataTransfer?.types.includes('Files')) return;
      event.preventDefault();
      if (!event.isTrusted || event.dataTransfer.files.length !== 1 ||
          !(event.target instanceof Element && event.target.closest('.workspace'))) return;
      const file = event.dataTransfer.files[0];
      if (!file) return;
      const path = webUtils.getPathForFile(file);
      if (path) void Promise.resolve(flush?.()).then(() => ipcRenderer.invoke('desktop:drop-workspace', path)).then(callback, () => callback(null));
    };
    window.addEventListener('dragover', dragover, true);
    window.addEventListener('drop', drop, true);
    return () => {
      window.removeEventListener('dragover', dragover, true);
      window.removeEventListener('drop', drop, true);
    };
  },
  onAttachments: (getTarget, callback) => {
    const failed = (error: unknown) => callback(null, error instanceof Error ? error.message : 'Could not attach the file.');
    const inside = (event: Event) => event.isTrusted && event.target instanceof Element && Boolean(event.target.closest('.composer'));
    const drop = (event: DragEvent) => {
      if (!inside(event) || !event.dataTransfer?.types.includes('Files')) return;
      const target = getTarget();
      if (!target) return;
      event.preventDefault();
      const paths = [...event.dataTransfer.files].map((file) => webUtils.getPathForFile(file));
      if (paths.some((path) => !path)) return failed('One or more dropped items could not be opened.');
      void ipcRenderer.invoke('desktop:drop-attachments', { ...target, paths }).then(callback, failed);
    };
    const paste = (event: ClipboardEvent) => {
      if (!inside(event) || !event.clipboardData) return;
      const files = [...event.clipboardData.files].filter((file) => file.type.startsWith('image/'));
      if (!files.length) return;
      const target = getTarget();
      if (!target) return;
      if (!event.clipboardData.getData('text/plain')) event.preventDefault();
      void (async () => {
        for (const file of files) {
          if (file.size > 4 * 1024 * 1024) return failed('Clipboard image exceeds 4 MiB.');
          callback(await ipcRenderer.invoke('desktop:paste-image', { ...target, mime: file.type, name: file.name,
            data: new Uint8Array(await file.arrayBuffer()) }));
        }
      })().catch(failed);
    };
    window.addEventListener('drop', drop, true);
    window.addEventListener('paste', paste, true);
    return () => {
      window.removeEventListener('drop', drop, true);
      window.removeEventListener('paste', paste, true);
    };
  },
};

contextBridge.exposeInMainWorld('desktop', desktop);
