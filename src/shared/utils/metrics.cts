/** Cumulative resource metrics for a single run, attempt, or entire chat session. */
export interface ChatMetrics {
  activeMs: number;
  llmMs: number;
  toolMs: number;
  requests: number;
  succeeded: number;
  errors: number;
  retries: number;
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  cachedTokens: number;
  hasTokenUsage: boolean;
  costUsd: number;
  hasCost: boolean;
  freeOnly: boolean;
  models: string[];
}

export interface HostSystemInfo {
  os: string;
  cpu: string;
  ramGiB: number;
}

export interface MetricsReportAttempt {
  prompt: string;
  at: number;
  mode: string;
  model: string;
  status: string;
  metrics?: ChatMetrics;
}

export function emptyMetrics(): ChatMetrics {
  return {
    activeMs: 0,
    llmMs: 0,
    toolMs: 0,
    requests: 0,
    succeeded: 0,
    errors: 0,
    retries: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    cachedTokens: 0,
    hasTokenUsage: false,
    costUsd: 0,
    hasCost: false,
    freeOnly: true,
    models: [],
  };
}

export function cloneMetrics(source: ChatMetrics): ChatMetrics {
  return { ...source, models: [...source.models] };
}

export function mergeMetrics(base: ChatMetrics, delta: ChatMetrics): ChatMetrics {
  const models = [...base.models];
  for (const model of delta.models) {
    if (!models.includes(model)) models.push(model);
  }
  const hasTokenUsage = base.hasTokenUsage || delta.hasTokenUsage;
  const hasCost = base.hasCost || delta.hasCost;
  const freeOnly = (base.requests === 0 ? true : base.freeOnly) && (delta.requests === 0 ? true : delta.freeOnly);
  return {
    activeMs: base.activeMs + delta.activeMs,
    llmMs: base.llmMs + delta.llmMs,
    toolMs: base.toolMs + delta.toolMs,
    requests: base.requests + delta.requests,
    succeeded: base.succeeded + delta.succeeded,
    errors: base.errors + delta.errors,
    retries: base.retries + delta.retries,
    inputTokens: base.inputTokens + delta.inputTokens,
    outputTokens: base.outputTokens + delta.outputTokens,
    totalTokens: base.totalTokens + delta.totalTokens,
    cachedTokens: base.cachedTokens + delta.cachedTokens,
    hasTokenUsage,
    costUsd: +(base.costUsd + delta.costUsd).toFixed(8),
    hasCost,
    freeOnly,
    models,
  };
}

export function formatDurationMs(ms: number): string {
  const safe = Math.max(0, Math.round(ms));
  if (safe < 1000) return `${safe} ms`;
  const totalSec = Math.round(safe / 100) / 10;
  if (totalSec < 60) return `${totalSec}s`;
  const mins = Math.floor(totalSec / 60);
  const remSec = Math.round(totalSec % 60);
  if (mins < 60) return `${mins}m ${remSec}s`;
  const hours = Math.floor(mins / 60);
  const remMin = mins % 60;
  return `${hours}h ${remMin}m`;
}

export function formatCostUsd(metrics: ChatMetrics): string {
  if (metrics.hasCost) return `$${metrics.costUsd.toFixed(metrics.costUsd > 0 && metrics.costUsd < 0.01 ? 4 : 2)}`;
  if (metrics.freeOnly && metrics.requests > 0) return '$0.00';
  return 'N/A';
}

export function formatTokenCount(value: number, available: boolean): string {
  return available ? value.toLocaleString('en-US') : 'N/A';
}

export function buildMetricsReport(input: {
  workspaceName: string;
  chatTitle: string;
  chatId: string;
  createdAt: number;
  updatedAt: number;
  version: string;
  host?: HostSystemInfo;
  metrics: ChatMetrics;
  attempts: MetricsReportAttempt[];
}): { text: string; json: string } {
  const { workspaceName, chatTitle, chatId, createdAt, updatedAt, version, host, metrics, attempts } = input;
  const sessionMs = Math.max(metrics.activeMs, Math.max(0, updatedAt - createdAt));
  const payload = {
    generatedAt: new Date().toISOString(),
    appVersion: version,
    workspace: workspaceName,
    chat: { id: chatId, title: chatTitle, createdAt: new Date(createdAt).toISOString(), updatedAt: new Date(updatedAt).toISOString() },
    host: host ?? null,
    summary: {
      sessionDurationMs: sessionMs,
      activeDevelopmentMs: metrics.activeMs,
      llmRequestMs: metrics.llmMs,
      toolExecutionMs: metrics.toolMs,
      requests: metrics.requests,
      succeeded: metrics.succeeded,
      errors: metrics.errors,
      retries: metrics.retries,
      inputTokens: metrics.hasTokenUsage ? metrics.inputTokens : null,
      outputTokens: metrics.hasTokenUsage ? metrics.outputTokens : null,
      totalTokens: metrics.hasTokenUsage ? metrics.totalTokens : null,
      cachedTokens: metrics.hasTokenUsage ? metrics.cachedTokens : null,
      costUsd: metrics.hasCost ? metrics.costUsd : (metrics.freeOnly && metrics.requests > 0 ? 0 : null),
      models: metrics.models,
    },
    attempts: attempts.map((a) => ({
      at: new Date(a.at).toISOString(),
      mode: a.mode,
      model: a.model,
      status: a.status,
      prompt: a.prompt.slice(0, 160),
      metrics: a.metrics ?? null,
    })),
  };

  const lines = [
    `# AI-Bava-Coder-2 Metrics Report`,
    `Date: ${payload.generatedAt}`,
    `Version: ${version}`,
    `Project: ${workspaceName}`,
    `Chat: ${chatTitle}`,
    ...(host ? [`System: ${host.os} | CPU: ${host.cpu} | RAM: ${host.ramGiB} GiB`] : []),
    `Models: ${metrics.models.length ? metrics.models.join(', ') : 'N/A'}`,
    '',
    `Session Duration: ${formatDurationMs(sessionMs)}`,
    `Active Development Time: ${formatDurationMs(metrics.activeMs)}`,
    `LLM Request Time: ${formatDurationMs(metrics.llmMs)}`,
    `Tool Execution Time: ${formatDurationMs(metrics.toolMs)}`,
    `Requests: ${metrics.requests} (ok: ${metrics.succeeded}, errors: ${metrics.errors}, retries: ${metrics.retries})`,
    `Input Tokens: ${formatTokenCount(metrics.inputTokens, metrics.hasTokenUsage)}`,
    `Output Tokens: ${formatTokenCount(metrics.outputTokens, metrics.hasTokenUsage)}`,
    `Total Tokens: ${formatTokenCount(metrics.totalTokens, metrics.hasTokenUsage)}`,
    `Cached Tokens: ${formatTokenCount(metrics.cachedTokens, metrics.hasTokenUsage)}`,
    `API Cost: ${formatCostUsd(metrics)}`,
  ];

  if (attempts.length) {
    lines.push('', '## Runs / Questions');
    for (const a of attempts) {
      const m = a.metrics;
      const tok = m ? formatTokenCount(m.totalTokens, m.hasTokenUsage) : 'N/A';
      const dur = m ? formatDurationMs(m.activeMs) : 'N/A';
      const label = a.prompt.replace(/\s+/g, ' ').trim().slice(0, 80) || '(empty)';
      lines.push(`- [${a.status}] ${label} — ${dur}, ${tok} tok (${a.model})`);
    }
  }
  return { text: lines.join('\n'), json: JSON.stringify(payload, null, 2) };
}
