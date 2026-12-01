import { ChatError } from '../../../../shared/utils/errors.cjs';
import { maxEventLength } from '../../contract/provider-errors.cjs';

/** Reads Server-Sent Events from a streaming HTTP body and yields each event's data payload. */
export async function* readEvents(body: ReadableStream<Uint8Array>, providerName: string): AsyncGenerator<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '';
  let data = '';
  try {
    while (true) {
      const { value, done } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      if (done && buffer) buffer += '\n';
      const lines = buffer.split(/\r\n|\n|\r(?!$)/);
      buffer = lines.pop() ?? '';
      for (const line of lines) {
        if (line === '') {
          if (data.trim()) yield data.slice(0, -1);
          data = '';
        } else if (line.startsWith('data:') || line === 'data') {
          data += line.slice(5).replace(/^ /, '') + '\n';
        }
        if (data.length > maxEventLength) throw new ChatError(`The ${providerName} stream sent an oversized event.`);
      }
      if (buffer.length > maxEventLength) throw new ChatError(`The ${providerName} stream sent an oversized event.`);
      if (done) {
        if (data.trim()) yield data.slice(0, -1);
        break;
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
