import { session } from 'electron';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const assets = new Map([
  ['/approval.html', 'text/html; charset=utf-8'],
  ['/approval.mjs', 'text/javascript; charset=utf-8'],
  ['/styles.css', 'text/css; charset=utf-8'],
]);

export function approvalPreferences(host: 'approval' | 'inline-approval') {
  const partition = session.fromPartition(host + ':' + randomUUID(), { cache: false });
  partition.setPermissionRequestHandler((_contents, _permission, respond) => respond(false));
  partition.setPermissionCheckHandler(() => false);
  partition.on('will-download', (event) => event.preventDefault());
  partition.protocol.handle('app', async (request) => {
    const url = new URL(request.url);
    const type = assets.get(url.pathname);
    if (!type || url.host !== host || url.search || request.method !== 'GET') return new Response(null, { status: 404 });
    return new Response(await readFile(join(__dirname, '..', '..', '..', 'renderer', url.pathname.slice(1)), 'utf8'), {
      headers: { 'Content-Type': type, 'X-Content-Type-Options': 'nosniff',
        'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'" },
    });
  });
  return { session: partition, preload: join(__dirname, '..', 'preload', 'approval-preload.cjs'), contextIsolation: true,
    sandbox: true, nodeIntegration: false, devTools: false };
}
