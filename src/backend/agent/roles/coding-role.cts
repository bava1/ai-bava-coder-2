import { ChatError, isRecord } from '../../providers/contract/llm-provider.cjs';
import { AgentPartialResult, baseInstruction, operationSucceeded, type AgentRole } from './role-contract.cjs';
import { isConsultation, taskProhibitions, taskRequirements } from './task-requirements.cjs';

const codingMarkers = ['TASK_COMPLETE ANSWER', 'TASK_COMPLETE WORKSPACE', 'TASK_INCOMPLETE', 'TASK_BLOCKED'] as const;
const markerPrefixPattern = /^(TASK_COMPLETE ANSWER|TASK_COMPLETE WORKSPACE|TASK_INCOMPLETE|TASK_BLOCKED)(?:[ \t]*[:\-][ \t]*|[ \t]*(?:\r?\n|$))/;

export function createCodingRole(prompt: string, codingInstructions: string): AgentRole {
  const { needsWrite, needsTests } = taskRequirements(prompt);
  const { forbidBuild, forbidApplication } = taskProhibitions(prompt);
  const consultation = isConsultation(prompt);
  const needsBuild = !consultation && !forbidBuild && /(?:\b(?:run|verify|check)\b.{0,15}\bbuild\b|(?:запусти|выполни|проверь|проверить).{0,20}сборк)/iu.test(prompt);
  const needsApplication = !consultation && !forbidApplication &&
    /(?:\b(?:run|start|launch)\s+(?:(?:the|this|our|local|development)\s+){0,3}(?:app(?:lication)?\b|server\b|[\w./-]+\.(?:[cm]?js|py)\b)|(?:запусти|запустить).{0,25}(?:приложение|сервер))/iu.test(prompt);
  const needsHttp = !consultation && /(?:\b(?:verify|check|test|probe)\b.{0,40}\bhttps?\b|(?:проверь|проверить).{0,40}\bhttps?\b)/iu.test(prompt);
  let applied = false;
  let hasEvidence = false;
  let tests: string | undefined;
  let verificationRequired = needsTests;
  let repeatedFailures = 0;
  let failedMutation = false;
  let revision = 0;
  let testsRevision = -1;
  let blocked = false;
  let emptyToolRounds = 0;
  const checks = new Map<string, { label: string; revision: number; passed: boolean; kind: 'build' | 'application' | 'http' | 'test'; serverId?: string; stopped?: boolean }>();
  const stoppedServers = new Set<string>();

  const remainingWork = (): string[] => {
    const unresolved = [...checks.values()].filter((check) => !check.passed || check.revision !== revision);
    const testsVerified = tests === 'passed' && testsRevision === revision;
    const verifiedChecks = [...checks.values()].filter((check) => check.passed && check.revision === revision);
    const buildVerified = !needsBuild || verifiedChecks.some((check) => check.kind === 'build');
    const applicationVerified = !needsApplication || verifiedChecks.some((check) => check.kind === 'application');
    const httpVerified = !needsHttp || verifiedChecks.some((check) => check.kind === 'http');
    return [
      needsWrite && !applied && 'Apply the requested file changes.',
      failedMutation && 'Resolve the failed file operation.',
      ...unresolved.map(({ label }) => 'Rerun on the current project: ' + label),
      !buildVerified && 'Verify the requested build.',
      !applicationVerified && 'Run the requested application or start its server.',
      !httpVerified && 'Verify the requested HTTP response.',
      verificationRequired && !testsVerified && 'Verify the requested tests.',
    ].filter((item): item is string => Boolean(item));
  };

  return {
    id: 'coding',
    startDetail: 'Coding Agent started.',
    completionDetail: 'Coding task completed.',
    cancelledDetail: 'Workspace inspection stopped.',
    failedMessage: 'Workspace inspection could not complete.',
    requireComplete: true,
    retryMalformedStream: true,
    reserveTimeForSummary: true,
    maxStalledRounds: 10,
    requireEvidenceForStall: false,
    systemPrompt(workspaceAvailable) {
      return baseInstruction + codingInstructions +
        (!workspaceAvailable ? ' No Workspace is open. Answer a question normally. If tools are needed, mark TASK_BLOCKED and ask the user to open a Workspace folder.' : '');
    },
    createStreamFilter(onDelta, workspaceAvailable = true) {
      let prefixBuffer = '';
      let prefixResolved = false;
      let suppressLiveDelta = false;
      const canStreamCompletion = (markerName: string): boolean => {
        if (markerName === 'TASK_INCOMPLETE' || markerName === 'TASK_BLOCKED') return false;
        const remaining = remainingWork();
        const workspaceWork = applied || checks.size > 0 || remaining.length > 0;
        if (blocked || remaining.length > 0 || (!workspaceAvailable && workspaceWork)) return false;
        if (markerName === 'TASK_COMPLETE ANSWER') return !workspaceWork;
        if (markerName === 'TASK_COMPLETE WORKSPACE') return workspaceAvailable && (applied || checks.size > 0 || (!workspaceWork && hasEvidence));
        return false;
      };
      return {
        push(chunk) {
          if (prefixResolved) {
            if (!suppressLiveDelta && chunk) {
              onDelta(chunk);
              return true;
            }
            return false;
          }
          prefixBuffer += chunk;
          const trimmed = prefixBuffer.trimStart();
          if (!trimmed) return false;
          const newline = trimmed.indexOf('\n');
          const couldMatchMarker = newline === -1 && trimmed.length <= 32 &&
            codingMarkers.some((m) => m.startsWith(trimmed) || trimmed.startsWith(m));
          if (couldMatchMarker) return false;
          prefixResolved = true;
          const match = markerPrefixPattern.exec(trimmed);
          if (match) {
            if (!canStreamCompletion(match[1]!)) {
              suppressLiveDelta = true;
              prefixBuffer = '';
              return false;
            }
            const rest = trimmed.slice(match[0].length);
            prefixBuffer = '';
            if (rest) {
              onDelta(rest);
              return true;
            }
            return false;
          }
          const buffered = prefixBuffer;
          prefixBuffer = '';
          onDelta(buffered);
          return true;
        },
      };
    },
    onToolExecuted({ name, command, mutation, testing, input, result }) {
      const data = result.ok && isRecord(result.data) ? result.data : undefined;
      const succeeded = operationSucceeded(result, name, input);
      const reused = data?.reused === true;
      if (succeeded) hasEvidence = true;
      blocked ||= (!result.ok && result.code === 'task_blocked') ||
        ((mutation || testing) && (data?.status === 'rejected' || data?.tests === 'rejected'));

      if (mutation && !reused) {
        failedMutation = !succeeded;
        if (succeeded && data?.status === 'applied') {
          applied = true;
          const docOnly = Array.isArray(data.files) && data.files.length > 0 &&
            data.files.every((p: unknown) => typeof p === 'string' && /\.(?:md|mdx|txt)$/i.test(p));
          const hadVerifiedTests = tests === 'passed' && testsRevision === revision;
          revision++;
          if (docOnly) {
            if (hadVerifiedTests) testsRevision = revision;
            for (const entry of checks.values()) {
              if (entry.passed && entry.revision === revision - 1) entry.revision = revision;
            }
          }
          if (name === 'delete_file') {
            for (const entry of checks.values()) {
              if (entry.passed && entry.stopped) entry.revision = revision;
            }
          }
          if (Array.isArray(data.files)) {
            verificationRequired ||= data.files.some((path: unknown) => typeof path === 'string' &&
              /(?:^|\/)(?:test|tests|__tests__)(?:\/|\.)|(?:\.test|\.spec|-test)\.[cm]?[jt]sx?$/i.test(path.replaceAll('\\', '/')));
          }
        }
      }

      if (reused) return;
      const processId = typeof data?.id === 'string' ? data.id :
        isRecord(data?.process) && typeof data.process.id === 'string' ? data.process.id :
        typeof input?.id === 'string' ? input.id : undefined;
      if (name === 'manage_process' && input?.action === 'stop' && succeeded && processId) {
        stoppedServers.add(processId);
        for (const entry of checks.values()) {
          if (entry.passed && (entry.serverId === processId || (entry.kind === 'http' && (!entry.serverId || entry.serverId === processId)))) {
            entry.stopped = true;
          }
        }
        return;
      }
      if (data?.changesInputs === true) revision++;
      const isTest = testing || typeof data?.tests === 'string';
      if (isTest || (mutation && data?.tests === 'passed')) {
        tests = typeof data?.tests === 'string' ? data.tests : 'failed';
        testsRevision = revision;
        verificationRequired ||= tests === 'failed';
        if (testing) {
          if (data?.repeatedFailure === true) {
            if (++repeatedFailures >= 3) {
              return { finishReason: new ChatError('The same test failure persisted after multiple changes.', 'no_progress') };
            }
          } else {
            repeatedFailures = 0;
          }
        }
      }
      const probing = name === 'manage_process' && input?.action === 'probe';
      if (!command && !testing && !probing) return;
      if (probing && !succeeded && processId && stoppedServers.has(processId)) return;
      const program = typeof input?.command === 'string' ? input.command.replace(/\.exe$/i, '').toLowerCase() : '';
      const args = Array.isArray(input?.args) ? input.args.map(String) : [];
      const commandText = [program, ...args].join(' ');
      const isBuild = data?.verification === 'build' ||
        /^(?:npm (?:run )?|pnpm (?:run )?|yarn (?:run )?)(?:build|compile|typecheck|type-check)(?:$|[\s:_-])/i.test(commandText) ||
        (program === 'powershell' && /\b(?:npm|pnpm|yarn)\s+(?:run\s+)?(?:build|compile|typecheck|type-check)\b/i.test(args.join(' ')));
      const isApplication = (needsApplication && data?.verification === 'application') || input?.background === true ||
        /^(?:npm (?:run )?)(?:start|dev)(?:$|[\s:_-])/i.test(commandText);
      const kind = isTest ? 'test' : isBuild ? 'build' : isApplication ? 'application' : probing && needsHttp ? 'http' : undefined;
      if (!kind || (!succeeded && data?.tests === 'no tests found' && !verificationRequired)) return;
      const key = probing ? 'http-probe' : testing ? 'run_tests' : JSON.stringify([commandText.replace(/^npm test$/, 'npm run test'),
        String(input?.cwd ?? '.').replaceAll('\\', '/').toLowerCase(), input?.environment, input?.background, input?.port]);
      checks.set(key, { label: probing ? 'HTTP probe' : testing ? 'run_tests' : commandText || 'run_command',
        revision, passed: succeeded, kind, ...(processId && { serverId: processId }) });
    },
    onProgressReset() {
      emptyToolRounds = 0;
    },
    onNoToolCalls({ text, evidenceCount, step, maxSteps, workspaceAvailable }) {
      const marker = markerPrefixPattern.exec(text.trimStart());
      const answer = marker ? text.trimStart().slice(marker[0].length).trim() : '';
      const remaining = remainingWork();
      const workspaceWork = applied || checks.size > 0 || remaining.length > 0;
      const verified = remaining.length === 0;
      if (blocked || (!workspaceAvailable && (workspaceWork || marker?.[1] === 'TASK_BLOCKED' || marker?.[1] === 'TASK_COMPLETE WORKSPACE'))) {
        const message = !workspaceAvailable
          ? 'Open a Workspace folder to complete this task.'
          : applied
            ? 'Partially completed: changes applied, but verification is blocked.'
            : 'The Coding Agent is blocked by a declined approval or pending recovery.';
        return { action: 'partial', partial: { message, code: 'task_blocked' }, ...(answer && { answer }) };
      }
      if (marker?.[1] === 'TASK_BLOCKED') {
        const message = applied
          ? 'Partially completed: changes applied, but verification is blocked.'
          : 'The Coding Agent reported a blocker.';
        return { action: 'partial', partial: { message, code: 'task_blocked' }, ...(answer && { answer }) };
      }
      if (answer && verified &&
          ((marker?.[1] === 'TASK_COMPLETE ANSWER' && !workspaceWork) ||
           (marker?.[1] === 'TASK_COMPLETE WORKSPACE' && (applied || checks.size > 0 || (!workspaceWork && evidenceCount > 0))))) {
        return { action: 'complete', answer };
      }
      if (step === maxSteps) {
        return { action: 'fail', error: new ChatError('Agent stopped: step limit reached.', 'step_limit') };
      }
      if (++emptyToolRounds >= 5) {
        return { action: 'stop_no_progress' };
      }
      return {
        action: 'retry',
        userMessage: 'ACTION REQUIRED: Do not output text describing code. ' +
          (remaining.length ? remaining.join(' ') + ' ' : '') +
          'Call the appropriate tools immediately in your next response.',
      };
    },
    stalledHint({ reusedInStep, totalCalls, roundsWithoutProgress }) {
      if (reusedInStep === totalCalls && roundsWithoutProgress >= 2) {
        return 'All tool calls in your previous turn returned already-cached results with no new information. Do not repeat identical calls — perform a different action if needed or output your final TASK_COMPLETE report now.';
      }
      return undefined;
    },
    remainingWork,
    partialCode() {
      return blocked ? 'task_blocked' : 'task_incomplete';
    },
    canSkipNoEvidence(reason) {
      return { message: reason.message, code: 'task_incomplete' };
    },
    wrapFailure(failure, hasEvidence, isBudgetLimit) {
      if (!(failure instanceof AgentPartialResult) && (hasEvidence || isBudgetLimit)) {
        const message = applied && !blocked && failure.code === 'no_progress'
          ? 'Partially completed: changes applied, but verification could not complete.'
          : failure.message;
        return new AgentPartialResult(message, '', blocked ? 'task_blocked' : 'task_incomplete');
      }
      return undefined;
    },
  };
}
