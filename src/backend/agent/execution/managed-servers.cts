import { randomUUID } from 'node:crypto';
import { createServer } from 'node:net';
import { setTimeout as delay } from 'node:timers/promises';
import { ChatError } from '../../providers/contract/llm-provider.cjs';
import type { TestRunResult } from '../coding/coding-process.cjs';
import type { ToolRegistry } from '../core/tool-registry.cjs';

export type ProcessOutput = Pick<TestRunResult, 'stdout' | 'stderr' | 'truncated'>;
type Server = {
  id: string;
  workspace: string;
  port: number;
  controller: AbortController;
  done?: Promise<void>;
  output?: () => ProcessOutput;
  result?: { status: string; exitCode: number | null; error?: string } & Partial<ProcessOutput>;
};

export async function requireFreePort(port: number, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const socket = createServer();
  await new Promise<void>((resolve, reject) => {
    socket.once('error', () => reject(new ChatError('The requested loopback port is unavailable. Choose a different port.')));
    socket.listen({ host: '127.0.0.1', port, exclusive: true }, () => socket.close((error) => error ? reject(error) : resolve()));
  });
  signal.throwIfAborted();
}

export class ManagedServers {
  private readonly entries = new Map<string, Server>();

  constructor(private readonly publish: (running: boolean) => void = () => {}) {}

  hasRunning(): boolean {
    return [...this.entries.values()].some((entry) => Boolean(entry.output && !entry.result));
  }

  isRunning(id: string): boolean {
    const entry = this.entries.get(id);
    return Boolean(entry && !entry.result);
  }

  private view(entry: Server) {
    const output = entry.result ?? entry.output?.();
    return { id: entry.id, url: 'http://127.0.0.1:' + entry.port,
      status: entry.result?.status ?? (entry.output ? 'running' : 'starting'),
      exitCode: entry.result?.exitCode ?? null,
      error: entry.result?.error,
      stdout: output?.stdout?.slice(-1200), stderr: output?.stderr?.slice(-1000),
      truncated: Boolean(output?.truncated || (output?.stdout?.length ?? 0) > 1200 || (output?.stderr?.length ?? 0) > 1000) };
  }

  async start(workspace: string, port: number, signal: AbortSignal,
    launch: (signal: AbortSignal, started: (output: () => ProcessOutput) => void) => Promise<Server['result']>): Promise<ReturnType<ManagedServers['view']>> {
    signal.throwIfAborted();
    for (const [id, entry] of this.entries) if (entry.result && this.entries.size >= 12) this.entries.delete(id);
    const active = [...this.entries.values()].filter((entry) => !entry.result);
    if (active.length >= 2) throw new ChatError('At most two development servers may run. Stop a tracked server first.');
    if (active.some((entry) => entry.port === port)) throw new ChatError('A tracked server already uses this port.');
    const entry: Server = { id: randomUUID(), workspace, port, controller: new AbortController() };
    this.entries.set(entry.id, entry);
    const abort = () => entry.controller.abort(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
    let ready!: () => void;
    const started = new Promise<void>((resolve) => { ready = resolve; });
    entry.done = (async () => {
      try {
        await requireFreePort(port, entry.controller.signal);
        entry.result = await launch(entry.controller.signal, (output) => {
          entry.output = output;
          this.publish(this.hasRunning());
          signal.removeEventListener('abort', abort);
          ready();
        }) ?? { status: 'could_not_start', exitCode: null };
      } catch (error) {
        entry.result = { status: entry.controller.signal.aborted ? 'cancelled' : 'could_not_start', exitCode: null,
          error: error instanceof ChatError ? error.message : 'Could not start the tracked server.' };
      } finally {
        entry.output = undefined;
        this.publish(this.hasRunning());
        signal.removeEventListener('abort', abort);
        ready();
      }
    })();
    await started;
    // Allow immediate startup/import failures (e.g. missing module or syntax error) to surface before reporting 'running'.
    if (!entry.result) {
      let grace: ReturnType<typeof setTimeout> | undefined;
      let onAbort: (() => void) | undefined;
      await Promise.race([
        entry.done,
        new Promise<void>((resolve) => {
          grace = setTimeout(resolve, 450);
          grace.unref();
          onAbort = () => resolve();
          signal.addEventListener('abort', onAbort, { once: true });
        }),
      ]).finally(() => {
        if (grace) clearTimeout(grace);
        if (onAbort) signal.removeEventListener('abort', onAbort);
      });
      signal.throwIfAborted();
    }
    return this.view(entry);
  }

  async stop(workspace?: string): Promise<void> {
    const active = [...this.entries.values()].filter((entry) => !entry.result && (!workspace || entry.workspace === workspace));
    for (const entry of active) entry.controller.abort();
    await Promise.all(active.map((entry) => entry.done));
  }

  install(registry: ToolRegistry, workspace: string, onChanged?: () => void): void {
    registry.register({
      definition: { type: 'function', function: { name: 'manage_process',
        description: 'Manage servers started by run_command background:true in this Workspace. list shows IDs. status returns process state, stdout and stderr. ' +
          'probe GETs an approved loopback path and returns HTTP status and readiness. stop terminates the tracked process tree. Use the returned server ID.',
        parameters: { type: 'object', required: ['action'], additionalProperties: false, properties: {
          action: { type: 'string', enum: ['list', 'status', 'stop', 'probe'] },
          id: { type: 'string', maxLength: 36 },
          path: { type: 'string', maxLength: 160, description: 'For probe only. Example: /openapi.json' },
        } },
      } },
      validate(args) {
        if (args.action === 'list') return args.id === undefined && args.path === undefined ? undefined : 'List takes only action.';
        if (typeof args.id !== 'string' || !/^[a-f0-9-]{36}$/i.test(args.id)) return 'Use an id returned by list or run_command.';
        if (args.action !== 'probe' && args.path !== undefined) return 'path is available only for probe.';
        if (typeof args.path === 'string' && !/^\/(?!\/)[A-Za-z0-9/_.~%?&=+-]*$/.test(args.path)) return 'Use an absolute HTTP path without an origin.';
      },
      execute: async (raw, signal) => {
        const request = JSON.parse(raw);
        if (request.action === 'list') {
          return { processes: [...this.entries.values()].filter((entry) => entry.workspace === workspace).slice(-6)
            .map((entry) => ({ id: entry.id, url: 'http://127.0.0.1:' + entry.port, status: this.view(entry).status })) };
        }
        const entry = this.entries.get(request.id);
        if (!entry || entry.workspace !== workspace) throw new ChatError('No tracked server with that id belongs to this Workspace.');
        if (request.action === 'stop') {
          entry.controller.abort();
          await entry.done;
          onChanged?.();
        }
        if (request.action !== 'probe') return this.view(entry);
        if (entry.result || !entry.output) return { reachable: false, process: this.view(entry) };
        const url = 'http://127.0.0.1:' + entry.port + (request.path ?? '/');
        const deadline = Date.now() + 1400;
        while (!entry.result && entry.output) {
          try {
            const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.any([signal, AbortSignal.timeout(2500)]) });
            await response.body?.cancel().catch(() => {});
            return { id: entry.id, status: this.view(entry).status, reachable: true, ready: response.ok, statusCode: response.status, url };
          } catch {
            signal.throwIfAborted();
            if (entry.result || !entry.output || Date.now() >= deadline) break;
            await delay(200, undefined, { signal });
          }
        }
        return { reachable: false, process: this.view(entry) };
      },
    });
  }
}
