export { isRecord } from './guards.cjs';

export class ChatError extends Error {
  constructor(message: string, readonly code?: string) {
    super(message);
  }
}
