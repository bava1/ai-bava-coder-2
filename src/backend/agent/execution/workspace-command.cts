import { lstat, mkdir } from 'node:fs/promises';
import { win32 as path } from 'node:path';
import { ChatError, isRecord } from '../../../shared/utils/errors.cjs';
import type { Authorize } from '../../../shared/types/approval.cjs';
import { nodeTestArgs, runWorkspaceProcess, summarizeNodeTests, testTimeoutMs } from '../coding/coding-process.cjs';
import type { ToolRegistry } from '../core/tool-registry.cjs';
import { WorkspaceRoot } from '../security/workspace-security.cjs';
import { workspaceText } from './workspace-tools.cjs';
import { developmentPlan, uvicornExample, type DevelopmentInput } from './development-command.cjs';
import { ManagedServers, type ProcessOutput } from './managed-servers.cjs';
import {
  collectExtraPath,
  directoryIdentity,
  fileIdentity,
  fingerprint,
  gitArgs,
  installedExecutable,
  relativePath,
  validateGitConfig,
  verifiedProjectPython,
  type Program,
} from './command-runtime.cjs';
import { isInspectionPowerShell, isPowerShellTestSuite } from './shell-normalization.cjs';
import { commandHint, normalizeCommandInput, validateCommand, type CommandResult } from './command-validation.cjs';

function excerptOutput(value: string): string {
  const rawBuffer = Buffer.from(value, 'utf8');
  if (rawBuffer.length <= 12000) return value;
  const head = rawBuffer.subarray(0, 4000).toString('utf8').replace(/\ufffd$/, '');
  const tail = rawBuffer.subarray(rawBuffer.length - 7800).toString('utf8').replace(/^\ufffd+/, '');
  return head + '\n\n[... Intermediate output omitted ...]\n\n' + tail;
}

export function installCommandTool(
  registry: ToolRegistry,
  root: WorkspaceRoot,
  workspace: string,
  temporary: string,
  authorize: Authorize,
  beforeRun: (projectCode: boolean, signal: AbortSignal) => Promise<void>,
  onProjectCode: (changesInputs: boolean) => void,
  revision: () => number = () => 0,
  servers = new ManagedServers(),
  onTests?: (status: 'passed' | 'failed' | 'no tests found') => void,
): void {
  const finished = new Map<string, { revision: number; result: CommandResult }>();
  registry.register({
    definition: {
      type: 'function',
      function: {
        name: 'run_command',
        description:
          'Run a command inside the Windows Workspace using Python, Node, npm, git, or Windows PowerShell 5.1 (python, where.exe, ls, dir, cat, curl, pytest, uvicorn, pipelines, scripts). ' +
          'Avoid Linux-only tools (use python instead of python3, where.exe instead of which). Project .venv\\Scripts and installed runtimes are automatically on PATH. Pass non-interactive flags (-y, --yes, --no-input) when invoking CLI scaffolding or prompts. ' +
          'For background servers (FastAPI/Uvicorn, Vite, etc.), set background: true and port, then use manage_process status/probe. Example: ' + uvicornExample + '.',
        parameters: {
          type: 'object',
          additionalProperties: true,
          required: ['command'],
          properties: {
            command: { type: 'string', description: 'Executable name (python, pip, pytest, uvicorn, npm, node, git, powershell) or full PowerShell command line.' },
            args: { type: 'array', items: { type: 'string', maxLength: 4096 }, description: 'Optional command arguments array.' },
            cwd: { type: 'string', maxLength: 240, description: 'Workspace-relative directory. Defaults to ".".' },
            timeoutSeconds: { type: 'integer', minimum: 1, maximum: 900, description: 'Timeout in seconds (max 900).' },
            environment: { type: 'string', enum: ['system', 'venv'], description: 'Python interpreter: system install or project .venv. Defaults automatically.' },
            background: { type: 'boolean', description: 'True to start a managed background server on 127.0.0.1.' },
            port: { type: 'integer', minimum: 1024, maximum: 65535, description: 'Required with background:true. Binds 127.0.0.1.' },
            lifecycle: { type: 'boolean', description: 'Explicitly enable npm install/ci lifecycle scripts. Default false.' },
          },
        },
      },
    },
    argumentHint: (_path, input) => commandHint(input),
    validate: validateCommand,
    normalize: normalizeCommandInput,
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
        absolute,
        identity: await directoryIdentity(absolute),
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
      const isVerificationScript = /\b(?:build|compile|typecheck|type-check|check|lint)\b/i.test(plan?.scriptName ?? '');
      const verification = !version && !inspectionShell &&
        (isVerificationScript ? 'build' :
         input.background || /^(?:start|dev)(?:$|[:_-])/.test(plan?.scriptName ?? '') ||
         (!isSuiteCommand && /^(?:node|system_node|python)$/.test(command) && /\.(?:[cm]?js|py)$/i.test(args[0] ?? '')) ? 'application' : undefined);
      const changesInputs = projectCode && !version && !isSuiteCommand && verification !== 'build' &&
        (!plan || plan.kind === 'dependencies' || plan.kind === 'migration' || plan.kind === 'project');
      const directScript = (command === 'node' || command === 'system_node')
        ? (!nodeTests && Boolean(args[0]) && !args[0]!.startsWith('-') && /\.(?:js|cjs|mjs)$/i.test(args[0]!))
        : (command === 'python' && Boolean(args[0]) && !args[0]!.startsWith('-') && /\.py$/i.test(args[0]!));
      const script = projectCode && !version && directScript ? underCwd(args[0]!) : undefined;
      const key = JSON.stringify([command, cwd.toLowerCase(), projectPython ? 'venv' : environment, Boolean(input.background), input.port ?? null,
        Boolean(input.lifecycle), script?.toLowerCase(), script ? args.slice(1) : (plan?.args ?? args)]);
      const previous = finished.get(key);
      if (previous?.revision === revision() && (!previous.result.id || servers.isRunning(previous.result.id))) {
        return {
          ...previous.result,
          reused: true,
          hint: 'This command already ran for the current project revision. Use this result and move to the next required action or finish. Repeating the command is unnecessary.',
        };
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
      const extraPath = await collectExtraPath(working.absolute, workspace);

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
        input.background ? 'Start a loopback development server. Startup code can modify project data, including databases.' :
        projectCode ? 'Run project code.' : 'Read local tool or repository information.';
      const description = [operation, input.lifecycle && 'Dependency lifecycle code is enabled.',
        typeof manifest?.declared === 'string' && 'Project script: ' + manifest.declared.slice(0, 800)].filter(Boolean).join(' ');
      report('Waiting for approval.');
      const review = await authorize({
        kind: 'command', workspace, program: executable.file,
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
            const runProcess = () => runWorkspaceProcess({
              executable: file, args: fileArgs, cwd: absolute, timeoutMs,
              node: command === 'node', git: gitReadOnly, development: Boolean(plan),
              runtimeDirectory: executable.runtimeDirectory, extraPath,
            }, temporary, operationSignal, (output) => {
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
              const stdout = excerptOutput(result.stdout);
              const stderr = excerptOutput(result.stderr);
              const missingPackage = command === 'python' && result.status === 'failed' &&
                (args[2] === 'show' || args[1] === 'uvicorn') &&
                /(?:Package\(s\) not found|No module named)/i.test(stderr);
              const tests = nodeTests && summarizeNodeTests(result).status === 'no tests found' ? 'no tests found' :
                result.status === 'passed' ? 'passed' : 'failed';
              if (isSuiteCommand && !ready) onTests?.(tests);
              return {
                status: result.status === 'passed' ? 'completed' : result.status,
                exitCode: result.exitCode,
                stdout,
                stderr,
                projectCode,
                truncated: result.truncated || stdout !== result.stdout || stderr !== result.stderr,
                ...(missingPackage && { error: 'Python dependency not installed in the selected environment. See stderr.' }),
                ...(isSuiteCommand && { tests }),
              };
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
        return remember({
          ...result,
          projectCode,
          ...(verification && { verification }),
          ...(result.status === 'running' && { hint: 'Process created. HTTP readiness is unverified. Use manage_process probe and status.' }),
        });
      }
      return remember({ ...await run(root, signal), ...(verification && { verification }), ...(!verification && changesInputs && { changesInputs: true }) });
    },
  });
}
