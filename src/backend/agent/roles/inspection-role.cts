import { ChatError } from '../../providers/contract/llm-provider.cjs';
import { baseInstruction, type AgentRole } from './role-contract.cjs';

const inspectionInstructions =
  'This run is read-only. Begin with a directory listing or a targeted search. Narrow the investigation by reading the files that answer the task. ' +
  'Reuse earlier tool results and avoid repeating the same call. Once there is enough evidence, answer directly without calling more tools. ' +
  'If findings are incomplete, say what was blocked or omitted.';

export function createInspectionRole(): AgentRole {
  let requestedEvidence = false;
  return {
    id: 'inspect',
    startDetail: 'Read-only Workspace inspection started.',
    completionDetail: 'Workspace inspection completed.',
    cancelledDetail: 'Workspace inspection stopped.',
    failedMessage: 'Workspace inspection could not complete.',
    requireComplete: false,
    retryMalformedStream: false,
    reserveTimeForSummary: false,
    maxStalledRounds: 2,
    requireEvidenceForStall: true,
    systemPrompt(workspaceAvailable) {
      return baseInstruction + inspectionInstructions +
        (!workspaceAvailable ? ' No Workspace is open. Answer a question normally. If tools are needed, mark TASK_BLOCKED and ask the user to open a Workspace folder.' : '');
    },
    onNoToolCalls({ text, evidenceCount, step, maxSteps }) {
      if (text.trim() && evidenceCount > 0) {
        return { action: 'complete', answer: text };
      }
      if (!requestedEvidence && step < maxSteps) {
        requestedEvidence = true;
        return {
          action: 'retry',
          userMessage: 'First obtain evidence using the read-only Workspace tools, then answer the original task.',
        };
      }
      return {
        action: 'fail',
        error: new ChatError('The model did not obtain Workspace evidence. Try a more specific inspection request.'),
      };
    },
  };
}
