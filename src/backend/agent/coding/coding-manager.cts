import { mkdir } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { ChatError, isRecord } from '../../providers/contract/llm-provider.cjs';
import type { ApprovalManager } from '../security/approval-manager.cjs';
import type { Authorize } from '../security/approval-policy.cjs';
import type { AgentEvent } from '../core/agent-core.cjs';
import { CodingJournal } from './coding-journal.cjs';
import type { CodingRecord, HistorySummary } from './coding-journal.cjs';
import type { FileChangeEntry } from '../../../shared/contracts/chat-api.cjs';
import { changeArgumentHint, contentHash, diffFile, editLimit, maxFiles, prepareChanges, validateChangeFields } from './change-proposals.cjs';
import { normalizeAlias } from '../core/tool-registry.cjs';
import type { FileEdit } from './change-proposals.cjs';
import type { ToolRegistry } from '../core/tool-registry.cjs';
import { nodeTestArgs, nodeTestCommand, runNodeTests, summarizeNodeTests, testTimeoutMs } from './coding-process.cjs';
import type { TestRunResult } from './coding-process.cjs';
import { WorkspaceRecoveryError, WorkspaceRoot, workspaceParts } from '../security/workspace-security.cjs';
import { supportsText, workspaceText } from '../execution/workspace-tools.cjs';
import { installCommandTool } from '../execution/workspace-command.cjs';
import { ManagedServers } from '../execution/managed-servers.cjs';

const testCommandSelector = 'node --test';
const testCallExample = JSON.stringify({ command: testCommandSelector });

export const codingInstructions =
  'You are an autonomous coding agent running on Windows (PowerShell 5.1). Your primary role is to WRITE CODE, CREATE FILES, and RUN TESTS using tools. ' +
  'DO NOT merely describe, plan, or simulate changes in text. YOU MUST EXECUTE THEM VIA TOOLS. ' +
  'Never write text pretending you created or modified files. If a file needs to be created or changed, ' +
  'call write_file, edit_file, or propose_changes immediately in your response. ' +
  'For a request to create or change code: use write_file for new or updated files, edit_file for targeted replacements, delete_file to remove a file, or propose_changes for batches. ' +
  'Creating new files automatically creates missing subdirectories. ' +
  'Read existing files before editing them. ' +
  'For terminal commands: the environment is Windows (PowerShell 5.1). Do NOT use Linux/bash idioms like which, command -v, or python3; use Windows commands (python, where.exe, Get-ChildItem/ls, Get-Content/cat, pip, pytest, uvicorn, npm, node, git). ' +
  'When starting a background server like FastAPI/Uvicorn, pass background: true and port. ' +
  'When code and tests are ready, execute tests via run_command or run_tests to verify actual outcomes. ' +
  'Only when all required files are physically created and verified with passing tests, output the final completion status. ' +
  'Start the final answer with TASK_COMPLETE ANSWER for a pure question, TASK_COMPLETE WORKSPACE for verified file and test work, ' +
  'TASK_INCOMPLETE for unfinished work, or TASK_BLOCKED when a real blocker occurs. Explain the outcome in the user’s language.';

export type CodingOutcome = {
  runId: string;
  files: 'not proposed' | 'proposed' | 'rejected' | 'applied' | 'failed' | 'recovery required';
  tests: string;
};

export interface CodingRun {
  install(registry: ToolRegistry, root: WorkspaceRoot, read?: WorkspaceRoot['read']): void;
  observe(event: AgentEvent): void;
  finish(status: CodingRecord['status']): Promise<void>;
}

function inspectPrompt(prompt: string): string {
  try {
    if (/(?:authorization|password|credentials?|secret|(?:api|access)[ _-]?(?:key|token))\s*[:=]/i.test(prompt)) {
      return '[Prompt withheld because it may contain credentials.]';
    }
    return workspaceText(Buffer.from(prompt)).slice(0, 4000);
  } catch { return '[Prompt withheld because it may contain credentials.]'; }
}

const toolSchema = {
  type: 'object',
  properties: {
    description: { type: 'string', maxLength: 240 },
    changes: { type: 'array', description: 'Group related edits. Example: [{"path":"index.html","operation":"create","content":"<h1>Hello</h1>"}].',
      minItems: 1, maxItems: maxFiles, items: {
      type: 'object', properties: {
        path: { type: 'string', description: 'Relative path to a UTF-8 text file inside the Workspace (missing parent directories are created on apply).' },
        operation: { type: 'string', enum: ['create', 'replace', 'replace_fragment', 'remove'] },
        content: { type: 'string', description: 'Full new text for create or replace.' },
        oldText: { type: 'string', description: 'Exact unique fragment for replace_fragment.' },
        newText: { type: 'string', description: 'Replacement text for replace_fragment.' },
      },
      required: ['path', 'operation'], additionalProperties: false,
    } },
  },
  required: ['description', 'changes'], additionalProperties: false,
};

function buffers(edits: FileEdit[]) {
  return edits.map(({ path, before, after }) => ({
    path, expected: before === null ? null : Buffer.from(before), replacement: after === null ? null : Buffer.from(after),
  }));
}

function sameWorkspace(current: () => string | null, workspace: string, signal: AbortSignal): void {
  signal.throwIfAborted();
  if (current() !== workspace) throw new ChatError('The Workspace selection changed.');
}

function isDocOnlyChange(paths: readonly string[]): boolean {
  return paths.length > 0 && paths.every((p) => /\.(?:md|mdx|txt)$/i.test(p));
}

export class CodingManager {
  private undoController?: AbortController;
  private readonly servers: ManagedServers;

  constructor(
    private readonly approval: ApprovalManager,
    private readonly journal: CodingJournal,
    private readonly temporary: string,
    private readonly publishTest: (result: TestRunResult) => void,
    private readonly tests = runNodeTests,
    private readonly policy?: (workspace: string, current: () => string | null) => Authorize,
    private readonly publishApproval?: (entry: string) => void,
    private readonly publishFiles?: (workspace: string, paths: string[], changes?: FileChangeEntry[]) => void,
    private readonly publishTesting?: (workspace: string) => void,
    publishServers?: (running: boolean) => void,
  ) { this.servers = new ManagedServers(publishServers); }

  private authorizer(workspace: string, current: () => string | null): Authorize {
    return this.policy?.(workspace, current) ?? (async (operation, signal) =>
      await this.approval.request(operation, signal) ? { method: 'Manually approved', verify: () => sameWorkspace(current, workspace, signal) } : null);
  }

  undoing(): boolean { return Boolean(this.undoController); }
  stopUndo(): void { this.undoController?.abort(); }
  stopServers(workspace?: string): Promise<void> { return this.servers.stop(workspace); }
  hasRunningServers(): boolean { return this.servers.hasRunning(); }
  history(workspace: string): Promise<HistorySummary[]> { return this.journal.list(workspace); }

  async begin(workspace: string, prompt: string, current: () => string | null, publish?: (outcome: CodingOutcome) => void): Promise<CodingRun> {
    const authorize = this.authorizer(workspace, current);
    const record: CodingRecord = { id: randomUUID(), workspace, at: Date.now(), prompt: inspectPrompt(prompt), status: 'running', actions: [] };
    await this.journal.save(record);
    let outcome: CodingOutcome = { runId: record.id, files: 'not proposed', tests: 'not run' };
    const report = (patch: Partial<CodingOutcome> = {}) => {
      outcome = { ...outcome, ...patch };
      publish?.(outcome);
    };
    report();
    let changesRejected = false;
    let testsRejected = false;
    let inspected = false;
    const appliedEdits = new Set<string>();
    let lastTest: ReturnType<typeof summarizeNodeTests> | undefined;
    let lastFailure = '';
    let revision = 0;
    const action = (message: string): void => {
      if (record.actions.length < 80) record.actions.push(message);
    };

    async function pendingRecovery(journal: CodingJournal): Promise<void> {
      const pending = await journal.latestBatch(workspace);
      if (pending?.batch?.phase === 'prepared' || pending?.batch?.phase === 'undoing') {
        throw new ChatError('Review the pending recovery before continuing.', 'task_blocked');
      }
    }

    const verify = async (root: WorkspaceRoot, signal: AbortSignal, statusReport?: (detail: string) => void) => {
      sameWorkspace(current, workspace, signal);
      if (testsRejected) return { tests: 'rejected' };
      if (lastTest) return { tests: lastTest.status, reused: true,
        hint: 'No Workspace changes have been applied since this test. Use its previous result before requesting another run.' };
      statusReport?.('Waiting for approval.');
      const approved = await authorize({
        kind: 'test', workspace, description: 'Verify the Workspace with Node project tests.',
        program: process.execPath, args: [...nodeTestArgs], timeoutMs: testTimeoutMs,
      }, signal, root.identity());
      if (!approved) {
        testsRejected = true;
        report({ tests: 'rejected' });
        action('Tests rejected.');
        await this.journal.save(record);
        return { tests: 'rejected' };
      }
      statusReport?.('Approved · ' + approved.method);
      action('Tests · ' + approved.method);
      await this.journal.save(record);
      await mkdir(this.temporary, { recursive: true });
      sameWorkspace(current, workspace, signal);
      approved.verify();
      this.publishApproval?.(nodeTestCommand + ' · ' + approved.method);
      let verification: TestRunResult;
      try {
        this.publishTesting?.(workspace);
        report({ tests: 'running' });
        verification = await this.tests(workspace, this.temporary, signal);
      } catch (error) {
        report({ tests: signal.aborted ? 'stopped' : 'could not start' });
        signal.throwIfAborted();
        const message = error instanceof ChatError ? error.message : 'Could not start the approved Node test command.';
        action(message);
        await this.journal.save(record);
        return { tests: 'could_not_start', error: message };
      }
      const diagnostic = summarizeNodeTests(verification);
      const { status, ...details } = diagnostic;
      const fingerprint = status === 'failed' ? JSON.stringify([diagnostic.testName, diagnostic.location, diagnostic.error, diagnostic.actual, diagnostic.expected,
        diagnostic.error || diagnostic.location ? '' : diagnostic.stderr.slice(0, 300)]) : '';
      const repeated = Boolean(fingerprint && lastFailure === fingerprint);
      lastFailure = fingerprint;
      if (status === 'passed' || status === 'failed' || status === 'no tests found') lastTest = diagnostic;
      report({ tests: status });
      if (current() === workspace) this.publishTest({ ...verification, diagnostic });
      action('Tests: ' + status + ' (exit ' + (verification.exitCode ?? 'n/a') + ').' +
        (diagnostic.error ? ' ' + diagnostic.error : ''));
      await this.journal.save(record);
      return { tests: status, exitCode: verification.exitCode,
        ...details, truncated: verification.truncated,
        ...(repeated ? { repeatedFailure: true, hint: 'The same failure recurred after a change. Inspect the failing assertion and the code it actually executes before choosing a different fix.' } : {}) };
    };

    return {
      install: (registry, root, read = root.read.bind(root)) => {
        installCommandTool(registry, root, workspace, this.temporary, authorize, async (projectCode, signal) => {
          sameWorkspace(current, workspace, signal);
          if (projectCode) {
            if (changesRejected || testsRejected) throw new ChatError('Approval was declined for this run.', 'task_blocked');
            await pendingRecovery(this.journal);
          }
        }, (changesInputs) => {
          if (changesInputs) {
            revision++;
            lastTest = undefined;
            if (outcome.tests !== 'not run') report({ tests: 'outdated' });
            this.publishFiles?.(workspace, []);
          }
        }, () => revision, this.servers, (testStatus) => {
          report({ tests: testStatus });
          action('Tests (pytest): ' + testStatus + '.');
        });
        this.servers.install(registry, workspace, () => {
          revision++;
          lastTest = undefined;
          if (outcome.tests !== 'not run') report({ tests: 'outdated' });
        });
        registry.register({
          definition: { type: 'function', function: { name: 'propose_changes',
            description: 'Apply a reviewed batch of related text-file edits. When code and tests are ready, call run_tests separately.',
            parameters: toolSchema } },
          validate: validateChangeFields,
          argumentHint: changeArgumentHint,
          normalize(args, changes) {
            if (typeof args.changes === 'string') {
              try {
                const parsed: unknown = JSON.parse(args.changes);
                if (Array.isArray(parsed)) {
                  args.changes = parsed;
                  changes.push('changes: JSON string → array');
                }
              } catch { /* Handled by schema validation. */ }
            }
            if (!Array.isArray(args.changes) || args.changes.length > maxFiles) return;
            for (const [index, edit] of args.changes.entries()) {
              if (!isRecord(edit)) continue;
              const prefix = 'changes[' + index + '].';
              if (edit.operation === 'replace_fragment') {
                normalizeAlias(edit, 'oldText', ['old_text', 'old_str', 'old_string', 'old'], changes, prefix);
                normalizeAlias(edit, 'newText', ['new_text', 'new_str', 'new_string', 'new'], changes, prefix);
              } else if (edit.operation === 'create' || edit.operation === 'replace') {
                normalizeAlias(edit, 'content', ['contents', 'text'], changes, prefix);
              }
            }
          },
          execute: async (raw, signal, statusReport) => {
            if (changesRejected || testsRejected) throw new ChatError('Approval was declined for this run.', 'task_blocked');
            sameWorkspace(current, workspace, signal);
            await pendingRecovery(this.journal);
            const { description, edits, files, operations } = await prepareChanges(raw, { read, assertMissing: root.assertMissing.bind(root) }, signal);
            const fingerprints = edits.map(({ path, before, after }) =>
              JSON.stringify([path.toLowerCase(), before === null ? null : contentHash(before), after === null ? null : contentHash(after)]));
            if (fingerprints.some((fingerprint) => appliedEdits.has(fingerprint))) {
              throw new ChatError('A file edit repeats an already applied before/after state. Inspect the latest failure and choose a different change.', 'no_change');
            }
            report({ files: 'proposed' });
            action('Proposed: ' + files.map(({ path }) => path).join(', '));
            await this.journal.save(record);
            statusReport?.('Waiting for approval.');
            const writeApproval = await authorize({ kind: 'changes', description, workspace, files }, signal, root.identity());
            if (!writeApproval) {
              changesRejected = true;
              report({ files: 'rejected' });
              action('File changes rejected.');
              await this.journal.save(record);
              return { status: 'rejected', tests: 'not_run' };
            }
            statusReport?.('Approved · ' + writeApproval.method);
            sameWorkspace(current, workspace, signal);
            action('File changes · ' + writeApproval.method);
            const previous = record.batch;
            if (previous) (record.earlierBatches ??= []).push(previous);
            record.batch = { identity: root.identity(), phase: 'prepared', edits };
            try {
              await this.journal.save(record);
              sameWorkspace(current, workspace, signal);
              writeApproval.verify();
              this.publishApproval?.('File changes · ' + writeApproval.method);
              await root.updateFiles(buffers(edits), signal);
            } catch (error) {
              report({ files: error instanceof WorkspaceRecoveryError ? 'recovery required' : 'failed' });
              if (!(error instanceof WorkspaceRecoveryError)) {
                record.batch = previous;
                if (previous) record.earlierBatches?.pop();
              }
              action(error instanceof WorkspaceRecoveryError ? 'Apply interrupted; recovery record retained.' : 'Apply failed; no changes retained.');
              await this.journal.save(record);
              throw error;
            }
            record.batch.phase = 'applied';
            revision++;
            for (const fingerprint of fingerprints) appliedEdits.add(fingerprint);
            const changedPaths = edits.map(({ path }) => path.replaceAll('\\', '/'));
            const fileChanges: FileChangeEntry[] = edits.map(({ path, before, after }) => ({
              path: path.replaceAll('\\', '/'),
              kind: before === null ? 'created' : after === null ? 'removed' : 'modified',
            }));
            const keepPassedTests = lastTest?.status === 'passed' && isDocOnlyChange(changedPaths);
            if (!keepPassedTests) lastTest = undefined;
            report({ files: 'applied', tests: keepPassedTests ? outcome.tests : (outcome.tests === 'not run' ? 'not run' : 'outdated') });
            action('File changes applied and verified: ' + changedPaths.join(', '));
            await this.journal.save(record);
            this.publishFiles?.(workspace, changedPaths, fileChanges);
            return { status: 'applied', files: changedPaths,
              changes: edits.map(({ path }, index) => ({ path: path.replaceAll('\\', '/'), operation: operations[index] })),
              description, tests: outcome.tests };
          },
        });
        const executeProxy = async (argsRecord: Record<string, unknown>, signal: AbortSignal, statusReport?: (detail: string) => void) => {
          return registry.execute('propose_changes', JSON.stringify(argsRecord), signal, statusReport);
        };
        registry.register({
          definition: { type: 'function', function: { name: 'write_file',
            description: 'Create or overwrite a UTF-8 text file in the Workspace folder (missing directories are created automatically).',
            parameters: {
              type: 'object',
              properties: {
                path: { type: 'string', description: 'Relative path to the file, e.g. "backend/main.py".' },
                content: { type: 'string', description: 'Full UTF-8 text content of the file.' },
              },
              required: ['path', 'content'],
              additionalProperties: false,
            } } },
          normalize(args, changes) {
            normalizeAlias(args, 'content', ['contents', 'text', 'code'], changes);
          },
          execute: async (raw, signal, statusReport) => {
            const parsed = JSON.parse(raw);
            const path = String(parsed.path ?? '');
            const content = String(parsed.content ?? '');
            let operation: 'create' | 'replace' = 'create';
            try {
              await root.assertMissing(path, signal);
            } catch {
              operation = 'replace';
            }
            const wrapped = {
              description: (operation === 'create' ? 'Create ' : 'Update ') + path,
              changes: [{ path, operation, content }],
            };
            const result = await executeProxy(wrapped, signal, statusReport);
            if (!result.ok) throw new ChatError(result.error, result.code);
            return result.data;
          },
        });
        registry.register({
          definition: { type: 'function', function: { name: 'edit_file',
            description: 'Replace an exact unique text fragment in an existing Workspace file.',
            parameters: {
              type: 'object',
              properties: {
                path: { type: 'string', description: 'Relative path to the file.' },
                old_text: { type: 'string', description: 'Exact unique text fragment to replace.' },
                new_text: { type: 'string', description: 'Replacement text.' },
              },
              required: ['path', 'old_text', 'new_text'],
              additionalProperties: false,
            } } },
          normalize(args, changes) {
            normalizeAlias(args, 'old_text', ['oldText', 'old_str', 'old_string', 'old'], changes);
            normalizeAlias(args, 'new_text', ['newText', 'new_str', 'new_string', 'new'], changes);
          },
          execute: async (raw, signal, statusReport) => {
            const parsed = JSON.parse(raw);
            const path = String(parsed.path ?? '');
            const oldText = String(parsed.old_text ?? '');
            const newText = String(parsed.new_text ?? '');
            const wrapped = {
              description: 'Edit ' + path,
              changes: [{ path, operation: 'replace_fragment', oldText, newText }],
            };
            const result = await executeProxy(wrapped, signal, statusReport);
            if (!result.ok) throw new ChatError(result.error, result.code);
            return result.data;
          },
        });
        registry.register({
          definition: { type: 'function', function: { name: 'delete_file',
            description: 'Delete an existing file in the Workspace folder (UTF-8 text files include diff review and Undo; binary/data files such as .db/.sqlite are removed after approval).',
            parameters: {
              type: 'object',
              properties: {
                path: { type: 'string', description: 'Relative path to the file to remove.' },
              },
              required: ['path'],
              additionalProperties: false,
            } } },
          execute: async (raw, signal, statusReport) => {
            const parsed = JSON.parse(raw);
            const rawPath = String(parsed.path ?? '');
            let relPath: string;
            try { relPath = workspaceParts(rawPath).join('/'); }
            catch { throw new ChatError('path must be relative to the Workspace without traversal or protected components.', 'invalid_arguments'); }
            if (supportsText(relPath)) {
              const wrapped = {
                description: 'Delete ' + relPath,
                changes: [{ path: relPath, operation: 'remove' }],
              };
              const result = await executeProxy(wrapped, signal, statusReport);
              if (!result.ok) throw new ChatError(result.error, result.code);
              return result.data;
            }
            if (changesRejected || testsRejected) throw new ChatError('Approval was declined for this run.', 'task_blocked');
            sameWorkspace(current, workspace, signal);
            await pendingRecovery(this.journal);
            const bytes = await root.read(relPath, 16 * 1024 * 1024, signal);
            const description = 'Delete ' + relPath;
            const preview = [{
              path: relPath,
              operation: 'remove' as const,
              originalHash: null,
              diff: [{ kind: 'removed' as const, text: `[Binary or data file: ${bytes.length} bytes]` }],
            }];
            report({ files: 'proposed' });
            action('Proposed delete: ' + relPath);
            await this.journal.save(record);
            statusReport?.('Waiting for approval.');
            const deleteApproval = await authorize({ kind: 'changes', description, workspace, files: preview }, signal, root.identity());
            if (!deleteApproval) {
              changesRejected = true;
              report({ files: 'rejected' });
              action('File delete rejected.');
              await this.journal.save(record);
              return { status: 'rejected', tests: outcome.tests };
            }
            statusReport?.('Approved · ' + deleteApproval.method);
            sameWorkspace(current, workspace, signal);
            deleteApproval.verify();
            this.publishApproval?.('File changes · ' + deleteApproval.method);
            await root.updateFiles([{ path: relPath, expected: bytes, replacement: null }], signal);
            revision++;
            const normalizedRelPath = relPath.replaceAll('\\', '/');
            const keepPassedTests = lastTest?.status === 'passed' && isDocOnlyChange([normalizedRelPath]);
            if (!keepPassedTests) {
              lastTest = undefined;
              if (outcome.tests !== 'not run') report({ tests: 'outdated' });
            }
            report({ files: 'applied' });
            action('Removed: ' + normalizedRelPath);
            await this.journal.save(record);
            this.publishFiles?.(workspace, [normalizedRelPath], [{ path: normalizedRelPath, kind: 'removed' }]);
            return {
              status: 'applied',
              changes: [{ path: normalizedRelPath, operation: 'remove' }],
              description,
              files: [normalizedRelPath],
              operations: ['remove'],
              tests: outcome.tests,
            };
          },
        });
        registry.register({
          definition: { type: 'function', function: { name: 'run_tests',
            description: 'Request approval to run the fixed Node test suite in the current Workspace. Send ' + testCallExample + ' or {}.',
            parameters: { type: 'object', properties: {
              command: { type: 'string', enum: [testCommandSelector, nodeTestCommand], description: 'Optional selector for the built-in test run.' },
              cmd: { type: 'string', enum: [testCommandSelector, nodeTestCommand], description: 'Alias for command. Supply only one.' },
              cwd: { type: 'string', enum: ['.'], description: 'The current Workspace root.' },
            }, additionalProperties: false } } },
          normalize(args, changes) {
            normalizeAlias(args, 'command', ['cmd'], changes);
            if (typeof args.command === 'string') {
              const command = args.command.trim();
              if (args.command !== testCommandSelector && (command === testCommandSelector || command === nodeTestCommand)) {
                args.command = testCommandSelector;
                changes.push('command → fixed test selector');
              }
            }
          },
          execute: async (_raw, signal, statusReport) => {
            if (changesRejected) throw new ChatError('Approval was declined for this run.', 'task_blocked');
            await pendingRecovery(this.journal);
            return verify(root, signal, statusReport);
          },
        });
      },
      observe(event) {
        if (event.type === 'tool_completed' && ['read_file', 'list_directory', 'search_files', 'search_text'].includes(event.tool ?? '')) inspected = true;
        if (event.type === 'tool_completed' || event.type === 'tool_failed' || event.type === 'tool_reused') {
          action((event.tool ?? 'Workspace tool') + ' · ' + event.type);
        }
      },
      finish: async (status) => {
        record.status = status;
        await this.journal.save(record);
      },
    };
  }

  async undo(workspace: string, current: () => string | null): Promise<boolean> {
    if (this.undoController) throw new ChatError('Recovery is already open.');
    const controller = new AbortController();
    this.undoController = controller;
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(120_000)]);
    const authorize = this.authorizer(workspace, current);
    let root: WorkspaceRoot | undefined;
    try {
      const record = await this.journal.latestBatch(workspace);
      if (!record?.batch) throw new ChatError('This Workspace has no applied or pending batch to undo.');
      const batch = record.batch;
      sameWorkspace(current, workspace, signal);
      root = await WorkspaceRoot.open(workspace, signal);
      if (root.identity() !== batch.identity) throw new ChatError('The original Workspace directory no longer matches.');
      const inverse: FileEdit[] = [];
      for (const edit of batch.edits) {
        if (!supportsText(edit.path)) throw new ChatError('Invalid saved recovery record.');
        let currentText: string | null;
        try { currentText = workspaceText(await root.read(edit.path, editLimit, signal), true); }
        catch {
          await root.assertMissing(edit.path, signal);
          currentText = null;
        }
        if (batch.phase !== 'applied' && currentText === edit.before) continue;
        if (currentText !== edit.after) throw new ChatError('Undo conflict: a file changed after apply. No files were restored.');
        inverse.push({ path: edit.path, before: currentText, after: edit.before, originalHash: currentText === null ? null : contentHash(currentText) });
      }
      if (inverse.length) {
        const approved = await authorize({
          kind: 'undo', workspace, description: 'Restore the original versions in the last batch.', files: inverse.map(diffFile),
        }, signal, root.identity());
        if (!approved) { record.actions.push('Undo rejected.'); await this.journal.save(record); return false; }
        sameWorkspace(current, workspace, signal);
        batch.phase = 'undoing';
        record.actions.push('Undo · ' + approved.method);
        await this.journal.save(record);
        sameWorkspace(current, workspace, signal);
        try {
          approved.verify();
          this.publishApproval?.('Undo · ' + approved.method);
          await root.updateFiles(buffers(inverse), signal);
          this.publishFiles?.(workspace, inverse.map(({ path }) => path), inverse.map(({ path, before, after }) => ({
            path: path.replaceAll('\\', '/'),
            kind: before === null ? 'created' : after === null ? 'removed' : 'modified',
          })));
        }
        catch (error) {
          record.actions.push('Undo did not complete. Recovery record retained.');
          await this.journal.save(record);
          throw error;
        }
      }
      batch.phase = 'undone';
      record.batch = record.earlierBatches?.pop() ?? batch;
      record.actions.push('Undo completed.');
      await this.journal.save(record);
      return true;
    } finally {
      root?.close();
      this.undoController = undefined;
    }
  }
}
