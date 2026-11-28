const assert = require('node:assert/strict');
const { test } = require('node:test');
const { mkdtemp, rm, writeFile } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const JSZip = require('jszip');
const { attachmentPartBytes, imageAttachment, readAttachment, splitAttachment } = require('../dist/backend/chat/chat-attachments.cjs');

async function file(t, name, data) {
  const root = await mkdtemp(join(tmpdir(), 'bava-attach-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const path = join(root, name);
  await writeFile(path, data);
  return path;
}

test('splits long text on complete Unicode boundaries without losing any bytes', async (t) => {
  const input = ('Кириллица 🐈\n').repeat(4000);
  const path = await file(t, 'brief.md', input);
  const result = await readAttachment(path);
  assert.equal(result.textParts.join(''), input);
  assert(result.parts > 1);
  assert(result.textParts.every((part) => Buffer.byteLength(part) <= attachmentPartBytes && Buffer.from(part).toString() === part));
  assert.throws(() => splitAttachment(''), /no readable text/);
});

test('accepts PNG and detects an invalid image or binary masquerading as text', async (t) => {
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jq84AAAAASUVORK5CYII=', 'base64');
  const image = imageAttachment('sample.png', 'image/png', png);
  assert.equal(image.size, png.length);
  assert.equal(image.image, png.toString('base64'));
  assert.throws(() => imageAttachment('fake.webp', 'image/webp', png), /Invalid/);
  const binary = await file(t, 'broken.txt', Buffer.of(0, 15, 255));
  await assert.rejects(readAttachment(binary), /must be valid/);
});

test('extracts only DOCX text and refuses a malformed archive', async (t) => {
  const zip = new JSZip();
  zip.file('[Content_Types].xml', '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>');
  zip.file('_rels/.rels', '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>');
  zip.file('word/document.xml', '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">' +
    '<w:body><w:p><w:r><w:t>Пример документа</w:t></w:r></w:p></w:body></w:document>');
  const path = await file(t, 'sample.docx', await zip.generateAsync({ type: 'nodebuffer', compression: 'DEFLATE' }));
  assert.match((await readAttachment(path)).textParts.join(''), /Пример документа/);
  const invalid = await file(t, 'bad.docx', 'invalid');
  await assert.rejects(readAttachment(invalid), /safely extract/);
});

test('extracts selectable PDF text and reports that a textless PDF cannot be analyzed as text', async (t) => {
  const valid = await file(t, 'sample.pdf', minimalPdf('BT /F1 12 Tf 50 100 Td (PDF attachment fixture) Tj ET'));
  assert.match((await readAttachment(valid)).textParts.join(''), /PDF attachment fixture/);
  const blank = await file(t, 'blank.pdf', minimalPdf(''));
  await assert.rejects(readAttachment(blank), /no readable text/);
});

function minimalPdf(stream) {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 1 /Kids [3 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 500 500] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    '<< /Length ' + stream.length + ' >>\nstream\n' + stream + '\nendstream',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = [];
  for (const [index, object] of objects.entries()) {
    offsets.push(pdf.length);
    pdf += (index + 1) + ' 0 obj\n' + object + '\nendobj\n';
  }
  const xref = pdf.length;
  return Buffer.from(pdf + 'xref\n0 ' + (objects.length + 1) + '\n0000000000 65535 f \n' +
    offsets.map((offset) => String(offset).padStart(10, '0') + ' 00000 n \n').join('') +
    'trailer\n<< /Size ' + (objects.length + 1) + ' /Root 1 0 R >>\nstartxref\n' + xref + '\n%%EOF\n');
}
