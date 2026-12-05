import { spawn } from 'node:child_process';
import { lstat, mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ChatError } from '../../../shared/utils/errors.cjs';
import { workspaceText } from '../execution/workspace-tools.cjs';
import type { NodeTestDiagnostic, TestRunResult } from '../../../shared/types/agent/index.cjs';

export type { NodeTestDiagnostic, TestRunResult };

export const nodeTestArgs = ['--test', '--test-concurrency=2'];
export const nodeTestCommand = 'node ' + nodeTestArgs.join(' ');
export const testTimeoutMs = 45_000;
export const outputMax = 32 * 1024;
export const testMaxProcesses = 64;
export const testMemoryMiB = 2048;
type Handle = number | bigint;

export interface WorkspaceProcess {
  executable: string;
  args: readonly string[];
  cwd: string;
  timeoutMs: number;
  node?: boolean;
  git?: boolean;
  development?: boolean;
  runtimeDirectory?: string;
  extraPath?: readonly string[];
}

function assertionValue(report: string, field: 'expected' | 'actual'): string | undefined {
  const match = new RegExp('^( +)' + field + ':[ \\t]*(.*)$', 'm').exec(report);
  if (!match) {
    const prefix = field === 'actual' ? '+ ' : '- ';
    return report.split('\n').map((line) => line.trim()).find((line) => line.startsWith(prefix) &&
      line !== '+ actual - expected')?.slice(prefix.length);
  }
  const value = [match[2] ?? ''];
  const indent = match[1]!.length;
  for (const line of report.slice(match.index + match[0].length + 1).split('\n')) {
    if (line.trim() && line.length - line.trimStart().length <= indent) break;
    value.push(line);
  }
  return value.join('\n').trim().replace(/,$/, '');
}

export function summarizeNodeTests(result: TestRunResult): NodeTestDiagnostic {
  const stdout = result.stdout.replaceAll('\r\n', '\n');
  const stderr = result.stderr.replaceAll('\r\n', '\n');
  const count = (label: string) => {
    const matches = [...stdout.matchAll(new RegExp('^(?:#|ℹ) ' + label + ' (\\d+)\\s*$', 'gm'))];
    return matches.length ? Number(matches.at(-1)![1]) : undefined;
  };
  const [total, passed, failed] = ['tests', 'pass', 'fail'].map(count);
  const status = result.status === 'passed' && total === 0 ? 'no tests found' : result.status;
  const failureReport = stdout.lastIndexOf('failing tests:');
  const tapFailure = /^not ok\b/m.exec(stdout)?.index ?? -1;
  const report = failureReport >= 0 ? stdout.slice(failureReport) : tapFailure >= 0 ? stdout.slice(tapFailure) : stdout;
  // The spec reporter repeats failed tests at the end. Keep assertion details
  // from the same test, even when the retained stdout contains several failures.
  const failure = failureReport >= 0 ? report.split(/\n(?=test at )/).slice(1)[0] ?? report :
    tapFailure >= 0 ? report.split(/\n(?=not ok\b)/)[0] ?? report : report;
  const errorLine = /\b(?:[A-Za-z]*Error(?: \[[A-Z0-9_]+\])?):\s*[^\n]+/.exec(failure)?.[0] ??
    /\b(?:[A-Za-z]*Error(?: \[[A-Z0-9_]+\])?):\s*[^\n]+/.exec(stderr)?.[0];
  const location = /(?:^test at |\(|^\s*at )((?:[A-Za-z]:)?[^\n():]+?\.[cm]?[jt]sx?:\d+(?::\d+)?)\)?/m
    .exec(failure + '\n' + stderr)?.[1];
  const excerpt = (text: string, bytes: number) => {
    const buffer = Buffer.from(text);
    const prefix = (limit: number) => buffer.subarray(0, limit).toString('utf8').replace(/\ufffd$/, '');
    const clipped = prefix(bytes);
    // The model receives JSON, where escapes can consume twice the raw bytes.
    return Buffer.byteLength(JSON.stringify(clipped)) > bytes + 2 ? prefix(Math.floor(bytes / 2)) : clipped;
  };
  const testName = /^✖ (.+?) \([\d.]+ms\)$/m.exec(failure)?.[1] ??
    /^not ok \d+ - ([^\n]+)/m.exec(failure)?.[1];
  const stack = (failure.match(/^\s*(?:at\s+[^\n]+|[^\s:][^\n]*?\((?:[A-Za-z]:)?[^\n():]+?\.[cm]?[jt]sx?:\d+:\d+\))/gm) ??
      stderr.match(/^\s*at [^\n]+/gm) ?? [])
    .slice(0, 4).map((line) => line.trim()).join('\n');
  const actual = status === 'failed' ? assertionValue(failure, 'actual') : undefined;
  const expected = status === 'failed' ? assertionValue(failure, 'expected') : undefined;
  return {
    command: nodeTestCommand, status, ...(total !== undefined && passed !== undefined && failed !== undefined ? { counts: { total, passed, failed } } : {}),
    ...(status === 'failed' && errorLine ? { error: errorLine.slice(0, 300) } : {}),
    ...(status === 'failed' && location ? { location: location.slice(-240) } : {}),
    ...(status === 'failed' && testName ? { testName: excerpt(testName, 180) } : {}),
    ...(status === 'failed' && stack ? { stack: excerpt(stack, 650) } : {}),
    ...(actual !== undefined ? { actual: excerpt(actual, 250) } : {}),
    ...(expected !== undefined ? { expected: excerpt(expected, 250) } : {}),
    stdout: excerpt(status === 'failed' ? report : stdout.slice(-1600), 1800),
    stderr: stderr.length > 500 ? excerpt(stderr, 250) + '\n[Excerpt]\n' + excerpt(stderr.slice(-250), 250) : excerpt(stderr, 750),
  };
}

// No project code runs in the bootstrap before the parent assigns the Windows Job.
const bootstrap = [
  "process.once('message', ({ executable, args, node }) => {",
  "  const env = { ...process.env };",
  "  if (!node) delete env.ELECTRON_RUN_AS_NODE;",
  "  try {",
  "    const child = require('node:child_process').spawn(executable, args, { env, stdio: 'inherit', shell: false, windowsHide: true });",
  "    child.once('spawn', () => process.send('started'));",
  "    child.once('error', () => process.send('start-error', () => process.exit(1)));",
  "    child.once('exit', (code) => { process.exitCode = code ?? 1; if (process.connected) process.disconnect(); });",
  "  } catch { process.send('start-error', () => process.exit(1)); }",
  "});",
].join('\n');

async function bindJobApi() {
  if (process.platform !== 'win32' || process.arch !== 'x64') throw new ChatError('The Workspace process runner requires Windows x64.');
  const { default: koffi } = await import('koffi');
  const system = join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
  const kernel = koffi.load(join(system, 'kernel32.dll'));
  const advapi = koffi.load(join(system, 'advapi32.dll'));
  return {
    create: kernel.func('uintptr_t __stdcall CreateJobObjectW(void *attributes, void *name)'),
    close: kernel.func('int __stdcall CloseHandle(uintptr_t handle)'),
    limits: kernel.func('int __stdcall SetInformationJobObject(uintptr_t job, int kind, void *info, uint32_t size)'),
    assign: kernel.func('int __stdcall AssignProcessToJobObject(uintptr_t job, uintptr_t process)'),
    process: kernel.func('uintptr_t __stdcall OpenProcess(uint32_t rights, int inherit, uint32_t pid)'),
    current: kernel.func('intptr_t __stdcall GetCurrentProcess()'),
    token: advapi.func('int __stdcall OpenProcessToken(intptr_t process, uint32_t rights, void *token)'),
    tokenInfo: advapi.func('int __stdcall GetTokenInformation(uintptr_t token, int kind, void *info, uint32_t size, void *returned)'),
    setErrorMode: kernel.func('uint32_t __stdcall SetErrorMode(uint32_t mode)'),
  };
}

const nativeCrashCodes: Record<number, string> = {
  0x80000003: 'STATUS_BREAKPOINT',
  0xC0000005: 'STATUS_ACCESS_VIOLATION',
  0xC00000FD: 'STATUS_STACK_OVERFLOW',
  0xC0000135: 'STATUS_DLL_NOT_FOUND',
  0xC0000142: 'STATUS_DLL_INIT_FAILED',
  0xC0000409: 'STATUS_STACK_BUFFER_OVERRUN',
  0xE0000008: 'CHROMIUM_OOM_FATAL',
};

function nativeCrashNote(exitCode: number | null): string | undefined {
  if (exitCode === null || exitCode === 0) return undefined;
  const code = exitCode >>> 0;
  const label = nativeCrashCodes[code];
  // Restrict heuristic range to Windows NTSTATUS/SEH crash codes and exclude negative libuv/POSIX errnos (0xF0000000+).
  if (!label && (code < 0x80000000 || code >= 0xF0000000 || code === 0xC000013A)) return undefined;
  const hex = '0x' + code.toString(16).toUpperCase().padStart(8, '0');
  const detail = label ? ` (${label})` : '';
  return `[Native crash: process exited with Windows exception ${hex}${detail}. Avoid blind retries; diagnose environment, directory access, or runtime state.]`;
}
let jobApi: ReturnType<typeof bindJobApi> | undefined;

function sanitize(buffer: Buffer): string {
  const unescaped = buffer.toString('utf8')
    // Remove terminal escape sequences and control characters before displaying the output.
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x08\x0b\x0c\x0e-\x1f]/g, '');
  try { return workspaceText(Buffer.from(unescaped)); }
  catch { return '[Output withheld because it may contain credentials.]'; }
}

export async function runNodeTests(cwd: string, temporary: string, signal: AbortSignal, timeoutMs = testTimeoutMs): Promise<TestRunResult> {
  return runWorkspaceProcess({ executable: process.execPath, args: nodeTestArgs, cwd, timeoutMs, node: true }, temporary, signal);
}

export async function runWorkspaceProcess(spec: WorkspaceProcess, temporary: string, signal: AbortSignal,
  onStarted?: (output: () => Pick<TestRunResult, 'stdout' | 'stderr' | 'truncated'>) => void): Promise<TestRunResult> {
  signal.throwIfAborted();
  const api = await (jobApi ??= bindJobApi());
  signal.throwIfAborted();
  const token = Buffer.alloc(8);
  if (!api.token(api.current(), 0x0008 /* TOKEN_QUERY */, token)) throw new ChatError('Could not verify the permission level for tests.');
  const tokenHandle = token.readBigUInt64LE();
  try {
    const elevation = Buffer.alloc(4);
    if (!api.tokenInfo(tokenHandle, 20 /* TokenElevation */, elevation, 4, Buffer.alloc(4)) || elevation.readUInt32LE() !== 0) {
      throw new ChatError('Workspace processes require a non-elevated Windows session.');
    }
  } finally { api.close(tokenHandle); }

  let job: Handle = api.create(null, null) as Handle;
  if (!job) throw new ChatError('Could not create the Windows Job for tests.');
  const disposeJob = (): void => {
    if (job) api.close(job);
    job = 0;
  };
  let scratch: string | undefined;
  let scratchIdentity: Awaited<ReturnType<typeof lstat>> | undefined;
  try {
    const limits = Buffer.alloc(144); // JOBOBJECT_EXTENDED_LIMIT_INFORMATION on Windows x64
    limits.writeUInt32LE(0x2000 | 0x0008 | 0x0200, 16); // kill on close, active process limit, aggregate memory limit
    limits.writeUInt32LE(testMaxProcesses, 40);
    limits.writeBigUInt64LE(BigInt(testMemoryMiB) * 1024n * 1024n, 120);
    if (!api.limits(job, 9, limits, limits.length)) throw new ChatError('Could not constrain the Windows Job.');

    await mkdir(temporary, { recursive: true });
    const profile = await realpath(temporary);
    scratch = await mkdtemp(join(profile, 'run-'));
    scratchIdentity = await lstat(scratch);
    signal.throwIfAborted();
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
    const gitEnvironment = spec.git ? { GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_ATTR_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_ALLOW_PROTOCOL: '', GIT_NO_LAZY_FETCH: '1' } : {};
    const developmentEnvironment = spec.development ? {
      ComSpec: join(systemRoot, 'System32', 'cmd.exe'),
      HOME: scratch, USERPROFILE: scratch, APPDATA: scratch, LOCALAPPDATA: scratch,
      npm_config_cache: join(profile, 'npm-cache'), npm_config_userconfig: join(scratch, 'npm-user-config'),
      npm_config_globalconfig: join(scratch, 'npm-global-config'),
      PIP_CONFIG_FILE: 'nul', PIP_NO_INPUT: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1',
      ...(process.env.LOCALAPPDATA && { PLAYWRIGHT_BROWSERS_PATH: join(process.env.LOCALAPPDATA, 'ms-playwright') }),
    } : {};
    const searchPath = [
      ...(spec.extraPath ?? []),
      ...(spec.runtimeDirectory ? [spec.runtimeDirectory] : spec.development ? [dirname(spec.executable)] : []),
      join(systemRoot, 'System32'),
      systemRoot,
      join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0'),
    ].filter((entry, index, list) => Boolean(entry) && list.indexOf(entry) === index);
    // Suppress Windows critical/GPF error dialogs for the spawned child tree without altering the host app permanently.
    const previousErrorMode = api.setErrorMode(0x8003 /* SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX */);
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(process.execPath, ['-e', bootstrap], {
        cwd: spec.cwd, windowsHide: true, shell: false, stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env: {
          SystemRoot: systemRoot, WINDIR: systemRoot,
          SystemDrive: process.env.SystemDrive ?? 'C:',
          ComSpec: join(systemRoot, 'System32', 'cmd.exe'),
          PATHEXT: process.env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC;.CPL',
          OS: process.env.OS ?? 'Windows_NT',
          PROCESSOR_ARCHITECTURE: process.env.PROCESSOR_ARCHITECTURE ?? 'AMD64',
          NUMBER_OF_PROCESSORS: process.env.NUMBER_OF_PROCESSORS ?? '4',
          ...(process.env.PSModulePath && { PSModulePath: process.env.PSModulePath }),
          Path: searchPath.join(';'),
          TEMP: scratch, TMP: scratch, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8',
          ELECTRON_RUN_AS_NODE: '1', ...gitEnvironment, ...developmentEnvironment,
        },
      });
    } finally {
      api.setErrorMode(previousErrorMode);
    }
    const stdout = { head: Buffer.alloc(0), tail: Buffer.alloc(0), seen: 0 };
    const stderr = { head: Buffer.alloc(0), tail: Buffer.alloc(0), seen: 0 };
    let truncated = false;
    let endReason: 'timeout' | 'cancelled' | undefined;
    let startError = false;
    const completion = new Promise<number | null>((resolve) => {
      child.once('error', () => { startError = true; disposeJob(); });
      child.once('exit', disposeJob);
      child.once('close', resolve);
    });
    child.on('message', (message) => {
      if (message === 'start-error') startError = true;
      if (message === 'started' && !endReason) onStarted?.(() => ({ stdout: output(stdout), stderr: output(stderr), truncated }));
    });
    function keep(chunk: Buffer, target: typeof stdout): void {
      const room = outputMax / 2 - target.head.length;
      if (room > 0) target.head = Buffer.concat([target.head, chunk.subarray(0, room)]);
      const rest = chunk.subarray(room);
      if (rest.length) target.tail = Buffer.concat([target.tail, rest.subarray(Math.max(0, rest.length - outputMax / 2))]).subarray(-outputMax / 2);
      target.seen += chunk.length;
      truncated ||= target.seen > outputMax;
    }
    const output = (target: typeof stdout) => sanitize(Buffer.concat([target.head,
      ...(target.seen > outputMax ? [Buffer.from('\n[Intermediate output omitted]\n')] : []), target.tail]));
    child.stdout?.on('data', (chunk: Buffer) => keep(chunk, stdout));
    child.stderr?.on('data', (chunk: Buffer) => keep(chunk, stderr));

    const failClosed = async (): Promise<never> => {
      child.kill();
      await completion;
      throw new ChatError('The Workspace process did not start because it could not be constrained.');
    };
    if (!child.pid) return await failClosed();
    const processHandle = api.process(0x0101 /* PROCESS_SET_QUOTA | PROCESS_TERMINATE */, 0, child.pid);
    if (!processHandle) return await failClosed();
    let assigned: boolean;
    try { assigned = Boolean(api.assign(job, processHandle)); }
    finally { api.close(processHandle); }
    if (!assigned) return await failClosed();

    const stop = (reason: 'timeout' | 'cancelled'): void => { endReason ??= reason; disposeJob(); };
    const onAbort = () => stop('cancelled');
    signal.addEventListener('abort', onAbort, { once: true });
    const timer = setTimeout(() => stop('timeout'), spec.timeoutMs);
    try {
      if (signal.aborted) onAbort();
      else child.send({ executable: spec.executable, args: spec.args, node: spec.node === true },
        (error) => { if (error && !endReason) { startError = true; disposeJob(); } });
      const exitCode = await completion;
      if (startError && !endReason) throw new ChatError('Could not start the approved Workspace command. Check that the executable is still available.');
      const crashNote = !endReason ? nativeCrashNote(exitCode) : undefined;
      const stderrText = output(stderr);
      return {
        status: endReason ?? (exitCode === 0 ? 'passed' : 'failed'), exitCode, truncated,
        stdout: output(stdout),
        stderr: crashNote ? (stderrText ? `${stderrText}\n${crashNote}` : crashNote) : stderrText,
      };
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    }
  } finally {
    disposeJob();
    if (scratch && scratchIdentity) {
      const current = await lstat(scratch).catch(() => undefined);
      if (current?.isDirectory() && !current.isSymbolicLink() && current.dev === scratchIdentity.dev &&
          current.ino === scratchIdentity.ino && await realpath(scratch).catch(() => undefined) === scratch) {
        await rm(scratch, { recursive: true, force: true, maxRetries: 2 }).catch(() => {});
      }
    }
  }
}
