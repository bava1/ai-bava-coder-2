import { ChatError } from '../../../shared/utils/errors.cjs';
import { normalizeAlias } from '../core/tool-registry.cjs';
import { developmentPlan, uvicornExample, type DevelopmentInput } from './development-command.cjs';
import { relativePath } from './command-runtime.cjs';
import { assertSafeShellCommand, buildPowerShellScript, shellQuote } from './shell-normalization.cjs';
import { workspaceText } from './workspace-tools.cjs';

const example = '{"command":"node","args":["--version"],"cwd":"."}';

export interface CommandResult {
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

export function commandHint(input: Record<string, unknown>): string {
  if (input.command === 'python' && Array.isArray(input.args) && input.args[0] === '-m' && input.args[1] === 'uvicorn') {
    return ' Example: ' + uvicornExample + '.';
  }
  return ' Example: ' + example + '.';
}

export function validateCommand(input: Record<string, unknown>): string | undefined {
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
  } catch (error) {
    return (error instanceof ChatError ? error.message : 'Use a Workspace-relative requirements path.') + fix;
  }
  return undefined;
}

export function normalizeCommandInput(args: Record<string, unknown>, changes: string[]): void {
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
}
