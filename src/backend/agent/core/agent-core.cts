import { ChatError } from '../../providers/contract/llm-provider.cjs';
import type { AgentMessage, AgentProvider, LlmMessage, LlmToolCall } from '../../providers/contract/llm-provider.cjs';
import { workspaceText } from '../execution/workspace-tools.cjs';
import { defaultAgentSettings, executionLimits } from '../execution/execution-settings.cjs';
import type { AgentEvent, AgentEventType, AgentUsage } from '../../../shared/types/agent/index.cjs';
import { compactContext } from './context-compaction.cjs';
import {
  AgentCancelledResult,
  AgentPartialResult,
  createCodingRole,
  createInspectionRole,
  taskRequirements,
  type AgentRole,
} from '../roles/index.cjs';
import { callLimit, contextLimit, noProgress, outputLimit, stepLimit, timeoutLimit } from './errors.cjs';
import { diagnosticText } from './evidence/diagnostics.cjs';
import { evidenceSummary } from './finalization/evidence-summary.cjs';
import { runFinalSummary } from './finalization/final-report.cjs';
import { createExecutionTimer, createMetricsTracker } from './loop/budget.cjs';
import { detectIntraResponseLoop, normalizeResponseText } from './loop/anti-loop.cjs';
import { dispatchToolCalls, type ToolDispatchState } from './tools/tool-dispatcher.cjs';
import type { ToolResult } from './tool-registry.cjs';
import { contextBytes, type AgentTask, type Evidence } from './types.cjs';

export { AgentCancelledResult, AgentPartialResult, createCodingRole, createInspectionRole, taskRequirements };
export type { AgentEvent, AgentEventType, AgentRole, AgentUsage };

export const agentLimits = executionLimits(defaultAgentSettings());

export class AgentCore<Model extends string> {
  constructor(private readonly provider: AgentProvider<Model>, private readonly defaults = agentLimits) {}

  async run(task: AgentTask<Model>): Promise<string> {
    const limits = { ...(task.limits ?? this.defaults) };
    const timer = createExecutionTimer(limits.timeoutMs);
    const signal = AbortSignal.any([timer.signal, task.signal]);
    const tracker = createMetricsTracker(task.model, task.isFreeModel);
    let stepsUsed = 0;
    let readBytes = 0;
    let currentState: AgentEvent['state'] = 'Thinking';

    const dispatchState: ToolDispatchState = {
      callsUsed: 0,
      resultsBytes: 0,
      lastInvalidKey: undefined,
      identicalInvalidCalls: 0,
      invalidToolRounds: 0,
      lastErrorKey: undefined,
      identicalErrors: 0,
      reusedOnlyRounds: 0,
      roundsWithoutProgress: 0,
      finishReason: undefined,
    };

    const event = (
      type: AgentEventType, state: AgentEvent['state'], detail: string, step?: number, tool?: string, operation?: AgentEvent['operation'],
    ): void => {
      currentState = state;
      let safeDetail: string;
      try { safeDetail = workspaceText(Buffer.from(detail)).slice(0, 1300); }
      catch { safeDetail = 'Details withheld because they may contain sensitive data.'; }
      const unlimited = limits.profile === 'unlimited';
      const activeMs = Math.floor(timer.activeElapsedMs());
      task.onEvent({
        id: task.id, time: Date.now(), type, state, detail: safeDetail, step, tool, ...(operation && { operation }),
        usage: {
          profile: limits.profile,
          steps: stepsUsed,
          maxSteps: !unlimited && Number.isFinite(limits.steps) ? limits.steps : 0,
          calls: dispatchState.callsUsed,
          maxCalls: !unlimited && Number.isFinite(limits.calls) ? limits.calls : 0,
          elapsedMs: activeMs,
          timeoutMs: !unlimited && Number.isFinite(limits.timeoutMs) ? limits.timeoutMs : 0,
          readBytes,
          maxReadBytes: !unlimited && Number.isFinite(limits.readBytes) ? limits.readBytes : 0,
          metrics: tracker.snapshot(activeMs),
        },
      });
    };

    let tools: Awaited<ReturnType<AgentTask<Model>['openTools']>> | undefined;
    const evidence = new Map<string, Evidence>();
    const diagnostics = new Map<string, Record<string, unknown>>();
    const role = task.role ?? (task.codingInstructions ? createCodingRole(task.prompt, task.codingInstructions) : createInspectionRole());
    const localSummary = () => {
      const remaining = role.remainingWork?.() ?? [];
      return [
        evidenceSummary(evidence.values(), diagnostics.values()),
        ...(remaining.length ? ['', '**Remaining work**', ...remaining.map((item) => '- ' + diagnosticText(item))] : []),
      ].join('\n');
    };
    const reusable = new Map<string, Evidence>();
    const invalidCalls = new Map<string, Extract<ToolResult, { ok: false }>>();
    const seenResults = new Set<string>();
    const workspaceAvailable = task.workspaceAvailable !== false;
    let streamRecoveries = 0;
    let retryInstruction = '';
    let lastNormalizedText = '';
    let repeatedTextRounds = 0;
    const pulse = setInterval(() => event('agent_usage', currentState, ''), 1000);
    pulse.unref();

    event('agent_started', 'Thinking', role.startDetail);
    try {
      signal.throwIfAborted();
      tools = await task.openTools(signal, (bytes) => { readBytes += bytes; });
      const systemMessage: LlmMessage = { role: 'system', content: role.systemPrompt(workspaceAvailable) };
      let taskIdx = 1 + (task.context?.length ?? 0);
      const taskInput = task.input ?? { role: 'user', content: task.prompt } as const;
      let messages: AgentMessage[] = [systemMessage, ...(task.context ?? []), taskInput];
      const definitions = tools.registry.definitions();

      for (let step = 1; step <= limits.steps; step++) {
        signal.throwIfAborted();
        let requestMessages = retryInstruction
          ? [{ ...messages[0]!, content: String(messages[0]!.content) + ' ' + retryInstruction }, ...messages.slice(1)]
          : messages;
        if (contextBytes({ messages: requestMessages, tools: definitions }) > limits.contextBytes) {
          const retryBytes = retryInstruction ? Buffer.byteLength(retryInstruction) + 1 : 0;
          const compacted = compactContext(messages, definitions, Math.max(0, limits.contextBytes - retryBytes), contextBytes, taskIdx);
          if (compacted.compacted) {
            messages = compacted.messages;
            requestMessages = retryInstruction
              ? [{ ...messages[0]!, content: String(messages[0]!.content) + ' ' + retryInstruction }, ...messages.slice(1)]
              : messages;
            taskIdx = compacted.taskIndex;
            event('tool_reused', 'Thinking',
              `Compacted earlier context (${Math.ceil(compacted.beforeBytes / 1024)} KB -> ${Math.ceil(compacted.afterBytes / 1024)} KB) to stay within budget.`,
              step);
          } else {
            if (!evidence.size && !diagnostics.size) throw contextLimit;
            dispatchState.finishReason ??= contextLimit;
          }
        }
        if (dispatchState.finishReason && !evidence.size && !diagnostics.size) {
          const partialNoEvidence = role.canSkipNoEvidence?.(dispatchState.finishReason);
          if (partialNoEvidence) throw new AgentPartialResult(partialNoEvidence.message, localSummary(), partialNoEvidence.code);
          throw dispatchState.finishReason;
        }
        const reserveExplanation = role.reserveTimeForSummary && stepsUsed > 0 && Number.isFinite(limits.timeoutMs) &&
          limits.timeoutMs <= 2_147_483_647 && limits.timeoutMs - timer.activeElapsedMs() <= 12_000;
        if ((evidence.size || diagnostics.size) && (dispatchState.finishReason || step === limits.steps || reserveExplanation)) {
          const reason = dispatchState.finishReason ?? (step === limits.steps ? stepLimit :
            new ChatError('Agent reserved the remaining time to report verified progress.', 'execution_timeout'));
          await runFinalSummary({
            provider: this.provider, task, role, limits, reason, step, signal,
            timeoutAborted: timer.signal.aborted, evidence, diagnostics, definitions, localSummary,
            onStep: () => { stepsUsed++; },
            onEvent: (t, s, d, st) => event(t, s, d, st),
            onLlmRequest: () => { tracker.metrics.requests++; },
            onLlmSuccess: () => { tracker.metrics.succeeded++; },
            onLlmError: () => { tracker.metrics.errors++; },
            onLlmTime: (ms) => { tracker.metrics.llmMs += ms; },
            onUsage: tracker.recordUsage,
          });
        }

        stepsUsed++;
        event('llm_request_started', 'Thinking', 'AI request started.', step);
        let streamedAnswer = false;
        const streamFilter = role.createStreamFilter?.(task.onDelta, workspaceAvailable);
        const flushLiveChunk = (chunk: string) => {
          if (streamFilter) {
            if (streamFilter.push(chunk)) streamedAnswer = true;
          } else {
            task.onDelta(chunk);
            streamedAnswer = true;
          }
        };
        tracker.metrics.requests++;
        const llmStart = performance.now();
        const streamAbort = new AbortController();
        const requestSignal = AbortSignal.any([signal, streamAbort.signal]);
        const stream = this.provider.streamTools({
          apiKey: task.apiKey, model: task.model, messages: requestMessages, signal: requestSignal, tools: definitions, requireComplete: role.requireComplete,
          onUsage: tracker.recordUsage,
          onProgress: ({ toolName, argumentChars, statusText, retry }) => {
            if (retry) tracker.metrics.retries++;
            if (statusText) {
              event('llm_request_started', 'Thinking', statusText, step);
              return;
            }
            if (!argumentChars) return;
            const kb = (argumentChars / 1024).toFixed(1);
            event('agent_responding', 'Responding',
              toolName ? `Generating ${toolName} (${kb} KB)...` : `Generating tool call (${kb} KB)...`, step, toolName);
          },
        });
        let text = '';
        let calls: LlmToolCall[] = [];
        let loopAbortedStream = false;
        try {
          let item = await stream.next();
          while (!item.done) {
            signal.throwIfAborted();
            if (!text) event('agent_responding', 'Responding', 'Receiving the model response.', step);
            text += item.value;
            const intraLoop = detectIntraResponseLoop(text);
            if (intraLoop.looped) {
              text = intraLoop.cleanText;
              loopAbortedStream = true;
              streamAbort.abort(noProgress);
              break;
            }
            flushLiveChunk(item.value);
            item = await stream.next();
          }
          if (!loopAbortedStream && item.done) calls = item.value;
          tracker.metrics.succeeded++;
          streamRecoveries = 0;
          retryInstruction = '';
        } catch (error) {
          if (loopAbortedStream || (streamAbort.signal.aborted && !signal.aborted)) {
            loopAbortedStream = true;
            calls = [];
            tracker.metrics.succeeded++;
          } else {
            tracker.metrics.errors++;
            const malformed = error instanceof ChatError && ['provider_tool_call', 'provider_output_limit'].includes(error.code ?? '');
            const interrupted = error instanceof ChatError && error.code === 'provider_stream_interrupted';
            if (!signal.aborted && (malformed || interrupted) && (role.retryMalformedStream || !text) && streamRecoveries < 6 && step < limits.steps) {
              streamRecoveries++;
              if (role.retryMalformedStream) event('tool_failed', 'Thinking', error.message + ' Retrying the model response (' + streamRecoveries + '/6).', step);
              retryInstruction = error.message +
                ' No tool from that response ran. Continue from the last completed results. Send a complete response and use smaller edit batches if needed.';
              continue;
            }
            throw error;
          }
        } finally {
          tracker.metrics.llmMs += Math.round(performance.now() - llmStart);
          await stream.return([]);
        }

        if (!calls.length) {
          const outcome = role.onNoToolCalls({
            text, evidenceCount: evidence.size, step, maxSteps: limits.steps, workspaceAvailable, localSummary,
          });
          if (outcome.action === 'complete' && !loopAbortedStream) {
            const finalAnswer = outcome.answer ?? text;
            if (!streamedAnswer && finalAnswer) task.onDelta(finalAnswer);
            event('agent_completed', 'Completed', role.completionDetail, step);
            return finalAnswer;
          }
          if (streamedAnswer) task.onDraftRejected?.(text);
          if (outcome.action === 'partial' && outcome.partial) {
            const summaryText = outcome.answer ? outcome.answer + '\n\n' + localSummary() : localSummary();
            throw new AgentPartialResult(outcome.partial.message, summaryText, outcome.partial.code);
          }
          if (loopAbortedStream || outcome.action === 'stop_no_progress') {
            if (!evidence.size && !diagnostics.size) {
              const partialNoEvidence = role.canSkipNoEvidence?.(noProgress);
              if (partialNoEvidence) throw new AgentPartialResult(partialNoEvidence.message, localSummary(), partialNoEvidence.code);
              throw noProgress;
            }
            dispatchState.finishReason ??= noProgress;
            continue;
          }
          if (outcome.action === 'fail') {
            throw outcome.error ?? new ChatError(role.failedMessage);
          }
          const normalized = normalizeResponseText(text);
          if (normalized && normalized === lastNormalizedText) {
            if (++repeatedTextRounds >= 2) {
              if (!evidence.size && !diagnostics.size) {
                const partialNoEvidence = role.canSkipNoEvidence?.(noProgress);
                if (partialNoEvidence) throw new AgentPartialResult(partialNoEvidence.message, localSummary(), partialNoEvidence.code);
                throw noProgress;
              }
              dispatchState.finishReason ??= noProgress;
              continue;
            }
          } else {
            lastNormalizedText = normalized;
            repeatedTextRounds = 0;
          }
          messages.push({ role: 'assistant', content: text });
          messages.push({ role: 'user', content: outcome.userMessage ?? 'Continue.' });
          continue;
        }

        const dispatched = await dispatchToolCalls({
          calls, text, step, limits, signal, apiKey: task.apiKey, registry: tools.registry, role, messages,
          evidence, diagnostics, reusable, invalidCalls, seenResults, state: dispatchState,
          pauseTimeout: () => timer.pause(),
          resumeTimeout: () => timer.resume(),
          onToolTime: (ms) => { tracker.metrics.toolMs += ms; },
          onEvent: event,
        });
        if (dispatched.progressed) {
          lastNormalizedText = '';
          repeatedTextRounds = 0;
        }
        retryInstruction = dispatched.retryInstruction;
      }
      throw stepLimit;
    } catch (error) {
      if (task.signal.aborted) {
        event('agent_cancelled', 'Cancelled', role.cancelledDetail);
        if (evidence.size || diagnostics.size) throw new AgentCancelledResult(localSummary());
        task.signal.throwIfAborted();
      }
      const failure = error instanceof AgentPartialResult ? error :
        timer.signal.aborted ? timeoutLimit :
        error instanceof ChatError ? error : new ChatError(role.failedMessage);
      event('agent_failed', 'Failed', failure.message);
      const isBudgetLimit = failure === stepLimit || failure === callLimit ||
        failure === timeoutLimit || failure === contextLimit || failure === outputLimit;
      const wrapped = role.wrapFailure?.(failure, evidence.size > 0, isBudgetLimit);
      if (wrapped) {
        throw new AgentPartialResult(wrapped.message, localSummary(), wrapped.code);
      }
      if ((evidence.size || diagnostics.size) && !(failure instanceof AgentPartialResult)) {
        throw new AgentPartialResult(failure.message, localSummary(), failure.code);
      }
      throw failure;
    } finally {
      timer.dispose();
      clearInterval(pulse);
      tools?.close();
      try { task.onMetrics?.(tracker.snapshot(Math.floor(timer.activeElapsedMs()))); } catch { /* ignore */ }
    }
  }
}
