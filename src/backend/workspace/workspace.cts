import { opendir, readdir, readFile, realpath, stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import type { WorkspaceState } from '../../shared/contracts/desktop-api.cjs';
import type { ContextSource } from '../../shared/types/chat.cjs';

export async function checkDirectory(path: string): Promise<string> {
  const resolved = await realpath(path);
  const directory = await opendir(resolved);
  await directory.close();
  return resolved;
}

export async function describeWorkspace(path: string | null): Promise<WorkspaceState> {
  if (path === null) return { status: 'empty' };

  const name = basename(path) || path;
  try {
    await checkDirectory(path);
    return { status: 'ready', path, name };
  } catch {
    return { status: 'unavailable', path, name };
  }
}

const ignoredOverviewDirs = new Set(['.git', 'node_modules', 'dist', 'release', '.venv', '__pycache__']);

async function readHeadText(filePath: string, maxBytes = 8192, maxChars = 500): Promise<string | undefined> {
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size === 0 || info.size > 256 * 1024) return undefined;
    const raw = await readFile(filePath, 'utf8');
    const lines = raw.slice(0, maxBytes).split(/\r?\n/).map((line) => line.trimEnd()).filter((line) => line.trim().length > 0);
    if (!lines.length) return undefined;
    const excerpt = lines.slice(0, 10).join('\n');
    return excerpt.length > maxChars ? excerpt.slice(0, maxChars).trimEnd() + '...' : excerpt;
  } catch {
    return undefined;
  }
}

async function readPackageSummary(rootPath: string): Promise<string | undefined> {
  try {
    const pkgPath = join(rootPath, 'package.json');
    const info = await stat(pkgPath);
    if (!info.isFile() || info.size > 64 * 1024) return undefined;
    const parsed: unknown = JSON.parse(await readFile(pkgPath, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null) return undefined;
    const pkg = parsed as Record<string, unknown>;
    const parts: string[] = [];
    if (typeof pkg.name === 'string' && pkg.name) {
      const version = typeof pkg.version === 'string' && pkg.version ? `@${pkg.version}` : '';
      parts.push(`package: ${pkg.name}${version}`);
    }
    if (typeof pkg.description === 'string' && pkg.description.trim()) {
      parts.push(`description: ${pkg.description.trim().slice(0, 200)}`);
    }
    if (typeof pkg.scripts === 'object' && pkg.scripts !== null) {
      const scripts = Object.keys(pkg.scripts).slice(0, 10);
      if (scripts.length) parts.push(`scripts: ${scripts.join(', ')}`);
    }
    const deps = [
      ...(typeof pkg.dependencies === 'object' && pkg.dependencies !== null ? Object.keys(pkg.dependencies) : []),
      ...(typeof pkg.devDependencies === 'object' && pkg.devDependencies !== null ? Object.keys(pkg.devDependencies) : []),
    ].slice(0, 16);
    if (deps.length) parts.push(`deps: ${deps.join(', ')}`);
    return parts.length ? parts.join(' | ') : undefined;
  } catch {
    return undefined;
  }
}

/** Builds a lightweight, deterministic overview of the open workspace for new chats. */
export async function readWorkspaceOverview(path: string | null): Promise<ContextSource | undefined> {
  if (!path) return undefined;
  let resolved: string;
  try {
    resolved = await checkDirectory(path);
  } catch {
    return undefined;
  }

  const name = basename(resolved) || resolved;
  const sections: string[] = [`Project: ${name} (${resolved})`];

  try {
    const entries = await readdir(resolved, { withFileTypes: true });
    const visible = entries
      .filter((entry) => !(entry.isDirectory() && ignoredOverviewDirs.has(entry.name)))
      .sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name));
    const listed = visible.slice(0, 35).map((entry) => (entry.isDirectory() ? `${entry.name}/` : entry.name));
    if (visible.length > 35) listed.push(`(+${visible.length - 35} more)`);
    if (listed.length) sections.push(`Top-level entries: ${listed.join(', ')}`);
  } catch {
    // Directory listing failure should not block chat context.
  }

  const [pkgSummary, readmeHead, agentsHead] = await Promise.all([
    readPackageSummary(resolved),
    readHeadText(join(resolved, 'README.md'), 8192, 420),
    readHeadText(join(resolved, 'AGENTS.md'), 8192, 420),
  ]);

  if (pkgSummary) sections.push(pkgSummary);
  if (readmeHead) sections.push(`README.md excerpt:\n${readmeHead}`);
  if (agentsHead) sections.push(`AGENTS.md excerpt:\n${agentsHead}`);

  const text = sections.join('\n\n').slice(0, 2400);
  return { kind: 'memory', title: 'Workspace overview', text };
}
