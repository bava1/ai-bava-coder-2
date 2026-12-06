import type { AgentEvent, AgentEventType, ExecutionLimits } from '../../../../shared/types/agent/index.cjs';
import { ChatError, isRecord } from '../../../providers/contract/llm-provider.cjs';
import type { AgentMessage, LlmToolCall } from '../../../providers/contract/llm-provider.cjs';
import { operationSucceeded, type AgentRole } from '../../roles/index.cjs';
import { callLimit, maxIdenticalInvalidCalls, noProgress, outputLimit, readingLimit, stepLimit } from '../errors.cjs';
import { activityDetail, diagnosticLabel, diagnosticText, scrubSecret } from '../evidence/diagnostics.cjs';
import type { Evidence } from '../types.cjs';
import { callKey, historyArguments } from './call-dedup.cjs';
import { toolErrorKey } from '../loop/anti-loop.cjs';
import type { ToolRegistry, ToolResult } from '../tool-registry.cjs';

export interface ToolDispatchState {
  callsUsed: number;
  resultsBytes: number;
  lastInvalidKey: string | undefined;
  identicalInvalidCalls: number;
  invalidToolRounds: number;
  lastErrorKey: string | undefined;
  identicalErrors: number;
  reusedOnlyRounds: number;
  roundsWithoutProgress: number;
  finishReason: ChatError | undefined;
}

export async function dispatchToolCalls(opts: {
  calls: LlmToolCall[];
  text: string;
  step: number;
  limits: ExecutionLimits;
  signal: AbortSignal;
  apiKey: string;
  registry: ToolRegistry;
  role: AgentRole;
  messages: AgentMessage[];
  evidence: Map<string, Evidence>;
  diagnostics: Map<string, Record<string, unknown>>;
  reusable: Map<string, Evidence>;
  invalidCalls: Map<string, Extract<ToolResult, { ok: false }>>;
  seenResults: Set<string>;
  state: ToolDispatchState;
  pauseTimeout: () => void;
  resumeTimeout: () => void;
  onToolTime: (ms: number) => void;
  onEvent: (type: AgentEventType, state: AgentEvent['state'], detail: string, step?: number, tool?: string, operation?: AgentEvent['operation']) => void;
}): Promise<{ retryInstruction: string; progressed: boolean }> {
  const {
    calls, text, step, limits, signal, apiKey, registry, role, messages,
    evidence, diagnostics, reusable, invalidCalls, seenResults, state,
  } = opts;

  if (step === limits.steps) throw stepLimit;
  if (state.callsUsed + calls.length > limits.calls) {
    if (!evidence.size) throw callLimit;
    state.finishReason = callLimit;
    return { retryInstruction: '', progressed: false };
  }

  const resultsBeforeStep = seenResults.size;
  let attemptedCorrection = false;
  const malformedNames = new Set<string>();
  const preparedCalls = calls.map((call) => ({
    call,
    wireArgs: historyArguments(call.function.arguments),
    args: registry.prepare(call.function.name, call.function.arguments, call.argumentSource),
  }));

  const wireCalls = preparedCalls.flatMap(({ call, wireArgs }) => wireArgs === undefined ? [] : [{
    id: call.id,
    type: call.type,
    function: { name: call.function.name, arguments: wireArgs },
    ...(call.extra_content !== undefined ? { extra_content: call.extra_content } : {}),
  }]);
  if (wireCalls.length) messages.push({ role: 'assistant', content: text || null, tool_calls: wireCalls });

  const replies = new Map<string, string>();
  let repeatedInvalidInBatch = false;
  let reusedInStep = 0;

  for (const { call, wireArgs, args } of preparedCalls) {
    signal.throwIfAborted();
    state.callsUsed++;
    const name = call.function.name;
    const mutation = name === 'propose_changes' || name === 'write_file' || name === 'edit_file' || name === 'delete_file';
    const testing = name === 'run_tests';
    const command = name === 'run_command';
    const process = name === 'manage_process';
    const label = registry.has(name) ? name : 'Unknown tool';
    opts.onEvent('tool_requested', 'ToolRunning', 'The model requested a Workspace tool.', step, label);

    const key = 'json' in args ? callKey({ ...call, function: { name, arguments: args.json } }) : undefined;
    const invalidKey = JSON.stringify([name, call.function.arguments]);
    const previous = testing || command || process || key === undefined ? undefined : reusable.get(key);

    if (previous) {
      reusedInStep++;
      state.lastInvalidKey = undefined;
      state.identicalInvalidCalls = 0;
      const reply = JSON.stringify({
        ok: true, reused: true, original_tool_call_id: previous.callId,
        note: mutation ? 'This exact proposal was already applied. Review current files before making a different edit.' :
          'Use the earlier tool result. Choose different arguments if more evidence is needed.',
      });
      const bytes = Buffer.byteLength(reply);
      if (bytes > limits.resultBytes || state.resultsBytes + bytes > limits.totalResultBytes) {
        state.finishReason = outputLimit;
        break;
      }
      state.resultsBytes += bytes;
      replies.set(call.id, reply);
      opts.onEvent('tool_reused', 'Thinking', isRecord(previous.data) && typeof previous.data.path === 'string'
        ? 'Reused unchanged read for ' + previous.data.path + '.' + args.normalization
        : 'Reused an identical tool result.' + args.normalization, step, label);
      continue;
    }

    const operation = command || process ? diagnosticLabel(name, 'json' in args ? args.json : wireArgs) : '';
    const safeOperation = apiKey ? operation.replaceAll(apiKey, '[withheld]') : operation;
    opts.onEvent('tool_started', 'ToolRunning', mutation ? 'Preparing the change proposal.' : testing ? 'Preparing Node tests.' :
      safeOperation || 'Running the Workspace tool.', step, label);

    const rejected = invalidCalls.get(invalidKey);
    let result: ToolResult;
    if (rejected) {
      result = { ...rejected, error: rejected.error + ' The same call was already rejected. Correct the parameters before retrying.' };
    } else {
      const toolStart = performance.now();
      try {
        result = await registry.execute(name, args, signal, (detail) => {
          if (detail.startsWith('Waiting for')) opts.pauseTimeout();
          else if (detail.startsWith('Approved')) opts.resumeTimeout();
          opts.onEvent('tool_status', 'ToolRunning', detail, step, label);
        }, call.id);
      } finally {
        opts.onToolTime(Math.round(performance.now() - toolStart));
        opts.resumeTimeout();
      }
    }

    const parsedInput = 'json' in args ? (JSON.parse(args.json) as Record<string, unknown>) : undefined;
    const succeeded = operationSucceeded(result, name, parsedInput);
    if (command || process || testing || (mutation && !succeeded)) {
      const data = result.ok && isRecord(result.data) ? result.data : {
        status: !result.ok && result.code === 'invalid_arguments' ? 'validation_failed' : 'tool_failed',
        error: result.ok ? undefined : result.error, code: result.ok ? undefined : result.code,
      };
      const diagnostic = JSON.parse(JSON.stringify({ ...data, label: safeOperation || name, tool_call_id: call.id }, (_k, v) => scrubSecret(v, apiKey))) as Record<string, unknown>;
      const diagnosticKey = name + ':' + (key ?? invalidKey) + ':' + String(diagnostic.status);
      diagnostics.delete(diagnosticKey);
      diagnostics.set(diagnosticKey, diagnostic);
    }

    if (!result.ok && result.code === 'invalid_arguments') {
      if (!rejected) {
        invalidCalls.set(invalidKey, result);
        attemptedCorrection = true;
      }
      state.identicalInvalidCalls = state.lastInvalidKey === invalidKey ? state.identicalInvalidCalls + 1 : 1;
      state.lastInvalidKey = invalidKey;
      if (state.identicalInvalidCalls >= maxIdenticalInvalidCalls) repeatedInvalidInBatch = true;
    } else {
      state.lastInvalidKey = undefined;
      state.identicalInvalidCalls = 0;
    }

    const isReused = result.ok && isRecord(result.data) && result.data.reused === true;
    if (!isReused) {
      if (succeeded) {
        state.lastErrorKey = undefined;
        state.identicalErrors = 0;
      } else {
        const errKey = toolErrorKey(name, result);
        state.identicalErrors = state.lastErrorKey === errKey ? state.identicalErrors + 1 : 1;
        state.lastErrorKey = errKey;
      }
    }

    if (wireArgs === undefined) malformedNames.add(label);
    signal.throwIfAborted();
    if ((command || testing) && result.ok && isRecord(result.data) && result.data.reused) reusedInStep++;
    if (command && result.ok && isRecord(result.data) && !result.data.reused && result.data.projectCode) {
      for (const [readKey, entry] of reusable) {
        if (entry.name !== 'propose_changes' && entry.name !== 'write_file' && entry.name !== 'edit_file' && entry.name !== 'delete_file') {
          reusable.delete(readKey);
        }
      }
    }
    if (!result.ok && result.code === 'file_read_limit') {
      opts.onEvent('tool_failed', 'Thinking', result.error, step, label);
      if (!evidence.size) throw readingLimit;
      state.finishReason = readingLimit;
      break;
    }

    let content = JSON.stringify(result);
    let bytes = Buffer.byteLength(content);
    if (bytes > limits.resultBytes) {
      result = { ok: false, error: 'Tool output exceeded the limit. Use a narrower query or a smaller limit.' };
      content = JSON.stringify(result);
      bytes = Buffer.byteLength(content);
    }
    if (bytes > limits.resultBytes || state.resultsBytes + bytes > limits.totalResultBytes) {
      if (!evidence.size) throw outputLimit;
      state.finishReason = outputLimit;
      break;
    }
    state.resultsBytes += bytes;

    if (key !== undefined && result.ok && !(isRecord(result.data) && result.data.reused)) {
      const item = { name, data: result.data, callId: call.id };
      if (succeeded) {
        evidence.set(mutation || testing ? call.id : key, item);
        if (!testing && !command && !process) reusable.set(key, item);
      }
      if (succeeded || command || testing || process) {
        const data = isRecord(result.data) ? result.data : {};
        const observation = succeeded && mutation && data.status === 'applied' ? call.id + ':apply' :
          succeeded ? content : JSON.stringify([data.status, data.tests, data.exitCode,
            diagnosticText(data.error), diagnosticText(data.stdout), diagnosticText(data.stderr)]);
        seenResults.add(name + ':' + observation);
      }
    }

    const roleUpdate = role.onToolExecuted?.({ name, input: parsedInput, command, mutation, testing, result });
    if (roleUpdate?.finishReason) state.finishReason = roleUpdate.finishReason;

    if (mutation && result.ok && isRecord(result.data) && result.data.status === 'applied') {
      const changed = Array.isArray(result.data.files) ? result.data.files.map((path: string) => path.toLowerCase()) : [];
      for (const [readKey, entry] of reusable) {
        if (entry.name === 'propose_changes' || entry.name === 'write_file' || entry.name === 'edit_file') continue;
        if (entry.name !== 'read_file' || (isRecord(entry.data) && typeof entry.data.path === 'string' && changed.includes(entry.data.path.toLowerCase()))) {
          reusable.delete(readKey);
        }
      }
    }

    const resultType = result.ok && isRecord(result.data) && result.data.reused ? 'tool_reused' :
      succeeded && result.ok ? 'tool_completed' : 'tool_failed';
    const commandContext = safeOperation ? safeOperation + '\n' : '';
    const data = result.ok && isRecord(result.data) ? result.data : undefined;
    const outcome = testing ? data?.tests : data?.status;
    const observed = typeof outcome === 'string' &&
      ['applied', 'completed', 'running', 'starting', 'passed', 'failed', 'could_not_start', 'timeout',
        'cancelled', 'rejected', 'no tests found'].includes(outcome) ? outcome : result.ok ? 'completed' : 'failed';
    opts.onEvent(resultType, 'Thinking', commandContext + activityDetail(name, result, bytes) +
      (!result.ok && result.code === 'invalid_arguments' ? ' ' + args.detail : args.normalization), step, label,
      command || testing || mutation ? { callId: call.id, status: observed,
        ...(typeof data?.exitCode === 'number' && { exitCode: data.exitCode }) } : undefined);
    if (wireArgs !== undefined) replies.set(call.id, content);
    if (name === 'search_text' && result.ok && isRecord(result.data) && result.data.readLimitReached === true &&
        limits.readBytes < Number.MAX_SAFE_INTEGER) {
      state.finishReason = readingLimit;
      break;
    }
  }

  for (const call of wireCalls) {
    messages.push({
      role: 'tool',
      tool_call_id: call.id,
      content: replies.get(call.id) ?? '{"ok":false,"error":"No result was returned within the Workspace limits."}',
    });
  }
  let retryInstruction = '';
  if (malformedNames.size) {
    retryInstruction = 'The last response contained invalid JSON arguments for ' +
      [...malformedNames].join(', ') + '. Those calls did not run. Resend only the needed calls with valid JSON objects.';
  }
  let progressed = false;
  if (seenResults.size > resultsBeforeStep) {
    progressed = true;
    role.onProgressReset?.();
    state.invalidToolRounds = 0;
    state.reusedOnlyRounds = 0;
    state.roundsWithoutProgress = 0;
    if (!state.identicalErrors) state.lastErrorKey = undefined;
  } else if (attemptedCorrection) {
    role.onProgressReset?.();
    if (++state.invalidToolRounds >= 5) state.finishReason ??= noProgress;
    state.reusedOnlyRounds = 0;
    state.roundsWithoutProgress = 0;
  } else {
    const stalledCounted = !role.requireEvidenceForStall || evidence.size > 0;
    if (reusedInStep > 0 && reusedInStep === preparedCalls.length) state.reusedOnlyRounds++;
    else state.reusedOnlyRounds = 0;

    if (repeatedInvalidInBatch ||
        state.identicalErrors >= 3 ||
        (stalledCounted && state.reusedOnlyRounds >= 3) ||
        (stalledCounted && ++state.roundsWithoutProgress >= role.maxStalledRounds)) {
      state.finishReason ??= noProgress;
    } else if (!retryInstruction) {
      const hint = role.stalledHint?.({ reusedInStep, totalCalls: preparedCalls.length, roundsWithoutProgress: state.roundsWithoutProgress });
      if (hint) retryInstruction = hint;
    }
  }

  return { retryInstruction, progressed };
}
