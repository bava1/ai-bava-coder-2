import { createHash } from 'node:crypto';
import { lstat, readdir, realpath } from 'node:fs/promises';
import { win32 as path } from 'node:path';
import { ChatError } from '../../../shared/utils/errors.cjs';
import { workspaceParts } from '../security/workspace-security.cjs';

export const programs = ['node', 'system_node', 'npm', 'python', 'git', 'powershell', 'cmd', 'shell'] as const;
export type Program = typeof programs[number];

export const gitArgs: Record<string, string[]> = {
  status: ['status', '--short', '--branch', '--ignore-submodules=all'],
  diff: ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=all', '--'],
  log: ['log', '-n', '20', '--format=%h %s', '--no-show-signature', '--no-notes', '--'],
  'branch --list': ['branch', '--list', '--no-color'],
};

const blockedConfig = 'Git requires a standard local repository without external helpers, config includes or redirected metadata.';
const passiveConfig = {
  core: ['repositoryformatversion', 'filemode', 'bare', 'logallrefupdates', 'symlinks', 'ignorecase', 'autocrlf'],
  user: ['name', 'email'],
  remote: ['url', 'fetch', 'pushurl'],
  branch: ['remote', 'merge'],
} as const;

export function validateGitConfig(bytes: Buffer): void {
  let config: string;
  try { config = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { throw new ChatError(blockedConfig); }
  let section: keyof typeof passiveConfig | undefined;
  for (const line of config.split(/\r?\n/)) {
    const text = line.trim();
    if (text.endsWith('\\')) throw new ChatError(blockedConfig);
    if (!text || /^[#;]/.test(text)) continue;
    const header = /^\[([a-z]+)(?: "([a-z0-9._/@-]+)")?\]$/i.exec(text);
    if (header) {
      const name = header[1]!.toLowerCase();
      if (!Object.hasOwn(passiveConfig, name) ||
          Boolean(header[2]) !== (name === 'remote' || name === 'branch')) throw new ChatError(blockedConfig);
      section = name as keyof typeof passiveConfig;
      continue;
    }
    // Accept simple config assignments and reject includes, continuations and helpers.
    const entry = /^([a-z]+)\s*=\s*([^"\\\x00-\x1f]*)$/i.exec(text);
    const key = entry?.[1]?.toLowerCase() ?? '';
    if (!section || !entry || !(passiveConfig[section] as readonly string[]).includes(key)) throw new ChatError(blockedConfig);
    if (section === 'core') {
      const allowed = key === 'repositoryformatversion' ? ['0'] : key === 'bare' ? ['false'] :
        key === 'autocrlf' ? ['true', 'false', 'input'] : ['true', 'false'];
      if (!allowed.includes(entry[2]!.trim().toLowerCase())) throw new ChatError(blockedConfig);
    }
  }
}

export function fingerprint(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isInside(workspace: string, candidate: string): boolean {
  const relative = path.relative(workspace.toLowerCase(), candidate.toLowerCase());
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..\\');
}

export async function fileIdentity(filename: string, installed = false): Promise<string> {
  const stat = await lstat(filename, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || (!installed && stat.nlink !== 1n)) {
    throw new ChatError('The approved executable or script is no longer a regular file.');
  }
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(':');
}

export async function directoryIdentity(directory: string): Promise<string> {
  const stat = await lstat(directory, { bigint: true });
  return [stat.dev, stat.ino].join(':');
}

export async function installedExecutable(program: Program, workspace: string, home?: string): Promise<{ file: string; identity: string }> {
  // Resolve only the bundled runtime and recognized installation locations.
  const programFiles = process.env.ProgramW6432 ?? process.env.ProgramFiles;
  const local = process.env.LOCALAPPDATA;
  const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
  const candidates: string[] = [];
  if (program === 'powershell' || program === 'shell') {
    candidates.push(path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'));
  }
  if (program === 'cmd') {
    candidates.push(path.join(systemRoot, 'System32', 'cmd.exe'));
  }
  if (program === 'node') candidates.push(process.execPath);
  if ((program === 'system_node' || program === 'npm') && programFiles) candidates.push(path.join(programFiles, 'nodejs', 'node.exe'));
  if (program === 'git' && programFiles) candidates.push(path.join(programFiles, 'Git', 'cmd', 'git.exe'));
  if (program === 'python') {
    for (const [folder, names] of [
      [programFiles, /^Python3\d+$/i],
      [local && path.join(local, 'Programs', 'Python'), /^Python3\d+$/i],
      [local && path.join(local, 'Python'), /^pythoncore-3\.\d+-64$/i],
    ] as const) {
      if (!folder || !/^[a-z]:\\/i.test(folder)) continue;
      const entries = await readdir(folder).catch(() => []);
      entries.sort((a, b) => b.localeCompare(a, 'en', { numeric: true }));
      for (const entry of entries) if (names.test(entry)) candidates.push(path.join(folder, entry, 'python.exe'));
    }
  }
  for (const candidate of candidates) {
    if (!/^[a-z]:\\/i.test(candidate)) continue;
    if (home && path.dirname(candidate).toLowerCase() !== path.normalize(home).toLowerCase()) continue;
    try {
      const file = await realpath(candidate);
      if (path.normalize(candidate).toLowerCase() !== file.toLowerCase() || isInside(workspace, file)) continue;
      return { file, identity: await fileIdentity(file, true) };
    } catch { /* Try the next recognized installation location. */ }
  }
  throw new ChatError('No trusted ' + program + ' executable was found. Workspace copies and PATH shims are not accepted.', 'executable_unavailable');
}

export async function verifiedProjectPython(workspace: string, _file: string, config: Buffer): Promise<string> {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(config);
  const home = [...text.matchAll(/^home\s*=[ \t]*(.+)\r?$/gmi)];
  const systemSite = [...text.matchAll(/^include-system-site-packages[ \t]*=[ \t]*(.+)\r?$/gmi)];
  if (home.length !== 1 || systemSite.length !== 1) {
    throw new ChatError('The project .venv must use a supported Python installation and contain a valid pyvenv.cfg.');
  }
  const homeDir = home[0]![1]!.trim();
  const base = await installedExecutable('python', workspace, homeDir).catch(() => ({ file: path.join(homeDir, 'python.exe') }));
  return path.dirname(base.file);
}

export function relativePath(value: string): string {
  return workspaceParts(value.replace(/^\.[\\/]/, '')).join('/') || '.';
}

export async function collectExtraPath(workingAbs: string, workspace: string): Promise<string[]> {
  const extraPath: string[] = [];
  for (const candidateDir of [
    path.join(workingAbs, '.venv', 'Scripts'),
    path.join(workspace, '.venv', 'Scripts'),
  ]) {
    const st = await lstat(candidateDir).catch(() => undefined);
    if (st?.isDirectory() && !st.isSymbolicLink() && !extraPath.includes(candidateDir)) extraPath.push(candidateDir);
  }
  for (const prog of ['python', 'git', 'system_node'] as const) {
    const found = await installedExecutable(prog, workspace).catch(() => undefined);
    if (found) {
      const dir = path.dirname(found.file);
      if (!extraPath.includes(dir)) extraPath.push(dir);
      if (prog === 'python') {
        const scriptsDir = path.join(dir, 'Scripts');
        const scriptsStat = await lstat(scriptsDir).catch(() => undefined);
        if (scriptsStat?.isDirectory() && !scriptsStat.isSymbolicLink() && !extraPath.includes(scriptsDir)) {
          extraPath.push(scriptsDir);
        }
      }
    }
  }
  return extraPath;
}
