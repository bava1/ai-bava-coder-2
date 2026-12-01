import { randomUUID } from 'node:crypto';
import { open } from 'node:fs/promises';
import { basename, extname, isAbsolute, join } from 'node:path';
import { Worker } from 'node:worker_threads';
import { ChatError } from '../providers/contract/llm-provider.cjs';
import type { StoredAttachment } from './chat-data.cjs';

const images: Readonly<Record<string, string>> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp' };
export const imageExtensions = Object.keys(images).map((extension) => extension.slice(1));
const textual = new Set('txt md markdown log js ts jsx tsx mjs cjs mts cts py html htm css scss sql cs java ps1 psm1 psd1 json jsonl csv tsv xml yaml yml toml ini cfg conf sh bash zsh bat cmd rb rs go cpp c h hpp php swift kt kts vue svelte r lua graphql dockerfile'.split(' '));
export const maxImageBytes = 4 * 1024 * 1024;
export const attachmentPartBytes = 24 * 1024;
const maxDocumentBytes = 8 * 1024 * 1024;
const maxExtractedBytes = 2 * 1024 * 1024;
const maxPixels = 20_000_000;
const textMimes: Readonly<Record<string, string>> = {
  '.md': 'text/markdown', '.markdown': 'text/markdown', '.html': 'text/html', '.htm': 'text/html',
  '.csv': 'text/csv', '.json': 'application/json', '.xml': 'application/xml',
  '.yml': 'application/yaml', '.yaml': 'application/yaml', '.js': 'text/javascript', '.css': 'text/css',
};

export function isChatImage(mime: string): boolean {
  return Object.values(images).includes(mime);
}

function imageDimensions(data: Buffer, mime: string): [number, number] | undefined {
  if (mime === 'image/png' && data.length >= 33 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) &&
      data.toString('ascii', 12, 16) === 'IHDR') return [data.readUInt32BE(16), data.readUInt32BE(20)];
  if (mime === 'image/webp' && data.length >= 30 && data.toString('ascii', 0, 4) === 'RIFF' &&
      data.toString('ascii', 8, 12) === 'WEBP' && data.readUInt32LE(4) + 8 === data.length) {
    const kind = data.toString('ascii', 12, 16);
    if (kind === 'VP8X' && !(data[20]! & 0x02)) return [1 + data.readUIntLE(24, 3), 1 + data.readUIntLE(27, 3)];
    if (kind === 'VP8L' && data[20] === 0x2f) {
      const bits = data.readUInt32LE(21);
      return [1 + (bits & 0x3fff), 1 + ((bits >>> 14) & 0x3fff)];
    }
    if (kind === 'VP8 ' && data.subarray(23, 26).equals(Buffer.from([0x9d, 0x01, 0x2a]))) {
      return [data.readUInt16LE(26) & 0x3fff, data.readUInt16LE(28) & 0x3fff];
    }
  }
  if (mime === 'image/jpeg' && data[0] === 0xff && data[1] === 0xd8) {
    for (let i = 2; i + 8 < data.length;) {
      if (data[i++] !== 0xff) break;
      while (data[i] === 0xff) i++;
      const marker = data[i++]!;
      if (i + 7 >= data.length || marker === 0xda || marker === 0xd9) break;
      const size = data.readUInt16BE(i);
      if (size < 2 || i + size > data.length) break;
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker) && size >= 8) {
        return [data.readUInt16BE(i + 5), data.readUInt16BE(i + 3)];
      }
      i += size;
    }
  }
}

export function imageAttachment(name: string, mime: string, data: Buffer): StoredAttachment {
  if (!isChatImage(mime) || data.length > maxImageBytes) throw new ChatError('Image attachments must be PNG, JPEG or WebP, up to 4 MiB.');
  const dimensions = imageDimensions(data, mime);
  if (!dimensions || dimensions.some((value) => !value) || dimensions[0] * dimensions[1] > maxPixels) {
    throw new ChatError('Invalid or oversized image. Use a still PNG, JPEG or WebP up to 20 megapixels.');
  }
  return { id: randomUUID(), name: basename(name).slice(0, 255) || 'Clipboard image', mime, size: data.length,
    parts: 1, part: 0, image: data.toString('base64') };
}

export function splitAttachment(text: string): string[] {
  if (!text.trim()) throw new ChatError('The attachment has no readable text. Scanned PDFs need OCR before attaching.');
  if (Buffer.byteLength(text) > maxExtractedBytes) throw new ChatError('Extracted text exceeds 2 MiB. Split the original file into smaller documents.');
  const parts: string[] = [];
  let start = 0;
  let offset = 0;
  let size = 0;
  for (const character of text) {
    const bytes = Buffer.byteLength(character);
    if (size + bytes > attachmentPartBytes) {
      parts.push(text.slice(start, offset));
      start = offset;
      size = 0;
    }
    size += bytes;
    offset += character.length;
  }
  parts.push(text.slice(start));
  return parts;
}

function extractDocument(data: Buffer, format: 'pdf' | 'docx'): Promise<string> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(join(__dirname, 'document-extract.cjs'), {
      workerData: { data, format }, resourceLimits: { maxOldGenerationSizeMb: 160, maxYoungGenerationSizeMb: 24, stackSizeMb: 4 },
    });
    const timer = setTimeout(() => {
      void worker.terminate();
      reject(new ChatError('Document extraction took too long. Split or convert the document to UTF-8 text.'));
    }, 12_000);
    const error = () => reject(new ChatError('Could not safely extract text from this document. Try converting it to UTF-8 text.'));
    worker.once('message', (result: unknown) => {
      if (typeof result === 'string') resolve(result);
      else error();
    });
    worker.once('error', error);
    worker.once('exit', (code) => { clearTimeout(timer); if (code) error(); });
  });
}

export async function readAttachment(path: string): Promise<StoredAttachment> {
  if (!isAbsolute(path) || path.startsWith('\\\\') || path.includes('\0')) throw new ChatError('Select a local file to attach.');
  const name = basename(path);
  const extension = extname(name).toLowerCase();
  const image = images[extension];
  const format = extension === '.pdf' ? 'pdf' : extension === '.docx' ? 'docx' : undefined;
  if (!image && !format && !textual.has((extension ? extension.slice(1) : name).toLowerCase())) {
    throw new ChatError('Unsupported attachment type: ' + name);
  }
  const limit = image ? maxImageBytes : maxDocumentBytes;
  const handle = await open(path, 'r');
  let data: Buffer;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size < 1 || stat.size > limit) throw new ChatError('The selected file is empty, unavailable or exceeds the attachment limit.');
    const buffer = Buffer.alloc(stat.size + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead !== stat.size) throw new ChatError('The attachment changed while being read. Select it again.');
    data = buffer.subarray(0, bytesRead);
  } finally { await handle.close(); }
  if (image) return imageAttachment(name, image, data);
  let text: string;
  if (format) text = await extractDocument(data, format);
  else {
    try {
      const encoding = data[0] === 0xff && data[1] === 0xfe ? 'utf-16le' : data[0] === 0xfe && data[1] === 0xff ? 'utf-16be' : 'utf-8';
      text = new TextDecoder(encoding, { fatal: true }).decode(data);
      if (text.includes('\0')) throw new Error('Binary text');
    } catch { throw new ChatError('This text file must be valid UTF-8 or UTF-16 with a BOM.'); }
  }
  const textParts = splitAttachment(text);
  const mime = format === 'pdf' ? 'application/pdf' : format === 'docx' ?
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document' : textMimes[extension] ?? 'text/plain';
  return { id: randomUUID(), name, mime, size: data.length, parts: textParts.length, part: 0, textParts };
}
