import type { AgentEvent, AgentEventType, ExecutionLimits } from '../../../../shared/types/agent/index.cjs';
import { ChatError, isRecord } from '../../../providers/contract/llm-provider.cjs';
import type { AgentMessage, AgentProvider, LlmToolDefinition } from '../../../providers/contract/llm-provider.cjs';
import { AgentPartialResult, type AgentRole } from '../../roles/index.cjs';
import { contextLimit, timeoutLimit } from '../errors.cjs';
import { contextBytes, type AgentTask, type Evidence } from '../types.cjs';

export async function runFinalSummary<Model extends string>(opts: {
  provider: AgentProvider<Model>;
  task: AgentTask<Model>;
  role: AgentRole;
  limits: ExecutionLimits;
  reason: ChatError;
  step: number;
  signal: AbortSignal;
  timeoutAborted: boolean;
  evidence: Map<string, Evidence>;
  diagnostics: Map<string, Record<string, unknown>>;
  definitions: LlmToolDefinition[];
  localSummary: () => string;
  onStep: () => void;
  onEvent: (type: AgentEventType, state: AgentEvent['state'], detail: string, step?: number) => void;
  onLlmRequest: () => void;
  onLlmSuccess: () => void;
  onLlmError: () => void;
  onLlmTime: (ms: number) => void;
  onUsage: Parameters<AgentProvider<Model>['streamTools']>[0]['onUsage'];
}): Promise<never> {
  const {
    provider, task, role, limits, reason, step, signal, timeoutAborted,
    evidence, diagnostics, definitions, localSummary,
  } = opts;

  let summary = '';
  try {
    const original = task.input?.content;
    const reportTask = Array.isArray(original)
      ? original.filter((part) => part.type === 'text').map((part) => part.text).join('\n')
      : task.prompt;
    const summaryPrompt = role.summarySystemPrompt?.() ??
      'Write a concise final summary based only on the verified JSON evidence below. Mention any skipped or failed operations. Do not claim unread files or unverified behavior.';
    const operationalEvidence = [...diagnostics.values()].slice(-10).map((entry) => {
      const { stdout, stderr, ...rest } = entry;
      void stdout;
      void stderr;
      return {
        ...rest,
        ...(typeof stdout === 'string' && { stdout: stdout.slice(0, 600) }),
        ...(typeof stderr === 'string' && { stderr: stderr.slice(0, 600) }),
      };
    });
    const availableDuringRun = definitions.map(({ function: tool }) =>
      ({ name: tool.name, description: tool.description }));
    const collected = [...evidence.values()].map(({ name, data }) => ({ tool: name, data }));
    const makeRequest = () => ({ task: reportTask, stoppedBecause: reason.message, availableDuringRun, operationalEvidence, evidence: collected });
    const finalMessages: AgentMessage[] = [
      { role: 'system', content: summaryPrompt },
      { role: 'user', content: JSON.stringify(makeRequest()) },
    ];
    while (collected.length && contextBytes({ messages: finalMessages, tools: [] }) > limits.contextBytes) {
      finalMessages[1] = { role: 'user', content: JSON.stringify(makeRequest()) };
      if (contextBytes({ messages: finalMessages, tools: [] }) > limits.contextBytes) collected.shift();
    }
    finalMessages[1] = { role: 'user', content: JSON.stringify(makeRequest()) };
    if ((!collected.length && !operationalEvidence.length) ||
        contextBytes({ messages: finalMessages, tools: [] }) > limits.contextBytes) throw contextLimit;
    opts.onStep();
    opts.onEvent('llm_request_started', 'Thinking', 'Summarizing collected evidence. ' + reason.message, step);
    opts.onLlmRequest();
    const finalLlmStart = performance.now();
    const final = provider.streamTools({
      apiKey: task.apiKey, model: task.model, messages: finalMessages, signal, tools: [], requireComplete: true,
      onUsage: opts.onUsage,
    });
    try {
      let item = await final.next();
      while (!item.done) {
        signal.throwIfAborted();
        summary += item.value;
        item = await final.next();
      }
      if (item.value.length) summary = '';
      opts.onLlmSuccess();
    } catch (finalErr) {
      opts.onLlmError();
      throw finalErr;
    } finally {
      opts.onLlmTime(Math.round(performance.now() - finalLlmStart));
      await final.return([]);
    }
  } catch {
    summary = '';
  }
  task.signal.throwIfAborted();
  throw new AgentPartialResult(
    timeoutAborted ? timeoutLimit.message : reason.message,
    [summary.trim(), (!summary.trim() || diagnostics.size) ? localSummary() : ''].filter(Boolean).join('\n\n'),
    role.partialCode ? role.partialCode(reason.code) : reason.code,
  );
}
