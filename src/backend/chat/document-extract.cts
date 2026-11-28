import { parentPort, workerData } from 'node:worker_threads';
import mammoth = require('mammoth');
import { inflateRawSync } from 'node:zlib';

const maxTextBytes = 2 * 1024 * 1024;

function validateWordArchive(data: Buffer): void {
  let end = data.length - 22;
  while (end >= Math.max(0, data.length - 65_557) &&
      (data.readUInt32LE(end) !== 0x06054b50 || end + 22 + data.readUInt16LE(end + 20) !== data.length)) end--;
  if (end < Math.max(0, data.length - 65_557) || data.readUInt32LE(end + 4) !== 0) throw new Error('Invalid archive');
  const count = data.readUInt16LE(end + 10);
  const directorySize = data.readUInt32LE(end + 12);
  let offset = data.readUInt32LE(end + 16);
  if (!count || count > 512 || offset + directorySize !== end) throw new Error('Invalid directory');
  let expanded = 0;
  for (let index = 0; index < count; index++) {
    if (offset + 46 > end || data.readUInt32LE(offset) !== 0x02014b50) throw new Error('Invalid entry');
    const flags = data.readUInt16LE(offset + 8);
    const method = data.readUInt16LE(offset + 10);
    const compressed = data.readUInt32LE(offset + 20);
    const size = data.readUInt32LE(offset + 24);
    const local = data.readUInt32LE(offset + 42);
    expanded += size;
    if (expanded > 28 * 1024 * 1024) throw new Error('Oversize archive');
    if (flags & 1 || local + 30 > end || data.readUInt32LE(local) !== 0x04034b50 || data.readUInt16LE(local + 8) !== method) {
      throw new Error('Invalid local entry');
    }
    const start = local + 30 + data.readUInt16LE(local + 26) + data.readUInt16LE(local + 28);
    if (start + compressed > end || ![0, 8].includes(method)) throw new Error('Invalid compression');
    const actual = method === 0 ? compressed : inflateRawSync(data.subarray(start, start + compressed), { maxOutputLength: size + 1 }).length;
    if (actual !== size) throw new Error('Invalid expanded size');
    offset += 46 + data.readUInt16LE(offset + 28) + data.readUInt16LE(offset + 30) + data.readUInt16LE(offset + 32);
  }
  if (offset !== end) throw new Error('Invalid directory length');
}

async function extract(data: Buffer, format: 'pdf' | 'docx'): Promise<string> {
  if (format === 'docx') {
    validateWordArchive(data);
    const result = await mammoth.extractRawText({ buffer: data });
    return result.value;
  }
  if (data.subarray(0, 5).toString('ascii') !== '%PDF-') throw new Error('Invalid PDF');
  const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const loader = getDocument({
    data: new Uint8Array(data), useSystemFonts: false, disableFontFace: true, disableAutoFetch: true,
    isImageDecoderSupported: false, isOffscreenCanvasSupported: false,
  });
  try {
    const document = await loader.promise;
    if (document.numPages > 200) throw new Error('Too many pages');
    const pages: string[] = [];
    let bytes = 0;
    for (let index = 1; index <= document.numPages; index++) {
      const page = await document.getPage(index);
      const { items } = await page.getTextContent();
      const text = items.map((item) => 'str' in item ? item.str + (item.hasEOL ? '\n' : ' ') : '').join('');
      bytes += Buffer.byteLength(text) + 2;
      if (bytes > maxTextBytes) throw new Error('Oversize document');
      pages.push(text);
      page.cleanup();
    }
    return pages.join('\n\n');
  } finally { await loader.destroy(); }
}

const { data, format } = workerData as { data: Uint8Array; format: 'pdf' | 'docx' };
void extract(Buffer.from(data), format).then((text) => parentPort?.postMessage(text), () => parentPort?.postMessage(null));
