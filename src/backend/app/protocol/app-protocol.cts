import { protocol } from 'electron';
import { readFile } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';

const mimeTypes: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

const sharedExtensions = new Set(['.js', '.mjs']);

const desktopCsp =
  "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; base-uri 'none'; form-action 'none'";

protocol.registerSchemesAsPrivileged([
  { scheme: 'app', privileges: { standard: true, secure: true } },
]);

function resolveStaticAsset(
  pathname: string,
  rendererRoot: string,
  sharedRoot: string,
): { filePath: string; contentType: string; isHtml: boolean } | undefined {
  if (!pathname.startsWith('/') || pathname.includes('\0') || pathname.includes('\\')) return undefined;
  const decoded = (() => {
    try { return decodeURIComponent(pathname); } catch { return undefined; }
  })();
  if (!decoded || decoded.includes('\0') || decoded.includes('\\')) return undefined;

  const isShared = decoded.startsWith('/shared/');
  const root = resolve(isShared ? sharedRoot : rendererRoot);
  const relative = isShared ? decoded.slice('/shared/'.length) : decoded.slice(1);
  if (!relative || relative.endsWith('/')) return undefined;

  const ext = extname(relative).toLowerCase();
  if (isShared && !sharedExtensions.has(ext)) return undefined;
  const contentType = mimeTypes[ext];
  if (!contentType) return undefined;

  const candidate = resolve(root, relative);
  if (!candidate.startsWith(root + sep)) return undefined;
  return { filePath: candidate, contentType, isHtml: ext === '.html' };
}

export function registerAppProtocol(rendererDir: string, sharedDir: string): void {
  const rendererRoot = resolve(rendererDir);
  const sharedRoot = resolve(sharedDir);

  protocol.handle('app', async (request) => {
    const url = new URL(request.url);
    if (request.method !== 'GET' || url.host !== 'desktop' || url.search) {
      return new Response(null, { status: 404 });
    }
    const target = resolveStaticAsset(url.pathname, rendererRoot, sharedRoot);
    if (!target) return new Response(null, { status: 404 });
    try {
      const content = await readFile(target.filePath);
      return new Response(content, {
        headers: {
          'Content-Type': target.contentType,
          'X-Content-Type-Options': 'nosniff',
          ...(target.isHtml && { 'Content-Security-Policy': desktopCsp }),
        },
      });
    } catch {
      return new Response(null, { status: 404 });
    }
  });
}
