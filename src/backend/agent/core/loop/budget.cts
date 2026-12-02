import { cloneMetrics, emptyMetrics, type ChatMetrics } from '../../../../shared/utils/metrics.cjs';
import type { LlmUsageSnapshot } from '../../../providers/contract/llm-provider.cjs';
import { timeoutLimit } from '../errors.cjs';

export interface ExecutionTimer {
  signal: AbortSignal;
  activeElapsedMs(): number;
  pause(): void;
  resume(): void;
  dispose(): void;
}

export function createExecutionTimer(timeoutMs: number): ExecutionTimer {
  const started = performance.now();
  const timeoutController = new AbortController();
  let pausedMs = 0;
  let pauseStarted: number | undefined;
  let timeoutTimer: ReturnType<typeof setTimeout> | undefined;

  const activeElapsedMs = () => Math.max(0, (pauseStarted ?? performance.now()) - started - pausedMs);

  const arm = () => {
    if (timeoutTimer) clearTimeout(timeoutTimer);
    if (!Number.isFinite(timeoutMs) || timeoutMs > 2_147_483_647 || pauseStarted !== undefined || timeoutController.signal.aborted) return;
    const remaining = Math.max(0, timeoutMs - activeElapsedMs());
    timeoutTimer = setTimeout(() => timeoutController.abort(timeoutLimit), remaining);
    timeoutTimer.unref();
  };

  arm();
  return {
    signal: timeoutController.signal,
    activeElapsedMs,
    pause() {
      if (pauseStarted !== undefined) return;
      pauseStarted = performance.now();
      if (timeoutTimer) { clearTimeout(timeoutTimer); timeoutTimer = undefined; }
    },
    resume() {
      if (pauseStarted === undefined) return;
      pausedMs += performance.now() - pauseStarted;
      pauseStarted = undefined;
      arm();
    },
    dispose() {
      if (timeoutTimer) clearTimeout(timeoutTimer);
    },
  };
}

export function createMetricsTracker(model: string, isFreeModel?: boolean) {
  const metrics = emptyMetrics();
  metrics.freeOnly = isFreeModel === true;
  metrics.models = [model];

  return {
    metrics,
    recordUsage(snapshot: LlmUsageSnapshot) {
      const input = snapshot.inputTokens ?? 0;
      const output = snapshot.outputTokens ?? 0;
      const total = snapshot.totalTokens ?? (snapshot.inputTokens !== undefined || snapshot.outputTokens !== undefined ? input + output : 0);
      if (snapshot.inputTokens !== undefined || snapshot.outputTokens !== undefined || snapshot.totalTokens !== undefined) {
        metrics.hasTokenUsage = true;
        metrics.inputTokens += input;
        metrics.outputTokens += output;
        metrics.totalTokens += total;
      }
      if (snapshot.cachedTokens !== undefined) {
        metrics.hasTokenUsage = true;
        metrics.cachedTokens += snapshot.cachedTokens;
      }
      if (snapshot.costUsd !== undefined) {
        metrics.hasCost = true;
        metrics.costUsd = +(metrics.costUsd + snapshot.costUsd).toFixed(8);
      }
    },
    snapshot(activeMs: number): ChatMetrics {
      return { ...cloneMetrics(metrics), activeMs };
    },
  };
}
