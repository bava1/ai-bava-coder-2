import { ChatError } from '../../providers/contract/llm-provider.cjs';

export type DevelopmentInput = {
  command: string;
  args: string[];
  environment?: 'system' | 'venv';
  background?: boolean;
  port?: number;
  lifecycle?: boolean;
};

export type DevelopmentPlan = {
  args: string[];
  environment: 'system' | 'venv';
  kind: 'diagnostic' | 'dependencies' | 'project' | 'migration' | 'server';
  manifest?: boolean;
  scriptName?: string;
  requirements?: string;
  appDir?: string;
  createVenv?: boolean;
};

const namedDependency = /^(?:@[\w.-]+\/)?[A-Za-z0-9_][\w.-]*(?:\[[\w.,-]+\])?(?:(?:@|==|~=|>=|<=|!=)[\w.^~<>=*+-]+)?$/;
const scriptName = /^[A-Za-z0-9][A-Za-z0-9:._-]{0,79}$/;
const bad = (message: string): never => { throw new ChatError(message, 'invalid_arguments'); };
export const uvicornExample = '{"command":"python","args":["-m","uvicorn","package.main:app","--app-dir","src"],"environment":"venv","background":true,"port":8765}';

export function developmentPlan(input: DevelopmentInput): DevelopmentPlan | undefined {
  const { command, args, background, port, lifecycle } = input;
  const [first, second, third, ...rest] = args;
  if (port !== undefined && !background) bad('port is available only for a background server.');
  if (background && port === undefined) bad('Missing port. Set port to an available loopback port (1024–65535).');
  if (lifecycle && !(command === 'npm' && (first === 'install' || first === 'ci'))) bad('lifecycle applies only to npm install or ci.');
  if (command === 'npm') {
    if (first === '--version' && args.length === 1 && !background) return { args, environment: 'system', kind: 'diagnostic' };
    if ((first === 'ls' || first === 'list') && !background) {
      return { args, environment: 'system', kind: 'diagnostic', manifest: true };
    }
    if ((first === 'ci' || first === 'install') && !background) {
      if (args.some((item) => item === '-g' || item === '--global')) {
        bad('Global npm installs are unavailable. Install dependencies locally in the Workspace.');
      }
      return { args: [...args, lifecycle ? '--ignore-scripts=false' : '--ignore-scripts', '--no-audit', '--no-fund'],
        environment: 'system', kind: 'dependencies', manifest: true };
    }
    const npmScript = first === 'test' && args.length === 1 ? 'test' : first === 'run' && args.length >= 2 ? second : undefined;
    if (npmScript && scriptName.test(npmScript)) {
      const extraArgs = first === 'run' ? args.slice(2) : [];
      return { args: ['run', npmScript, ...extraArgs, ...(background && !extraArgs.includes('--port') ? ['--', '--host', '127.0.0.1', '--port', String(port), '--strictPort'] : [])],
        environment: 'system', kind: background ? 'server' : 'project', manifest: true, scriptName: npmScript };
    }
    return { args, environment: 'system', kind: background ? 'server' : 'project' };
  }
  if (command !== 'python' || first !== '-m') {
    const kind = background ? 'server' : args.length === 1 && first === '--version' ? 'diagnostic' : 'project';
    const environment = input.environment ?? (command === 'python' && first !== '--version' ? 'venv' : 'system');
    return { args, environment, kind };
  }
  const environment = input.environment ?? (second === 'venv' ? 'system' : 'venv');
  if (second === 'venv' && !background) {
    return { args, environment: 'system', kind: 'dependencies', createVenv: true };
  }
  if (second === 'pip' && !background) {
    const base = ['-m', 'pip', '--isolated', '--disable-pip-version-check'];
    const safeRest = rest.filter((arg): arg is string => typeof arg === 'string');
    if ((third === '--version' || third === 'list' || third === 'show') && !rest.length) {
      return { args: third ? [...base, third] : base, environment, kind: 'diagnostic' };
    }
    if (third === 'show') return { args: [...base, third, ...safeRest], environment, kind: 'diagnostic' };
    return { args: third ? [...base, third, ...safeRest] : base, environment, kind: 'dependencies' };
  }
  if (second === 'pytest' && !background) {
    return { args, environment, kind: 'project' };
  }
  if (second === 'uvicorn') {
    if (!background) bad('Uvicorn requires background: true and a port so the server does not block.');
    let appDir: string | undefined;
    let hasHost = false;
    let hasPort = false;
    for (let i = 0; i < rest.length; i++) {
      const arg = rest[i]!;
      if (arg === '--app-dir' && rest[i + 1]) appDir = rest[i + 1];
      if (arg === '--host') {
        hasHost = true;
        if (rest[i + 1] === '0.0.0.0') bad('Uvicorn host must be 127.0.0.1.');
      }
      if (arg === '--port') {
        hasPort = true;
        if (rest[i + 1] !== String(port)) bad('Uvicorn --port must match the tool port.');
      }
    }
    const finalArgs = [...args];
    if (!hasHost) finalArgs.push('--host', '127.0.0.1');
    if (!hasPort) finalArgs.push('--port', String(port));
    return { args: finalArgs, environment, kind: 'server', appDir };
  }
  if (second === 'alembic' && !background) {
    return { args, environment, kind: third === 'upgrade' || third === 'revision' || third === 'downgrade' ? 'migration' : 'project' };
  }
  return { args, environment, kind: background ? 'server' : 'project' };
}
