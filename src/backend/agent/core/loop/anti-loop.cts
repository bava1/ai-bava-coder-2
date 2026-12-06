import { isRecord } from '../../../providers/contract/llm-provider.cjs';
import { diagnosticText } from '../evidence/diagnostics.cjs';
import type { ToolResult } from '../tool-registry.cjs';

const trivialLinePattern = /^[-=*_`~#|.\s]+$/;
const statusLinePattern = /^(?:TASK_BLOCKED|TASK_INCOMPLETE|Error:|Failed:)/i;

/**
 * Detects repetitive text loops inside a single model response (both line-based
 * and continuous tail repetitions) and returns a deduplicated prefix when found.
 */
export function detectIntraResponseLoop(text: string): { looped: boolean; cleanText: string } {
  if (text.length < 48) return { looped: false, cleanText: text };

  const lines = text.split(/\r?\n/);
  let prev = '';
  let streak = 0;
  let repeatStartIndex = -1;

  for (let i = 0; i < lines.length; i++) {
    const normalized = lines[i]!.trim();
    if (normalized.length < 16 || trivialLinePattern.test(normalized)) {
      prev = '';
      streak = 0;
      continue;
    }
    if (normalized === prev) {
      streak++;
      const threshold = statusLinePattern.test(normalized) || normalized.length >= 24 ? 3 : 4;
      if (streak >= threshold) {
        return {
          looped: true,
          cleanText: lines.slice(0, repeatStartIndex + 1).join('\n').trim(),
        };
      }
    } else {
      prev = normalized;
      streak = 1;
      repeatStartIndex = i;
    }
  }

  const maxUnit = Math.min(300, Math.floor(text.length / 3));
  for (let len = 32; len <= maxUnit; len++) {
    const unit = text.slice(-len);
    if (unit.trim().length < 24 || trivialLinePattern.test(unit.trim())) continue;
    if (text.endsWith(unit.repeat(3))) {
      return {
        looped: true,
        cleanText: text.slice(0, text.length - len * 2).trim(),
      };
    }
  }

  return { looped: false, cleanText: text };
}

/** Normalizes a text response for cross-turn repetition comparison. */
export function normalizeResponseText(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Builds a stable fingerprint for a failed tool call so repeated identical errors can be stopped. */
export function toolErrorKey(name: string, result: ToolResult): string {
  if (!result.ok) {
    return `${name}:err:${result.code ?? ''}:${diagnosticText(result.error).slice(0, 200)}`;
  }
  const data = isRecord(result.data) ? result.data : {};
  return `${name}:fail:${JSON.stringify([
    data.status,
    data.tests,
    data.exitCode,
    diagnosticText(data.error).slice(0, 200),
    diagnosticText(data.stderr).slice(0, 200),
  ])}`;
}
