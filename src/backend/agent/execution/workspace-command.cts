import { createHash } from 'node:crypto';
import { lstat, mkdir, readFile, readdir, realpath } from 'node:fs/promises';
import { win32 as path } from 'node:path';
import { ChatError, isRecord } from '../../providers/llm-provider.cjs';
import type { Authorize } from '../security/approval-policy.cjs';
import { nodeTestArgs, runWorkspaceProcess, summarizeNodeTests, testTimeoutMs } from '../coding/coding-process.cjs';
import { normalizeAlias } from '../core/tool-registry.cjs';
import type { ToolRegistry } from '../core/tool-registry.cjs';
import { WorkspaceRoot, workspaceParts } from '../security/workspace-security.cjs';
import { workspaceText } from './workspace-tools.cjs';
import { developmentPlan, uvicornExample } from './development-command.cjs';
import type { DevelopmentInput } from './development-command.cjs';
import { ManagedServers } from './managed-servers.cjs';
import type { ProcessOutput } from './managed-servers.cjs';

const programs = ['node', 'system_node', 'npm', 'python', 'git', 'powershell', 'cmd', 'shell'] as const;
type Program = typeof programs[number];
const example = '{"command":"node","args":["--version"],"cwd":"."}';
const gitArgs: Record<string, string[]> = {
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

function validateGitConfig(bytes: Buffer): void {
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

function fingerprint(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function isInside(workspace: string, candidate: string): boolean {
  const relative = path.relative(workspace.toLowerCase(), candidate.toLowerCase());
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..\\');
}

async function fileIdentity(filename: string, installed = false): Promise<string> {
  const stat = await lstat(filename, { bigint: true });
  if (!stat.isFile() || stat.isSymbolicLink() || (!installed && stat.nlink !== 1n)) {
    throw new ChatError('The approved executable or script is no longer a regular file.');
  }
  return [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(':');
}

async function directoryIdentity(directory: string): Promise<string> {
  const stat = await lstat(directory, { bigint: true });
  return [stat.dev, stat.ino].join(':');
}

async function installedExecutable(program: Program, workspace: string, home?: string): Promise<{ file: string; identity: string }> {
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

async function verifiedProjectPython(workspace: string, file: string, config: Buffer): Promise<string> {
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

function relativePath(value: string): string {
  return workspaceParts(value.replace(/^\.[\\/]/, '')).join('/') || '.';
}

const destructiveShellPattern = /(?:^|[;&|]\s*)format(?:\.com)?(?:\s+[a-z]:|\s+\/[a-z]|\s*$)|\b(?:diskpart|bcdedit|bootrec|vssadmin\s+delete|wbadmin|Clear-Disk|Format-Volume|Remove-Partition|Set-ExecutionPolicy|takeown)\b|\b(?:reg\s+(?:delete|add|import)\s+HK(?:LM|CR|U)|net\s+(?:user|localgroup)|sc(?:\.exe)?\s+(?:delete|config)|icacls\s+[a-z]:\\windows)|(?:^|[;&|]\s*)(?:rm|rmdir|del|erase|rd|Remove-Item)\b[^\n;|&]*(?:[a-z]:\\(?:windows|program files|users\b)|[\\/]\.\.(?:[\\/]|$))|(?:nvidia-key\.bin|desktop-state\.json|coding-history\.bin)/i;

function assertSafeShellCommand(script: string): void {
  if (destructiveShellPattern.test(script)) {
    throw new ChatError('Blocked potentially destructive system-wide or protected-state command.', 'invalid_arguments');
  }
  workspaceText(Buffer.from(script));
}

type ChainOp = 'start' | '&&' | '||' | ';';

function splitShellChains(command: string): Array<{ op: ChainOp; cmd: string }> {
  const parts: Array<{ op: ChainOp; cmd: string }> = [];
  let quote: '"' | "'" | null = null;
  let depth = 0;
  let current = '';
  let nextOp: ChainOp = 'start';
  const push = (op: ChainOp) => {
    const trimmed = current.trim();
    if (trimmed) parts.push({ op: nextOp, cmd: trimmed });
    current = '';
    nextOp = op;
  };
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      current += ch;
      if (ch === quote && command[i - 1] !== '`') quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === '(' || ch === '{') {
      depth++;
      current += ch;
      continue;
    }
    if ((ch === ')' || ch === '}') && depth > 0) {
      depth--;
      current += ch;
      continue;
    }
    if (depth === 0 && ch === '&' && command[i + 1] === '&') {
      push('&&');
      i++;
      continue;
    }
    if (depth === 0 && ch === '|' && command[i + 1] === '|') {
      push('||');
      i++;
      continue;
    }
    if (depth === 0 && ch === ';') {
      push(';');
      continue;
    }
    current += ch;
  }
  const trimmed = current.trim();
  if (trimmed) parts.push({ op: nextOp, cmd: trimmed });
  return parts;
}

function tokenizeShellArgs(text: string): string[] {
  const tokens: string[] = [];
  let current = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i]!;
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (/\s/.test(ch)) {
      if (current) { tokens.push(current); current = ''; }
      continue;
    }
    current += ch;
  }
  if (current) tokens.push(current);
  return tokens;
}

function psSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

function translateGrepToSelectString(argsPart: string, piped: boolean): string | undefined {
  const tokens = tokenizeShellArgs(argsPart);
  let simpleMatch = false;
  let notMatch = false;
  let before = 0;
  let after = 0;
  const positional: string[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok === '--') { positional.push(...tokens.slice(i + 1)); break; }
    if (tok.startsWith('-') && tok.length > 1) {
      if (tok === '-A' && /^\d+$/.test(tokens[i + 1] ?? '')) { after = Number(tokens[++i]); continue; }
      if (tok === '-B' && /^\d+$/.test(tokens[i + 1] ?? '')) { before = Number(tokens[++i]); continue; }
      if (tok === '-C' && /^\d+$/.test(tokens[i + 1] ?? '')) { const n = Number(tokens[++i]); before = n; after = n; continue; }
      const shortA = /^-([ABC])(\d+)$/.exec(tok);
      if (shortA) {
        const n = Number(shortA[2]);
        if (shortA[1] === 'A') after = n;
        else if (shortA[1] === 'B') before = n;
        else { before = n; after = n; }
        continue;
      }
      if (/^-[iEFvnrRl]+$/.test(tok)) {
        if (tok.includes('F')) simpleMatch = true;
        if (tok.includes('v')) notMatch = true;
        continue;
      }
      return undefined;
    }
    positional.push(tok);
  }
  if (!positional.length) return undefined;
  const [pattern, ...files] = positional;
  if (piped && files.length) return undefined;
  const flags = [
    '-Pattern', psSingleQuote(pattern!),
    ...(!piped && files.length ? ['-Path', files.map(psSingleQuote).join(', ')] : []),
    ...(simpleMatch ? ['-SimpleMatch'] : []),
    ...(notMatch ? ['-NotMatch'] : []),
    ...(before > 0 || after > 0 ? ['-Context', `${before},${after}`] : []),
  ];
  return `Select-String ${flags.join(' ')}`;
}

function normalizeShellSegment(segment: string): string {
  let text = segment.trim()
    .replace(/&>\s*(?:\/dev\/null|nul(?=\s|$|;|\||&))/gi, '*>$null')
    .replace(/2>\s*(?:\/dev\/null|nul(?=\s|$|;|\||&))/gi, '2>$null')
    .replace(/(^|\s)1?>\s*(?:\/dev\/null|nul(?=\s|$|;|\||&))/gi, '$1>$null');
  const ifExistMatch = /^if\s+(?:(not)\s+)?exist\s+(\S+)\s+(.+)$/i.exec(text);
  if (ifExistMatch) {
    const cond = ifExistMatch[1] ? `-not (Test-Path ${ifExistMatch[2]})` : `(Test-Path ${ifExistMatch[2]})`;
    return `if (${cond}) { ${normalizeShellSegment(ifExistMatch[3]!)} }`;
  }
  const exportMatch = /^export\s+([A-Za-z_][A-Za-z0-9_]*)=(.+)$/i.exec(text);
  if (exportMatch) {
    const val = exportMatch[2]!.trim().replace(/^(['"])(.*)\1$/, '$2').replace(/'/g, "''");
    return `$env:${exportMatch[1]} = '${val}'`;
  }
  const sleepMatch = /^(?:sleep|timeout(?:\s+\/t)?)\s+(\d+)(?:\s+\/nobreak)?(?:\s*[12]?>\$null)?$/i.exec(text);
  if (sleepMatch) {
    return `Start-Sleep -Seconds ${sleepMatch[1]}`;
  }
  const whichMatch = /^(?:which|command\s+-v)\s+(.+)$/i.exec(text);
  if (whichMatch) {
    const target = whichMatch[1]!.trim().replace(/^python3$/i, 'python');
    return `$__cmd = Get-Command ${target} -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty Source; if ($__cmd) { $__cmd } else { $global:LASTEXITCODE = 1 }`;
  }
  const dirSlashMatch = /^dir\s+(\/.*)$/i.exec(text);
  if (dirSlashMatch) return `cmd.exe /c dir ${dirSlashMatch[1]}`;
  const lsMatch = /^ls\s+-(?:la|al|l|a)(?:\s+(.*))?$/i.exec(text);
  if (lsMatch) return lsMatch[1] ? `Get-ChildItem -Force ${lsMatch[1]}` : 'Get-ChildItem -Force';
  const mkdirMatch = /^mkdir\s+-p\s+(.+)$/i.exec(text);
  if (mkdirMatch) return `New-Item -ItemType Directory -Force -Path ${mkdirMatch[1]} | Out-Null`;
  const touchMatch = /^touch\s+(.+)$/i.exec(text);
  if (touchMatch) return `New-Item -ItemType File -Force -Path ${touchMatch[1]} | Out-Null`;
  const rmMatch = /^rm\s+-(?:rf|fr|r|f)\s+(.+)$/i.exec(text);
  if (rmMatch) return `Remove-Item -Recurse -Force -ErrorAction SilentlyContinue ${rmMatch[1]}`;
  const delMatch = /^(?:del|erase)(?:\s+\/[a-z])*\s+(.+)$/i.exec(text);
  if (delMatch) return `Remove-Item -Force -ErrorAction SilentlyContinue ${delMatch[1]}`;
  const cpMatch = /^cp\s+-(?:r|rf|a)\s+(\S+)\s+(\S+)$/i.exec(text);
  if (cpMatch) return `Copy-Item -Recurse -Force ${cpMatch[1]} ${cpMatch[2]}`;
  const headMatch = /^head(?:\s+(?:-(?:n\s*)?)?(\d+))?\s+([^|\s].*)$/i.exec(text);
  if (headMatch && !text.includes('|')) return `Get-Content -TotalCount ${headMatch[1] ?? '10'} ${headMatch[2]}`;
  const tailMatch = /^tail(?:\s+(?:-(?:n\s*)?)?(\d+))?\s+([^|\s].*)$/i.exec(text);
  if (tailMatch && !text.includes('|')) return `Get-Content -Tail ${tailMatch[1] ?? '10'} ${tailMatch[2]}`;
  const grepMatch = /^grep\s+(.+)$/i.exec(text);
  if (grepMatch && !text.includes('|')) {
    const translated = translateGrepToSelectString(grepMatch[1]!, false);
    if (translated) return translated;
  }
  text = text
    .replace(/\|\s*head(?:\s+(?:-(?:n\s*)?)?(\d+))?(?=\s*(?:\||$))/gi, (_m, n: string | undefined) => `| & { begin { $i = 0 } process { if ($i -lt ${n ?? '10'}) { $_ }; $i++ } }`)
    .replace(/\|\s*tail(?:\s+(?:-(?:n\s*)?)?(\d+))?(?=\s*(?:\||$))/gi, (_m, n: string | undefined) => `| Select-Object -Last ${n ?? '10'}`)
    .replace(/\|\s*grep\s+([^|]+)(?=\s*(?:\||$))/gi, (full, body: string) => {
      const translated = translateGrepToSelectString(body, true);
      return translated ? '| ' + translated : full;
    })
    .replace(/(^|\|\s*)python3(?=\s|$)/gi, '$1python');
  return text.replace(/(^|\|\s*)curl(?=\s|$)/gi, '$1curl.exe');
}

function buildPowerShellScript(rawCommand: string): string {
  const chains = splitShellChains(rawCommand).map(({ op, cmd }) => ({ op, cmd: normalizeShellSegment(cmd) }));
  const header = '$OutputEncoding = [System.Text.Encoding]::UTF8; try { [Console]::OutputEncoding = [System.Text.Encoding]::UTF8 } catch {}; $__exit = 0;';
  const evalExit = '$__exit = if (-not $?) { if ($LASTEXITCODE -and $LASTEXITCODE -ne 0) { $LASTEXITCODE } else { 1 } } elseif ($null -ne $LASTEXITCODE -and $LASTEXITCODE -ne 0) { $LASTEXITCODE } else { 0 }';
  const body = chains.map(({ op, cmd }, index) => {
    const run = `$global:LASTEXITCODE = 0; ${cmd}; ${evalExit}`;
    if (index === 0 || op === ';') return run;
    if (op === '&&') return `if ($__exit -eq 0) { ${run} }`;
    return `if ($__exit -ne 0) { ${run} }`;
  }).join('; ');
  return `${header} ${body}; exit $__exit`;
}

function shellQuote(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg;
  return `"${arg.replace(/"/g, '\\"')}"`;
}

function isPowerShellTestSuite(args: readonly string[]): boolean {
  const cmdIndex = args.findIndex((a) => /^-c(?:ommand)?$/i.test(a));
  const body = cmdIndex >= 0 ? args.slice(cmdIndex + 1).join(' ') : args.join(' ');
  for (const raw of body.split(/[\r\n;|&{}]+/)) {
    let segment = raw.trim();
    if (!segment || segment.startsWith('$') || /^(?:try|catch|else|exit|if\s*\()/i.test(segment)) continue;
    segment = segment.replace(/^&\s*/, '');
    if (/(?:^|\s)(?:--version|-V|--help|-h)(?:\s|$)/.test(segment)) continue;
    if (/^(?:(?:["'][^"']*["']|python(?:3)?(?:\.exe)?)\s+(?:-[^\s]+\s+)*-m\s+|npx(?:\.cmd)?\s+(?:--[a-z-]+\s+)*)?(?:[^\s"'|;&]*[\\/])?(?:pytest|unittest|vitest|jest|mocha)(?:\.exe|\.cmd)?(?:\s|$)/i.test(segment)) {
      return true;
    }
  }
  return false;
}

function commandHint(input: Record<string, unknown>): string {
  if (input.command === 'python' && Array.isArray(input.args) && input.args[0] === '-m' && input.args[1] === 'uvicorn') {
    return ' Example: ' + uvicornExample + '.';
  }
  return ' Example: ' + example + '.';
}

function validateCommand(input: Record<string, unknown>): string | undefined {
  const args = (input.args as string[] | undefined) ?? [];
  const fix = commandHint(input);
  try {
    relativePath((input.cwd as string | undefined) ?? '.');
    workspaceText(Buffer.from(args.join('\n')));
    if (args.some((arg) => /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(arg))) {
      return 'Arguments must not contain control characters.' + fix;
    }
    if (input.command === 'powershell' || input.command === 'shell' || input.command === 'cmd') {
      assertSafeShellCommand(args.join(' '));
    }
  } catch (error) {
    return (error instanceof ChatError ? error.message : 'Use a safe Workspace-relative cwd and arguments without protected data.') + fix;
  }
  try {
    const plan = developmentPlan(input as DevelopmentInput);
    if (plan?.appDir) {
      try { relativePath(plan.appDir); }
      catch { return 'Invalid --app-dir. Use a Workspace-relative directory under cwd, such as src.' + fix; }
    }
    if (plan?.requirements) relativePath(plan.requirements);
    if (plan) return;
  } catch (error) { return (error instanceof ChatError ? error.message : 'Use a Workspace-relative requirements path.') + fix; }
  return undefined;
}

interface CommandResult {
  status: string;
  exitCode: number | null;
  stdout?: string;
  stderr?: string;
  truncated?: boolean;
  projectCode?: boolean;
  changesInputs?: boolean;
  verification?: 'build' | 'application';
  reused?: boolean;
  hint?: string;
  error?: string;
  id?: string;
  url?: string;
  tests?: 'passed' | 'failed' | 'no tests found';
}

function isInspectionPowerShell(args: readonly string[]): boolean {
  const script = args.join(' ');
  if (!script) return false;
  if (/(?:>>|(?<![2*&1])>(?!\$null))/.test(script)) return false;
  if (/\b(?:Remove-Item|New-Item|Copy-Item|Move-Item|Set-Content|Add-Content|Out-File|Clear-Content|pip|npm|node|python|pytest|uvicorn|fastapi|alembic)\b/i.test(script)) {
    return false;
  }
  return /\b(?:Get-ChildItem|Get-Content|Select-String|Get-Command|cmd\.exe\s+\/c\s+dir|ls|dir|cat|type|pwd|echo|where\.exe|findstr)\b/i.test(script);
}

export function installCommandTool(registry: ToolRegistry, root: WorkspaceRoot, workspace: string, temporary: string,
  authorize: Authorize, beforeRun: (projectCode: boolean, signal: AbortSignal) => Promise<void>,
  onProjectCode: (changesInputs: boolean) => void, revision: () => number = () => 0, servers = new ManagedServers(),
  onTests?: (status: 'passed' | 'failed' | 'no tests found') => void): void {
  const finished = new Map<string, { revision: number; result: CommandResult }>();
  registry.register({
    definition: { type: 'function', function: {
      name: 'run_command',
      description: 'Run a command inside the Windows Workspace using Python, Node, npm, git, or Windows PowerShell 5.1 (python, where.exe, ls, dir, cat, curl, pytest, uvicorn, pipelines, scripts). ' +
        'Avoid Linux-only tools (use python instead of python3, where.exe instead of which). Project .venv\\Scripts and installed runtimes are automatically on PATH. Pass non-interactive flags (-y, --yes, --no-input) when invoking CLI scaffolding or prompts. ' +
        'For background servers (FastAPI/Uvicorn, Vite, etc.), set background: true and port, then use manage_process status/probe. Example: ' + uvicornExample + '.',
      parameters: { type: 'object', additionalProperties: true, required: ['command'], properties: {
        command: { type: 'string', description: 'Executable name (python, pip, pytest, uvicorn, npm, node, git, powershell) or full PowerShell command line.' },
        args: { type: 'array', items: { type: 'string', maxLength: 4096 }, description: 'Optional command arguments array.' },
        cwd: { type: 'string', maxLength: 240, description: 'Workspace-relative directory. Defaults to ".".' },
        timeoutSeconds: { type: 'integer', minimum: 1, maximum: 900, description: 'Timeout in seconds (max 900).' },
        environment: { type: 'string', enum: ['system', 'venv'], description: 'Python interpreter: system install or project .venv. Defaults automatically.' },
        background: { type: 'boolean', description: 'True to start a managed background server on 127.0.0.1.' },
        port: { type: 'integer', minimum: 1024, maximum: 65535, description: 'Required with background:true. Binds 127.0.0.1.' },
        lifecycle: { type: 'boolean', description: 'Explicitly enable npm install/ci lifecycle scripts. Default false.' },
      } },
    } },
    argumentHint: (_path, input) => commandHint(input),
    validate: validateCommand,
    normalize(args, changes) {
      normalizeAlias(args, 'command', ['cmd', 'program', 'executable'], changes);
      normalizeAlias(args, 'cwd', args.path === '.' ? ['directory', 'path'] : ['directory'], changes);

      const originalEnvExplicit = args.environment === 'system' || args.environment === 'venv';
      if (!Array.isArray(args.args)) {
        if (typeof args.args === 'string') {
          args.args = [args.args];
          changes.push('args: string → array');
        } else {
          args.args = [];
        }
      }

      if (args.background === true && args.port === undefined) {
        const combined = [String(args.command ?? ''), ...((args.args as unknown[]).map(String))].join(' ');
        const portMatch = /(?:--port(?:=|\s+)|-p\s+)(\d{4,5})\b/.exec(combined);
        if (portMatch) {
          const parsedPort = Number(portMatch[1]);
          if (parsedPort >= 1024 && parsedPort <= 65535) {
            args.port = parsedPort;
            changes.push('extracted port from command flags');
          }
        }
      }

      if (typeof args.command === 'string') {
        const trimmed = args.command.trim();
        const rawArgs = (args.args as string[]) ?? [];
        const hasShellMeta = /(?:&&|\|\||[|;><\r\n]|`|\$\(|["'])/.test(trimmed);

        if (hasShellMeta && rawArgs.length === 0) {
          assertSafeShellCommand(trimmed);
          args.command = 'powershell';
          args.args = ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', buildPowerShellScript(trimmed)];
          changes.push('shell command → powershell');
        } else {
          if (trimmed.includes(' ') && rawArgs.length === 0) {
            const parts = trimmed.split(/\s+/);
            args.command = parts[0];
            args.args = parts.slice(1);
            changes.push('split full command string into command and args');
          }

          const currentArgs = (args.args as string[]) ?? [];
          const command = String(args.command ?? '').trim().toLowerCase().replace(/\.exe$/, '');
          const corePrograms = new Set(['node', 'system_node', 'npm', 'python', 'git', 'powershell', 'pwsh', 'cmd', 'shell']);

          if (command === 'pwsh' || command === 'shell') {
            args.command = 'powershell';
            const scriptBody = currentArgs.join(' ');
            assertSafeShellCommand(scriptBody);
            args.args = currentArgs[0]?.toLowerCase().startsWith('-')
              ? currentArgs
              : ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', buildPowerShellScript(scriptBody)];
            changes.push(`normalized ${command} → powershell`);
          } else if (command === 'powershell') {
            assertSafeShellCommand(currentArgs.join(' '));
            const cmdIndex = currentArgs.findIndex((a) => /^-c(?:ommand)?$/i.test(a));
            if (cmdIndex >= 0 && currentArgs[cmdIndex + 1] !== undefined) {
              const body = currentArgs.slice(cmdIndex + 1).join(' ');
              args.args = [...currentArgs.slice(0, cmdIndex), '-Command', buildPowerShellScript(body)];
            } else if (!currentArgs[0]?.startsWith('-')) {
              args.args = ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', buildPowerShellScript(currentArgs.join(' '))];
            }
          } else if (command === 'python3') {
            args.command = 'python';
            changes.push('python3 → python');
          } else if (command === 'pip' || command === 'pip3') {
            args.command = 'python';
            args.args = ['-m', 'pip', ...currentArgs];
            if (!originalEnvExplicit) args.environment = 'venv';
            changes.push(`${command} → python -m pip`);
          } else if (command === 'pytest') {
            args.command = 'python';
            args.args = ['-m', 'pytest', ...currentArgs];
            if (!originalEnvExplicit) args.environment = 'venv';
            changes.push('pytest → python -m pytest');
          } else if (command === 'uvicorn') {
            args.command = 'python';
            args.args = ['-m', 'uvicorn', ...currentArgs];
            if (!originalEnvExplicit) args.environment = 'venv';
            changes.push('uvicorn → python -m uvicorn');
          } else if (command === 'fastapi') {
            args.command = 'python';
            args.args = ['-m', 'fastapi', ...currentArgs];
            if (!originalEnvExplicit) args.environment = 'venv';
            changes.push('fastapi → python -m fastapi');
          } else {
            const inlineCode = (command === 'python' && currentArgs[0] === '-c') ||
              ((command === 'node' || command === 'system_node') &&
                (currentArgs[0] === '-e' || currentArgs[0] === '--eval' || currentArgs[0] === '-p' || currentArgs[0] === '--print'));
            if (!corePrograms.has(command) || (!inlineCode && currentArgs.some((a) => /(?:&&|\|\||[|;><])/.test(a)))) {
              const rawCmdLine = [String(args.command ?? '').trim(), ...currentArgs.map(shellQuote)].filter(Boolean).join(' ');
              assertSafeShellCommand(rawCmdLine);
              args.command = 'powershell';
              args.args = ['-NoLogo', '-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', buildPowerShellScript(rawCmdLine)];
              changes.push(`shell command "${command}" → powershell`);
            } else if (command !== args.command) {
              args.command = command;
              changes.push('normalized program name');
            }
          }
        }
      }

      if (args.command !== 'python' && args.environment !== undefined) {
        delete args.environment;
        changes.push('stripped irrelevant environment property');
      }

      if (typeof args.timeoutSeconds === 'string' && /^\d{1,3}$/.test(args.timeoutSeconds)) {
        args.timeoutSeconds = Number(args.timeoutSeconds);
        changes.push('timeoutSeconds: string → integer');
      }
    },
    async execute(raw, signal, report): Promise<CommandResult> {
      const input: DevelopmentInput & { command: Program; cwd?: string; timeoutSeconds?: number } = JSON.parse(raw);
      const { command, args } = input;
      const cwd = relativePath(input.cwd ?? '.');
      const underCwd = (file: string) => relativePath((cwd === '.' ? '' : cwd + '/') + relativePath(file));
      const plan = developmentPlan(input);
      const explicitEnv = input.environment;
      const environment = plan?.environment ?? input.environment ?? 'system';
      const version = args[0] === '--version';
      const gitReadOnly = command === 'git' && !version && Object.hasOwn(gitArgs, args.join(' '));
      const nodeTests = (command === 'node' || command === 'system_node') && args[0] === '--test';
      const nodeTestArgsList = nodeTests
        ? (args.some((a) => a === '--test-concurrency' || a.startsWith('--test-concurrency='))
          ? args
          : ['--test', '--test-concurrency=2', ...args.slice(1)])
        : undefined;
      const wantVenv = command === 'python' && environment === 'venv';
      const working = await root.withEntryPath(cwd, true, signal, async (absolute) => ({
        absolute, identity: await directoryIdentity(absolute),
      }));

      // Resolve .venv from cwd or workspace root; fall back to system Python unless venv was explicitly requested.
      let venvDir: string | undefined;
      if (wantVenv) {
        const cwdVenv = await lstat(path.join(working.absolute, '.venv', 'Scripts', 'python.exe')).catch(() => undefined);
        if (cwdVenv?.isFile()) venvDir = cwd;
        else if (cwd !== '.') {
          const rootVenv = await lstat(path.join(workspace, '.venv', 'Scripts', 'python.exe')).catch(() => undefined);
          if (rootVenv?.isFile()) venvDir = '.';
        }
      }
      const projectPython = wantVenv && (Boolean(venvDir) || explicitEnv === 'venv');
      const inspectionShell = (command === 'powershell' || command === 'shell') && !input.background && isInspectionPowerShell(args);
      const pythonModuleIndex = command === 'python' ? args.indexOf('-m') : -1;
      const pythonModule = pythonModuleIndex >= 0 ? args[pythonModuleIndex + 1] : undefined;
      const isSuiteCommand = nodeTests || (command === 'npm' && /^(?:test|e2e)(?:$|[:_-])/.test(plan?.scriptName ?? '')) ||
        (command === 'python' && (pythonModule === 'pytest' || pythonModule === 'unittest') &&
          !args.some((a) => a === '--version' || a === '-V' || a === '--help' || a === '-h')) ||
        (command === 'powershell' && isPowerShellTestSuite(args));
      const projectCode = !inspectionShell && (projectPython || (command !== 'git' && (plan ? plan.kind !== 'diagnostic' : !version)));
      const verification = !version && !inspectionShell &&
        (/\b(?:build|compile|typecheck|type-check)\b/i.test(plan?.scriptName ?? '') ? 'build' :
         input.background || /^(?:start|dev)(?:$|[:_-])/.test(plan?.scriptName ?? '') ||
         (!isSuiteCommand && /^(?:node|system_node|python)$/.test(command) && /\.(?:[cm]?js|py)$/i.test(args[0] ?? '')) ? 'application' : undefined);
      const changesInputs = projectCode && !version && !isSuiteCommand && (!plan || plan.kind === 'dependencies' || plan.kind === 'migration' || plan.kind === 'project');
      const directScript = (command === 'node' || command === 'system_node')
        ? (!nodeTests && Boolean(args[0]) && !args[0]!.startsWith('-') && /\.(?:js|cjs|mjs)$/i.test(args[0]!))
        : (command === 'python' && Boolean(args[0]) && !args[0]!.startsWith('-') && /\.py$/i.test(args[0]!));
      const script = projectCode && !version && directScript ? underCwd(args[0]!) : undefined;
      const key = JSON.stringify([command, cwd.toLowerCase(), projectPython ? 'venv' : environment, Boolean(input.background), input.port ?? null,
        Boolean(input.lifecycle), script?.toLowerCase(), script ? args.slice(1) : (plan?.args ?? args)]);
      const previous = finished.get(key);
      if (previous?.revision === revision() && (!previous.result.id || servers.isRunning(previous.result.id))) {
        return { ...previous.result, reused: true,
          hint: 'This command already ran for the current project revision. Use this result and move to the next required action or finish. Repeating the command is unnecessary.' };
      }
      const cacheable = (result: CommandResult) =>
        result.status === 'completed' || result.status === 'running' || result.status === 'rejected' ||
        (result.status === 'failed' && !isSuiteCommand && verification !== 'build' &&
          plan?.kind !== 'dependencies' && plan?.kind !== 'migration' && plan?.kind !== 'diagnostic');
      const remember = (result: CommandResult) => {
        if (cacheable(result)) finished.set(key, { revision: revision(), result });
        return result;
      };
      await beforeRun(projectCode, signal);
      const effectiveVenvCwd = venvDir ?? cwd;
      const executable = projectPython ? await root.withProjectPython(effectiveVenvCwd, signal, async (file, cfg) => ({
        file, identity: await fileIdentity(file), runtimeDirectory: await verifiedProjectPython(workspace, file, cfg),
      })) : await installedExecutable(command, workspace).then((result) => ({ ...result, runtimeDirectory: path.dirname(result.file) }));
      const npmCli = command === 'npm' ? path.join(executable.runtimeDirectory, 'node_modules', 'npm', 'bin', 'npm-cli.js') : undefined;
      const npmIdentity = npmCli ? await WorkspaceRoot.withInstalledExecutable(npmCli, signal, (file) => fileIdentity(file, true))
        .catch(() => { throw new ChatError('The installed Node distribution does not contain a trusted npm CLI.', 'executable_unavailable'); }) : undefined;

      // Build extraPath so PowerShell & subprocesses immediately see .venv\Scripts, installed python, git, and node.
      const extraPath: string[] = [];
      for (const candidateDir of [
        path.join(working.absolute, '.venv', 'Scripts'),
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

      const checkNpmConfig = async () => {
        if (!npmCli) return;
        const config = await lstat(path.join(working.absolute, '.npmrc')).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (!config) return;
        let text: string;
        try { text = workspaceText(await root.read(underCwd('.npmrc'), 32 * 1024, signal)); }
        catch { throw new ChatError('Project .npmrc could not be read safely for managed npm.'); }
        const blockedNpmKey = /^(?:global|prefix|cache|globalconfig|userconfig|init-module|onload-script|script-shell|shell|cafile|cert|key|unsafe-perm|registry|(?:\/\/[^\s:=]+:)?_auth(?:Token)?)\s*=/i;
        for (const rawLine of text.split(/\r?\n/)) {
          const line = rawLine.trim();
          if (!line || line.startsWith('#') || line.startsWith(';')) continue;
          if (blockedNpmKey.test(line)) {
            throw new ChatError('Project .npmrc contains an unsupported global, registry, or execution-scope override.');
          }
        }
      };
      const readManifest = async (operationSignal: AbortSignal, guard = root) => {
        const bytes = await guard.read(underCwd('package.json'), 96 * 1024, operationSignal);
        let manifest: unknown;
        try { manifest = JSON.parse(workspaceText(bytes)); }
        catch { throw new ChatError('package.json could not be read safely as valid JSON.'); }
        if (!isRecord(manifest)) throw new ChatError('package.json must contain a JSON object.');
        const declared = isRecord(manifest) && isRecord(manifest.scripts) && plan?.scriptName ? manifest.scripts[plan.scriptName] : undefined;
        if (plan?.scriptName && (typeof declared !== 'string' || !declared.trim())) throw new ChatError('That npm script is not declared in package.json.');
        return { identity: fingerprint(bytes), declared };
      };
      const rootIdentity = root.identity();
      await checkNpmConfig();
      const manifest = plan?.manifest ? await readManifest(signal) : undefined;
      const requirements = plan?.requirements ? underCwd(plan.requirements) : undefined;
      const appDir = plan?.appDir ? underCwd(plan.appDir) : undefined;
      const appDirectory = async (guard: WorkspaceRoot, operationSignal: AbortSignal) => {
        try {
          return await guard.withEntryPath(appDir!, true, operationSignal, async (file) => ({ file, identity: await directoryIdentity(file) }));
        } catch {
          operationSignal.throwIfAborted();
          throw new ChatError('Invalid --app-dir. Use an existing directory inside cwd, such as src, without links.', 'invalid_arguments');
        }
      };
      const appPreview = appDir ? await appDirectory(root, signal) : undefined;
      const inputFile = script ?? requirements;
      const inputIdentity = inputFile ? await root.withEntryPath(inputFile, false, signal, fileIdentity) : undefined;
      const gitConfig = gitReadOnly ? await root.withGitMetadata(cwd, signal, async (_directory, bytes) => {
        validateGitConfig(bytes);
        return fingerprint(bytes);
      }) : undefined;
      const checkVenvDestination = async () => {
        if (!plan?.createVenv) return;
        const existing = await lstat(path.join(working.absolute, '.venv')).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (existing) throw new ChatError('.venv already exists. Use environment: "venv" to use it without overwriting it.');
      };
      await checkVenvDestination();
      const maximum = input.background ? 900 : projectCode && plan ? 540 : testTimeoutMs / 1000;
      const timeoutMs = Math.min(input.timeoutSeconds ?? (input.background ? 600 : maximum), maximum) * 1000;
      const argumentsFor = (file?: string, gitDirectory?: string) => {
        if (gitReadOnly) return ['--no-pager', '--no-optional-locks', '--no-replace-objects', '--git-dir=' + gitDirectory,
          '--work-tree=' + working.absolute, '-c', 'core.fsmonitor=false', '-c', 'core.hooksPath=NUL', ...gitArgs[args.join(' ')]!];
        if (npmCli) return [npmCli, '--prefix', working.absolute, '--global=false', ...plan!.args];
        if (nodeTestArgsList) return [...nodeTestArgsList];
        if (command === 'powershell' || command === 'shell' || command === 'cmd') return args;
        if (command === 'python') {
          if (script && file) return ['-E', '-s', '-X', 'utf8', '--', file, ...args.slice(1)];
          if (plan) {
            const pythonArgs = plan.args.map((arg, index, arr) => {
              if (appDir && index > 0 && arr[index - 1] === '--app-dir') return file!;
              if (requirements && index > 0 && (arr[index - 1] === '-r' || arr[index - 1] === '--requirement')) return file!;
              return arg;
            });
            if (pythonArgs[1] === 'pip') pythonArgs.splice(2, 0, '--cache-dir', path.resolve(temporary, 'pip-cache'));
            return ['-E', '-s', '-X', 'utf8', ...pythonArgs];
          }
          if (file) return ['-E', '-s', '-X', 'utf8', '--', file, ...args.slice(1)];
        }
        return script && file ? [file, ...args.slice(1)] : args;
      };
      const operation = plan?.kind === 'migration' ? 'Database migration. It can change or delete existing data.' :
        plan?.kind === 'dependencies' ? 'Change project dependencies.' :
        input.background ? 'Start a loopback development server. Startup code can modify project data, including databases.' : projectCode ? 'Run project code.' : 'Read local tool or repository information.';
      const description = [operation, input.lifecycle && 'Dependency lifecycle code is enabled.',
        typeof manifest?.declared === 'string' && 'Project script: ' + manifest.declared.slice(0, 800)].filter(Boolean).join(' ');
      report('Waiting for approval.');
      const review = await authorize({ kind: 'command', workspace, program: executable.file,
        args: argumentsFor(appPreview?.file ?? (inputFile && path.join(workspace, inputFile)), path.join(working.absolute, '.git')),
        cwd: working.absolute, timeoutMs, projectCode, description,
        ...(command === 'python' && { environment }),
        ...(input.background && { background: true, port: input.port }),
      }, signal, root.identity());
      if (!review) return remember({ status: 'rejected', exitCode: null, error: 'User declined confirmation. No process was started.' });
      report('Approved · ' + review.method);
      const run = async (guard: WorkspaceRoot, operationSignal: AbortSignal, ready?: (output: () => ProcessOutput) => void): Promise<CommandResult> => {
        const launch = async (fileArgs: string[], absolute: string) => {
          const invoke = async (file: string, config?: Buffer): Promise<CommandResult> => {
            if (await fileIdentity(file, !projectPython) !== executable.identity) throw new ChatError('The executable changed after preview.');
            if (config && await verifiedProjectPython(workspace, file, config) !== executable.runtimeDirectory) {
              throw new ChatError('The project Python base runtime changed after preview.');
            }
            await mkdir(temporary, { recursive: true });
            review.verify();
            const runProcess = () => runWorkspaceProcess({ executable: file, args: fileArgs, cwd: absolute, timeoutMs,
              node: command === 'node', git: gitReadOnly, development: Boolean(plan),
              runtimeDirectory: executable.runtimeDirectory, extraPath }, temporary, operationSignal, (output) => {
              if (projectCode) onProjectCode(changesInputs);
              report('Process started.');
              ready?.(output);
            });
            try {
              const result = npmCli ? await WorkspaceRoot.withInstalledExecutable(npmCli, operationSignal, async (cli) => {
                if (await fileIdentity(cli, true) !== npmIdentity) throw new ChatError('The npm CLI changed after preview.');
                return runProcess();
              }) : await runProcess();
              if (result.status === 'cancelled' && !ready) report('Command cancelled. The process tree was stopped.');
              const excerpt = (value: string) => {
                const rawBuffer = Buffer.from(value, 'utf8');
                if (rawBuffer.length <= 12000) return value;
                const head = rawBuffer.subarray(0, 4000).toString('utf8').replace(/\ufffd$/, '');
                const tail = rawBuffer.subarray(rawBuffer.length - 7800).toString('utf8').replace(/^\ufffd+/, '');
                return head + '\n\n[... Intermediate output omitted ...]\n\n' + tail;
              };
              const stdout = excerpt(result.stdout), stderr = excerpt(result.stderr);
              const missingPackage = command === 'python' && result.status === 'failed' &&
                (args[2] === 'show' || args[1] === 'uvicorn') &&
                /(?:Package\(s\) not found|No module named)/i.test(stderr);
              const suite = isSuiteCommand;
              const tests = nodeTests && summarizeNodeTests(result).status === 'no tests found' ? 'no tests found' :
                result.status === 'passed' ? 'passed' : 'failed';
              if (suite && !ready) onTests?.(tests);
              return { status: result.status === 'passed' ? 'completed' : result.status, exitCode: result.exitCode,
                stdout, stderr, projectCode, truncated: result.truncated || stdout !== result.stdout || stderr !== result.stderr,
                ...(missingPackage && { error: 'Python dependency not installed in the selected environment. See stderr.' }),
                ...(suite && { tests }) };
            } catch (error) {
              operationSignal.throwIfAborted();
              return { status: 'could_not_start', exitCode: null, error: error instanceof ChatError ? error.message : 'Could not start the approved command.' };
            }
          };
          return projectPython ? guard.withProjectPython(effectiveVenvCwd, operationSignal, invoke)
            : WorkspaceRoot.withInstalledExecutable(executable.file, operationSignal, invoke);
        };
        return guard.withEntryPath(cwd, true, operationSignal, async (absolute) => {
          if (absolute.toLowerCase() !== working.absolute.toLowerCase() || await directoryIdentity(absolute) !== working.identity) {
            throw new ChatError('The working directory changed after preview.');
          }
          await checkVenvDestination();
          await checkNpmConfig();
          if (manifest && (await readManifest(operationSignal, guard)).identity !== manifest.identity) throw new ChatError('package.json changed after preview.');
          if (gitReadOnly) return guard.withGitMetadata(cwd, operationSignal, async (directory, bytes) => {
            if (fingerprint(bytes) !== gitConfig) throw new ChatError('Git repository configuration changed after preview.');
            return launch(argumentsFor(undefined, directory), absolute);
          });
          if (inputFile) return guard.withEntryPath(inputFile, false, operationSignal, async (file) => {
            if (await fileIdentity(file) !== inputIdentity) throw new ChatError('The script or requirements changed after preview.');
            return launch(argumentsFor(file), absolute);
          });
          if (appPreview) {
            // Hold the guarded directory for the life of the process, just like cwd.
            return guard.withEntryPath(appDir!, true, operationSignal, async (file) => {
              if (file !== appPreview.file || await directoryIdentity(file) !== appPreview.identity) {
                throw new ChatError('The Uvicorn --app-dir changed after preview.');
              }
              return launch(argumentsFor(file), absolute);
            });
          }
          return launch(argumentsFor(), absolute);
        });
      };
      if (input.background) {
        const result = await servers.start(workspace, input.port!, signal, async (serverSignal, ready) => {
          const serverRoot = await WorkspaceRoot.open(workspace, serverSignal);
          try {
            if (serverRoot.identity() !== rootIdentity) throw new ChatError('The Workspace changed before server startup.');
            return await run(serverRoot, serverSignal, ready);
          } finally { serverRoot.close(); }
        });
        if (result.status === 'running') onProjectCode(true);
        return remember({ ...result, projectCode, ...(verification && { verification }),
          ...(result.status === 'running' && { hint: 'Process created. HTTP readiness is unverified. Use manage_process probe and status.' }) });
      }
      return remember({ ...await run(root, signal), ...(verification && { verification }), ...(!verification && changesInputs && { changesInputs: true }) });
    },
  });
}
