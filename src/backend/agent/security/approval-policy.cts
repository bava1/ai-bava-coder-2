import { ChatError, isRecord } from '../../providers/llm-provider.cjs';
import type { ApprovalManager, OperationReview } from './approval-manager.cjs';

export const permissionNames = {
  create: 'Create Files', modify: 'Modify Files', commands: 'Run Commands', tests: 'Run Tests', undo: 'Undo Changes',
} as const;
export type Permission = keyof typeof permissionNames;
const permissions = Object.keys(permissionNames) as Permission[];
export type ApprovalMode = 'manual' | 'session' | 'auto' | 'full';
export type ApprovalSettings = { mode: ApprovalMode; automatic: Record<Permission, boolean> };
export type ApprovalStatus = { preferred: ApprovalSettings; effective: ApprovalMode; granted: Permission[]; active: boolean };
export type ApprovalReceipt = { method: string; verify(): void };
export type Authorize = (operation: OperationReview, signal: AbortSignal, identity: string) => Promise<ApprovalReceipt | null>;

export function defaultApprovalSettings(): ApprovalSettings {
  return { mode: 'manual', automatic: { create: false, modify: false, commands: false, tests: false, undo: false } };
}

export function parseApprovalSettings(input: unknown): ApprovalSettings {
  if (!isRecord(input) || (input.mode !== 'manual' && input.mode !== 'session' && input.mode !== 'auto' && input.mode !== 'full') ||
      !isRecord(input.automatic)) throw new ChatError('Invalid approval policy.');
  const { create, modify, commands = false, tests, undo } = input.automatic;
  if (typeof create !== 'boolean' || typeof modify !== 'boolean' || typeof commands !== 'boolean' ||
      typeof tests !== 'boolean' || typeof undo !== 'boolean') {
    throw new ChatError('Invalid automatic permissions.');
  }
  return { mode: input.mode, automatic: { create, modify, commands, tests, undo } };
}

function categories(operation: Exclude<OperationReview, { kind: 'command' }>): Permission[] {
  if (operation.kind === 'test') return ['tests'];
  if (operation.kind === 'undo') return ['undo'];
  return [...new Set(operation.files.map(({ operation }) => operation === 'create' ? 'create' as const : 'modify' as const))];
}

function receipt(method: string, check: () => void): ApprovalReceipt {
  let used = false;
  return { method, verify() {
    if (used) throw new ChatError('This approval was already used.');
    check();
    used = true;
  } };
}

export class ApprovalPolicyManager {
  private settings: ApprovalSettings;
  private generation = 0;
  private activeWorkspace: string | null = null;
  private activeIdentity: string | null = null;
  private grants = new Set<Permission>();
  private grantWorkspace: string | null = null;
  private grantIdentity: string | null = null;

  constructor(settings: ApprovalSettings = defaultApprovalSettings()) {
    this.settings = parseApprovalSettings(settings);
  }

  revoke(): void {
    this.generation++;
    this.activeWorkspace = null;
    this.activeIdentity = null;
    this.grantWorkspace = null;
    this.grantIdentity = null;
    this.grants.clear();
  }

  revision(): number { return this.generation; }

  changed(settings: ApprovalSettings): boolean {
    return settings.mode !== this.settings.mode ||
      permissions.some((key) => settings.automatic[key] !== this.settings.automatic[key]);
  }

  status(workspace: string | null, identity?: string): ApprovalStatus {
    let effective = this.settings.mode;
    const active = workspace !== null && workspace === this.activeWorkspace && (identity === undefined || identity === this.activeIdentity);
    if ((effective === 'full' || (effective === 'auto' && permissions.some((key) => this.settings.automatic[key]))) && !active) effective = 'manual';
    return { preferred: parseApprovalSettings(this.settings), effective, active,
      granted: workspace !== null && workspace === this.grantWorkspace && (identity === undefined || identity === this.grantIdentity) ? [...this.grants] : [] };
  }

  async prepare(settings: ApprovalSettings, workspace: string | null, identity: string | undefined, approval: ApprovalManager, signal: AbortSignal) {
    const next = parseApprovalSettings(settings);
    const generation = this.generation;
    const changed = this.changed(next);
    const enabled = next.mode === 'full' ? permissions : next.mode === 'auto' ? permissions.filter((key) => next.automatic[key]) : [];
    const needsActivation = Boolean(workspace && identity && enabled.length && (changed || !this.status(workspace, identity).active));
    if (workspace && needsActivation && !await approval.request({
      kind: 'policy', workspace, description: next.mode === 'full' ? 'Activate Full Access' : 'Activate Automatic Permissions',
      capabilities: enabled.map((key) => permissionNames[key]),
    }, signal)) throw new ChatError('Policy activation was declined.');
    signal.throwIfAborted();
    return {
      apply: (current: string | null): void => {
        const valid = generation === this.generation && workspace === current;
        if (changed || (needsActivation && valid)) this.revoke();
        this.settings = next;
        if (needsActivation && valid) {
          this.activeWorkspace = workspace;
          this.activeIdentity = identity!;
        }
      },
    };
  }

  begin(workspace: string, current: () => string | null, approval: ApprovalManager): Authorize {
    const generation = this.generation;
    const snapshot = this.status(workspace);
    return async (operation, signal, identity) => {
      const verifyWorkspace = () => {
        signal.throwIfAborted();
        if (operation.workspace !== workspace || current() !== workspace) throw new ChatError('The Workspace selection changed.');
      };
      verifyWorkspace();
      if (generation === this.generation &&
          ((this.activeWorkspace === workspace && this.activeIdentity !== identity) ||
            (this.grantWorkspace === workspace && this.grantIdentity !== identity))) this.revoke();
      if (operation.kind === 'command') {
        const valid = generation === this.generation;
        const mode = valid ? snapshot.effective : 'manual';
        if (mode === 'full') {
          return receipt('Full Access', () => {
            verifyWorkspace();
            if (generation !== this.generation) throw new ChatError('Approval permissions expired. Review the operation again.');
          });
        }
        if (mode === 'auto' && snapshot.preferred.automatic.commands) {
          return receipt('Automatically approved', () => {
            verifyWorkspace();
            if (generation !== this.generation) throw new ChatError('Approval permissions expired. Review the operation again.');
          });
        }
        const requestedGeneration = this.generation;
        if (!await approval.request(operation, signal)) return null;
        return receipt('Manually approved', () => {
          verifyWorkspace();
          if (requestedGeneration !== this.generation) throw new ChatError('Command approval expired.');
        });
      }
      const required = categories(operation);
      if (!required.length) return null;
      const valid = generation === this.generation;
      const mode = valid ? snapshot.effective : 'manual';
      const allowed = mode === 'session' && this.grantWorkspace === workspace && this.grantIdentity === identity &&
        required.every((key) => this.grants.has(key));
      const automatic = mode === 'auto' && required.every((key) => snapshot.preferred.automatic[key]);
      if (allowed || automatic || mode === 'full') return receipt(
        allowed ? 'Session approved' : automatic ? 'Automatically approved' : 'Full Access', () => {
          verifyWorkspace();
          if (generation !== this.generation) throw new ChatError('Approval permissions expired. Review the operation again.');
        },
      );
      const decision = await approval.requestDecision({ ...operation, allowSession: mode === 'session' }, signal);
      if (decision === 'reject') return null;
      verifyWorkspace();
      if (decision === 'session' && generation === this.generation && mode === 'session') {
        this.grantWorkspace = workspace;
        this.grantIdentity = identity;
        for (const key of required) this.grants.add(key);
        return receipt('Session approved', () => {
          verifyWorkspace();
          if (generation !== this.generation) throw new ChatError('Session approval expired.');
        });
      }
      return receipt('Manually approved', verifyWorkspace);
    };
  }
}
