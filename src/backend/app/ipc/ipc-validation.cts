import type { ChatRequest, ChatSettings } from '../../../shared/contracts/desktop-api.cjs';
import { isRecord } from '../../providers/contract/llm-provider.cjs';
import { isAiModel } from '../../providers/index.cjs';
import { chatRequestBytes, localDraftBytes } from '../../chat/chat-data.cjs';
import { ChatError } from '../../providers/contract/llm-provider.cjs';

export function parseChatSettings(value: unknown): ChatSettings {
  if (!isRecord(value) || (value.mode !== 'demo' && value.mode !== 'ai' && value.mode !== 'coding') || !isAiModel(value.model)) {
    throw new Error('Invalid chat settings.');
  }
  return { mode: value.mode, model: value.model };
}

export function parseRequestId(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value)) {
    throw new Error('Invalid chat request ID.');
  }
  return value;
}

export function parseChatRequest(value: unknown): ChatRequest {
  if (!isRecord(value) ||
      (value.inspectWorkspace !== undefined && typeof value.inspectWorkspace !== 'boolean') ||
      (value.codingWorkspace !== undefined && typeof value.codingWorkspace !== 'boolean') ||
      (value.inspectWorkspace === true && value.codingWorkspace === true)) {
    throw new Error('Invalid chat message.');
  }
  const request: ChatRequest = { id: parseRequestId(value.id), content: parseChatContent(value.content) };
  if (value.inspectWorkspace !== undefined) request.inspectWorkspace = value.inspectWorkspace;
  if (value.codingWorkspace !== undefined) request.codingWorkspace = value.codingWorkspace;
  return request;
}

export function parseChatContent(value: unknown, allowBlank = false): string {
  if (typeof value !== 'string' || value.length > localDraftBytes || value.includes('\0') || (!allowBlank && !value.trim())) {
    throw new ChatError('Invalid chat message.');
  }
  if (Buffer.byteLength(value) > chatRequestBytes) {
    throw new ChatError('Invalid chat message. It exceeds the 128 KiB request limit. Use an attachment and select a part.');
  }
  return value;
}

export function validateDesktopIpc(
  event: { sender: object; senderFrame: { parent: object | null; url: string } | null },
  contents: object,
  pageUrl: string,
  args: unknown[],
  expected: number,
): void {
  const frame = event.senderFrame;
  if (event.sender !== contents || !frame || frame.parent !== null ||
      frame.url !== pageUrl || args.length !== expected) {
    throw new Error('Invalid desktop IPC request.');
  }
}
