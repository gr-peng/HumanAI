import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { deflateRawSync } from 'node:zlib';
import { createScriptImportApi, extractScript } from '../../rehearsal/server/script-import.mjs';

const ns = 'http://schemas.openxmlformats.org/wordprocessingml/2006/main';
const document = (body) =>
  `<?xml version="1.0"?><w:document xmlns:w="${ns}"><w:body>${body}</w:body></w:document>`;
const paragraph = (text) => `<w:p><w:r><w:t>${text}</w:t></w:r></w:p>`;
const python = process.env.STAGECUE_PYTHON || 'python';

// Minimal ZIP builder keeps parser fixtures in memory, without committed documents.
function zip(entries) {
  const local = [],
    central = [];
  let offset = 0;
  for (const entry of entries) {
    const filename = Buffer.from(entry.name);
    const data = Buffer.from(entry.text);
    const compressed = deflateRawSync(data);
    let crc = 0xffffffff;
    for (const byte of data) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    crc = (crc ^ 0xffffffff) >>> 0;
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(entry.flags || 0, 6);
    header.writeUInt16LE(8, 8);
    header.writeUInt32LE(crc, 14);
    header.writeUInt32LE(compressed.length, 18);
    header.writeUInt32LE(entry.size ?? data.length, 22);
    header.writeUInt16LE(filename.length, 26);
    local.push(header, filename, compressed);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50, 0);
    directory.writeUInt16LE(20, 4);
    header.copy(directory, 6, 4, 30);
    directory.writeUInt32LE(offset, 42);
    central.push(directory, filename);
    offset += header.length + filename.length + compressed.length;
  }
  const directory = Buffer.concat(central),
    end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}
const docx = (xml, extra = {}) => zip([{ name: 'word/document.xml', text: xml, ...extra }]);
const extractDocx = (xml, extra) => extractScript(docx(xml, extra), 'docx', { python });

test('TXT keeps case and Unicode, normalizes line endings and strips UTF-8 BOM', async () => {
  const source = '\ufeffI use StageCue.\r\nOpenAI’s U.S. study.\rSecond line 😀';
  const result = await extractScript(Buffer.from(source), 'txt');
  assert.equal(result.text, 'I use StageCue.\nOpenAI’s U.S. study.\nSecond line 😀');
  assert.deepEqual(result.warnings, []);
});

test('TXT rejects invalid encoding, binary, empty and oversized input explicitly', async () => {
  await assert.rejects(extractScript(Buffer.from([0xff, 0xfe, 65, 0]), 'txt'), /UTF-8/);
  await assert.rejects(extractScript(Buffer.from('word\0word'), 'txt'), /二进制/);
  await assert.rejects(extractScript(Buffer.from(' \n\t'), 'txt'), /没有可导入/);
  await assert.rejects(extractScript(Buffer.alloc(0), 'txt'), /为空/);
  await assert.rejects(extractScript(Buffer.alloc(2 * 1024 * 1024 + 1), 'txt'), { status: 413 });
  await assert.rejects(extractScript(Buffer.from('😀'.repeat(7501)), 'txt'), { status: 413 });
  assert.equal((await extractScript(Buffer.from('x'.repeat(15000)), 'txt')).text.length, 15000);
  await assert.rejects(extractScript(Buffer.from('%PDF'), 'pdf'), /PDF、OCR/);
});

test('real Python DOCX parser joins split runs and preserves paragraphs, tables, tabs and breaks', async () => {
  const xml = document(
    '<w:p><w:r><w:t>I use </w:t></w:r><w:r><w:t>StageCue &amp; OpenAI.</w:t><w:tab/><w:t>Now.</w:t><w:br/><w:t>New line.</w:t></w:r></w:p>' +
      '<w:p/>' +
      '<w:tbl><w:tr><w:tc>' +
      paragraph('First cell') +
      '</w:tc><w:tc>' +
      paragraph('Second cell 😀') +
      '</w:tc></w:tr></w:tbl>',
  );
  const result = await extractDocx(xml);
  assert.equal(
    result.text,
    'I use StageCue & OpenAI.\tNow.\nNew line.\n\nFirst cell\nSecond cell 😀',
  );
  assert.equal(result.format, 'docx');
  assert.deepEqual(result.warnings, ['已提取正文和表格文字，请检查预览。']);
});

test('DOCX uses final revision text and excludes deleted text, drawings and header parts', async () => {
  const xml = document(
    '<w:p><w:r><w:t>I </w:t></w:r><w:del><w:r><w:delText>hate </w:delText></w:r></w:del><w:ins><w:r><w:t>like </w:t></w:r></w:ins><w:r><w:t>it.</w:t><w:drawing><w:p><w:r><w:t>drawing caption</w:t></w:r></w:p></w:drawing></w:r></w:p>',
  );
  const result = await extractScript(
    zip([
      { name: 'word/document.xml', text: xml },
      { name: 'word/header1.xml', text: document(paragraph('Private header')) },
    ]),
    'docx',
    { python },
  );
  assert.equal(result.text, 'I like it.');
  const strict = document(paragraph('Strict DOCX')).replace(
    ns,
    'http://purl.oclc.org/ooxml/wordprocessingml/main',
  );
  assert.equal((await extractDocx(strict)).text, 'Strict DOCX');
});

test('DOCX rejects broken files, XML entities, encrypted entries and absent text', async () => {
  await assert.rejects(
    extractScript(Buffer.from('not a zip'), 'docx', { python }),
    /无法读取 DOCX/,
  );
  await assert.rejects(
    extractScript(zip([{ name: 'wrong.xml', text: 'no body' }]), 'docx', { python }),
    /唯一正文/,
  );
  await assert.rejects(extractDocx(document('<w:p>')), /XML 已损坏/);
  await assert.rejects(
    extractDocx('<!DOCTYPE document [<!ENTITY a "expanded">]>' + document(paragraph('&a;'))),
    /文档类型声明/,
  );
  await assert.rejects(extractDocx(document(paragraph('safe')), { flags: 1 }), /加密/);
  await assert.rejects(extractDocx(document('<w:p><w:r><w:drawing/></w:r></w:p>')), /没有可导入/);
  await assert.rejects(extractDocx(document(paragraph('x'.repeat(15001)))), /15000/);
  await assert.rejects(
    extractDocx(document(paragraph('short')), { size: 5 * 1024 * 1024 }),
    /正文过大/,
  );
  await assert.rejects(
    extractDocx(document(paragraph('short')), { size: 17 * 1024 * 1024 }),
    /解压后内容过大/,
  );
});

test('DOCX reports unavailable interpreter and cancellation without hanging', async () => {
  const data = docx(document(paragraph('Hello.')));
  await assert.rejects(extractScript(data, 'docx', { python: 'stagecue-missing-python' }), {
    status: 503,
  });
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(extractScript(data, 'docx', { python, signal: controller.signal }), {
    status: 499,
  });
  const running = new AbortController();
  const pending = extractScript(data, 'docx', { python, signal: running.signal });
  running.abort();
  await assert.rejects(pending, { status: 499 });
});

test('local import HTTP route requires same Origin and preserves other routes', async () => {
  const api = createScriptImportApi({}, { python });
  const server = http.createServer(async (req, res) => {
    if (!(await api(req, res, new URL(req.url, 'http://localhost')))) res.writeHead(404).end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const post = (format, data, origin = base) =>
    fetch(`${base}/api/rehearsal/script/import?format=${format}`, {
      method: 'POST',
      headers: { Origin: origin, 'Content-Type': 'application/octet-stream' },
      body: data,
    });
  try {
    assert.equal((await fetch(`${base}/api/rehearsal/script/import`)).status, 405);
    assert.equal((await fetch(`${base}/api/recording/unrelated`)).status, 404);
    assert.equal((await post('txt', 'words', 'https://elsewhere.test')).status, 403);
    assert.equal((await post('pdf', '%PDF')).status, 400);
    const response = await post('docx', docx(document(paragraph('Imported through HTTP.'))));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).text, 'Imported through HTTP.');
    const oversized = await post('txt', 'x'.repeat(15001));
    assert.equal(oversized.status, 413);
    assert.match((await oversized.json()).error, /15000/);
  } finally {
    api.close();
    await new Promise((resolve) => server.close(resolve));
  }
});
