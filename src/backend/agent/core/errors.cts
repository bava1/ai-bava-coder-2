import { ChatError } from '../../providers/contract/llm-provider.cjs';

export const stepLimit = new ChatError('Agent stopped: step limit reached.', 'step_limit');
export const callLimit = new ChatError('Agent stopped: tool call limit reached.', 'tool_limit');
export const outputLimit = new ChatError('Agent stopped: output budget reached.', 'result_limit');
export const contextLimit = new ChatError(
  'The current task and selected attachment parts do not fit the model context budget. Shorten the task, select fewer attachment parts or choose a model with a larger context.',
  'context_limit',
);
export const readingLimit = new ChatError('Agent stopped: file reading limit reached.', 'file_read_limit');
export const timeoutLimit = new ChatError('Agent stopped: execution timed out.', 'execution_timeout');
export const noProgress = new ChatError('Agent stopped: repeated tool calls made no progress.', 'no_progress');
export const maxIdenticalInvalidCalls = 3;
