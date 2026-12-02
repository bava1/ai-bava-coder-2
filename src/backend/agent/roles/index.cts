export {
  AgentCancelledResult,
  AgentPartialResult,
  baseInstruction,
  operationSucceeded,
  type AgentRole,
  type AgentRoleNoToolOutcome,
  type AgentRoleStreamFilter,
} from './role-contract.cjs';
export { createCodingRole } from './coding-role.cjs';
export { createInspectionRole } from './inspection-role.cjs';
export { isConsultation, taskRequirements } from './task-requirements.cjs';
