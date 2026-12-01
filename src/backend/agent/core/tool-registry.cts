import { ChatError, isRecord } from '../../providers/contract/llm-provider.cjs';
import type { LlmToolDefinition } from '../../providers/contract/llm-provider.cjs';
import { toolReviewContext } from '../security/approval-manager.cjs';

export type ToolResult = { ok: true; data: unknown } | { ok: false; error: string; code?: string };

interface Tool {
  definition: LlmToolDefinition;
  normalize?(args: Record<string, unknown>, changes: string[]): void;
  validate?(args: Record<string, unknown>): string | undefined;
  argumentHint?(path: string, args: Record<string, unknown>): string;
  execute(argumentsJson: string, signal: AbortSignal, report: (detail: string) => void): Promise<unknown>;
}

type InvalidArguments = Extract<ToolResult, { ok: false }>;
type PreparedArguments = { detail: string; normalization: string } & ({ json: string } | { failure: InvalidArguments });

export function argumentType(value: unknown): string {
  return value === null ? 'null' : Array.isArray(value) ? 'array' : value === undefined ? 'missing' : typeof value;
}

// Model-supplied keys can themselves contain credentials. Only display names
// made of ordinary parameter words, including snake_case and camelCase.
const parameterWords = new Set(('arg args argument arguments background case cmd command concurrency content cwd directory ' +
  'description engine env executable extra file files filter flags folder force format framework input limit mode name node ' +
  'option options output path pattern program project query reason root run runner script shell start target test tests text ' +
  'timeout type value watch work working workspace ms').split(' '));

function safeParameterName(name: string): string {
  if (name.length <= 32 && /^[A-Za-z]+(?:_[A-Za-z]+)*$/.test(name) &&
      name.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase().split('_').every((word) => parameterWords.has(word))) {
    return JSON.stringify(name);
  }
  return '[redacted name]';
}

function schemaIssue(value: unknown, schema: Record<string, unknown>, path = ''): { path: string; message: string } | undefined {
  const field = path || 'arguments';
  const fail = (message: string, issuePath = path) => ({ path: issuePath, message });
  if (schema.type === 'object' && !isRecord(value)) return fail(field + ' must be an object.');
  if (schema.type === 'array' && !Array.isArray(value)) return fail(field + ' must be an array.');
  if (schema.type === 'string' && typeof value !== 'string') return fail(field + ' must be a string.');
  if (schema.type === 'boolean' && typeof value !== 'boolean') return fail(field + ' must be a boolean.');
  if (schema.type === 'integer' && (typeof value !== 'number' || !Number.isInteger(value) ||
      (typeof schema.minimum === 'number' && value < schema.minimum) ||
      (typeof schema.maximum === 'number' && value > schema.maximum))) {
    return fail(field + ' must be an integer' + (typeof schema.minimum === 'number' && typeof schema.maximum === 'number'
      ? ' from ' + schema.minimum + ' to ' + schema.maximum : '') + '.');
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return fail(field + ' must be ' + schema.enum.map((item) => JSON.stringify(item)).join(' or ') + '.');
  }
  if (typeof value === 'string' && ((typeof schema.minLength === 'number' && value.length < schema.minLength) ||
      (typeof schema.maxLength === 'number' && value.length > schema.maxLength))) {
    return fail(field + ' has an invalid length.' +
      (typeof schema.minLength === 'number' ? ' Minimum: ' + schema.minLength + '.' : '') +
      (typeof schema.maxLength === 'number' ? ' Maximum: ' + schema.maxLength + '.' : ''));
  }
  if (Array.isArray(value) && isRecord(schema.items)) {
    if ((typeof schema.minItems === 'number' && value.length < schema.minItems) ||
        (typeof schema.maxItems === 'number' && value.length > schema.maxItems)) {
      return fail(field + ' must contain ' + schema.minItems + '–' + schema.maxItems + ' items.');
    }
    for (const [index, item] of value.entries()) {
      const issue = schemaIssue(item, schema.items, field + '[' + index + ']');
      if (issue) return issue;
    }
  }
  if (isRecord(value) && isRecord(schema.properties)) {
    const properties = schema.properties;
    const unknown = Object.keys(value).filter((key) => !Object.hasOwn(properties, key));
    if (schema.additionalProperties === false && unknown.length) {
      const names = unknown.slice(0, 3).map((key) => safeParameterName(key) + ' (' + argumentType(value[key]) + ')');
      if (unknown.length > names.length) names.push((unknown.length - names.length) + ' more');
      return fail((path ? path + ': ' : '') + 'Unsupported parameter(s): ' + names.join(', ') + '. The schema does not allow these fields.');
    }
    const prefix = path ? path + '.' : '';
    if (Array.isArray(schema.required)) {
      const missing = schema.required.find((key) => typeof key === 'string' && !Object.hasOwn(value, key));
      if (missing) return fail('Missing required parameter ' + prefix + missing + '.', prefix + missing);
    }
    for (const [key, spec] of Object.entries(properties)) {
      if (!Object.hasOwn(value, key) || !isRecord(spec)) continue;
      const issue = schemaIssue(value[key], spec, prefix + key);
      if (issue) return issue;
    }
  }
  return undefined;
}

// Adapted from VS Bava Code's readStringAlias. Desktop rejects multiple names
// for the same parameter instead of picking one and discarding the others.
export function normalizeAlias(
  args: Record<string, unknown>, key: string, aliases: readonly string[], changes: string[], prefix = '',
): void {
  const supplied = [key, ...aliases].filter((name) => Object.hasOwn(args, name));
  if (supplied.length > 1) throw new ChatError(prefix + key + ' must be supplied under only one name.', 'invalid_arguments');
  const alias = supplied[0];
  if (alias && alias !== key) {
    args[key] = args[alias];
    delete args[alias];
    changes.push(prefix + alias + ' → ' + prefix + key);
  }
}

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  register(tool: Tool): void {
    const name = tool.definition.function.name;
    if (this.tools.has(name)) throw new Error('Duplicate Workspace tool: ' + name);
    this.tools.set(name, tool);
  }

  definitions(): LlmToolDefinition[] {
    return [...this.tools.values()].map((tool) => tool.definition);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  prepare(name: string, raw: string, source?: 'object' | 'null'): PreparedArguments {
    const tool = this.tools.get(name);
    if (!tool) return { detail: '', normalization: '', failure: { ok: false, error: 'Unknown Workspace tool.' } };
    const schema = tool.definition.function.parameters;
    const properties = isRecord(schema.properties) ? schema.properties : {};
    const fields = Object.keys(properties);
    const changes: string[] = source === 'object' ? ['serialized provider object'] : [];
    let format: string = source ?? (raw === '' ? 'empty or omitted' : 'JSON string');
    let shape = '';
    const normalization = () => changes.length ? ' Normalization: ' + changes.join(', ') + '.' : '';
    const detail = () => 'Arguments: ' + format + shape + '.' + (normalization() || ' Normalization: none.');
    const fail = (reason: string): PreparedArguments => ({
      detail: detail(), normalization: normalization(), failure: this.invalid(tool, reason),
    });
    let value: unknown;
    try {
      // The reference provider/parser treated an empty argument buffer as an empty object.
      value = raw.trim() === '' ? null : JSON.parse(raw);
      if (typeof value === 'string') {
        format += ' containing a string';
        value = value.trim() === '' ? null : JSON.parse(value);
        changes.push('unwrapped serialized arguments');
      }
    } catch {
      return fail('arguments must be a valid JSON object. Check quoting and escapes.');
    }
    if (value === null) {
      if (raw.trim()) format += source === 'null' ? '' : ' containing null';
      else if (raw) format = 'whitespace';
      value = {};
      changes.push('empty arguments → {}');
    } else if (!source) format += ' → ' + argumentType(value);
    if (!isRecord(value)) return fail('arguments must be a JSON object.');
    const record = value;
    const describeShape = () => {
      const keys = Object.keys(record);
      const known = fields.filter((key) => Object.hasOwn(record, key)).map((key) => key + ': ' + argumentType(record[key]));
      const unknown = keys.filter((key) => !Object.hasOwn(properties, key));
      if (unknown.length) known.push(unknown.length + ' unsupported field(s)');
      return known.length ? ' (' + known.join(', ') + ')' : ' (empty object)';
    };
    shape = describeShape();
    try {
      tool.normalize?.(record, changes);
    } catch (error) {
      if (error instanceof ChatError && error.code === 'invalid_arguments') return fail(error.message);
      throw error;
    }
    shape = describeShape();
    const issue = schemaIssue(record, schema);
    if (issue) return fail(issue.message + (tool.argumentHint?.(issue.path, record) ?? ''));
    const validation = tool.validate?.(record);
    if (validation) return fail(validation);
    return { json: JSON.stringify(record), detail: detail(), normalization: normalization() };
  }

  private invalid(tool: Tool, reason: string): InvalidArguments {
    const { name, parameters } = tool.definition.function;
    const properties = isRecord(parameters.properties) ? parameters.properties : {};
    const fields = Object.entries(properties).map(([key, spec]) => {
      const optional = !Array.isArray(parameters.required) || !parameters.required.includes(key);
      const expected = isRecord(spec) && Array.isArray(spec.enum) ? spec.enum.map((item) => JSON.stringify(item)).join(' or ') :
        isRecord(spec) && typeof spec.type === 'string' ? spec.type : 'value';
      return key + (optional ? '?' : '') + ': ' + expected;
    });
    return { ok: false, code: 'invalid_arguments', error: name + ': ' + reason +
      ' Expected ' + (fields.length ? '{ ' + fields.join(', ') + ' } (? means optional).' : '{}.') };
  }

  async execute(name: string, args: string | PreparedArguments, signal: AbortSignal, report: (detail: string) => void = () => {},
    callId?: string): Promise<ToolResult> {
    signal.throwIfAborted();
    const prepared = typeof args === 'string' ? this.prepare(name, args) : args;
    if ('failure' in prepared) return prepared.failure;
    const tool = this.tools.get(name);
    if (!tool) return { ok: false, error: 'Unknown Workspace tool.' };
    try {
      const execute = () => tool.execute(prepared.json, signal, report);
      const data = await (callId ? toolReviewContext.run(callId, execute) : execute());
      signal.throwIfAborted();
      return { ok: true, data };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof ChatError && error.code === 'invalid_arguments') return this.invalid(tool, error.message);
      return error instanceof ChatError
        ? { ok: false, error: name + ': ' + error.message, ...(error.code && { code: error.code }) }
        : { ok: false, error: 'The Workspace tool could not complete.' };
    }
  }
}
