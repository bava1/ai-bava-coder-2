import { contextBridge, ipcRenderer } from 'electron';
import type { ApprovalApi } from '../../../shared/contracts/approval-api.cjs';

export type { ApprovalApi };

const inline = location.hostname === 'inline-approval';
const channel = inline ? 'inline-approval' : 'approval';
const api: ApprovalApi = {
  get: () => ipcRenderer.invoke(channel + ':get'),
  decide: (id, fingerprint, decision) => ipcRenderer.invoke(channel + ':decide', id, fingerprint, decision),
  leave: () => inline ? ipcRenderer.invoke('inline-approval:leave') : Promise.resolve(),
  viewport: (callback) => { if (inline) ipcRenderer.on('inline-approval:viewport', (_event, height, offset) => callback(height, offset)); },
  scroll: (delta) => { if (inline) ipcRenderer.send('inline-approval:scroll', delta); },
};
contextBridge.exposeInMainWorld('approval', api);
