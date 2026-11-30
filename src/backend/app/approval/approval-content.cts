import { session } from 'electron';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const assets = new Map([
  ['/approval.html', { path: ['windows', 'approval', 'approval.html'], type: 'text/html; charset=utf-8' }],
  ['/approval.mjs', { path: ['windows', 'approval', 'approval.mjs'], type: 'text/javascript; charset=utf-8' }],
  ['/approval.css', { path: ['windows', 'approval', 'approval.css'], type: 'text/css; charset=utf-8' }],
  ['/base.css', { path: ['styles', 'base.css'], type: 'text/css; charset=utf-8' }],
  ['/explorer.css', { path: ['styles', 'explorer.css'], type: 'text/css; charset=utf-8' }],
]);

export function approvalPreferences(host: 'approval' | 'inline-approval') {
  const partition = session.fromPartition(host + ':' + randomUUID(), { cache: false });
  partition.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
  partition.setPermissionCheckHandler(() => false);
  partition.on('will-download', (event) => event.preventDefault());
  partition.protocol.handle('app', async (request) => {
    const url = new URL(request.url);
    const asset = assets.get(url.pathname);
    if (!asset || url.host !== host || url.search || request.method !== 'GET') return new Response(null, { status: 404 });
    return new Response(await readFile(join(__dirname, '..', '..', '..', 'frontend', ...asset.path), 'utf8'), {
      headers: { 'Content-Type': asset.type, 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" },
    });
  });
  return { session: partition, preload: join(__dirname, '..', 'preload', 'approval-preload.cjs'), contextIsolation: true,
    sandbox: true, nodeIntegration: false, devTools: false };
}
