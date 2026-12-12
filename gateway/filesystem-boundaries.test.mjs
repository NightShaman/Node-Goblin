import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { runFilesystem } from './lib/filesystem-runner.mjs';
import { boundCompletedOutcome, MAX_FRAME_BYTES } from './lib/output-frame.mjs';

async function fixture(t) {
  const dirPath = await fs.mkdtemp(path.join(os.tmpdir(), 'filesystem-boundary-'));
  t.after(() => fs.rm(dirPath, { recursive: true, force: true }));
  const filePath = path.join(dirPath, 'sample');
  return {
    write: text => fs.writeFile(filePath, text),
    call(tool, args = {}, delay = 0) {
      let tick = 0;
      return runFilesystem({ tool, arguments: { dirPath, filePath, ...args } }, { now: () => tick++ * delay });
    },
  };
}

test('range reads advance by source bytes only, including BOM and UTF-8 boundaries', async t => {
  const { call, write } = await fixture(t);
  const text = 'a🚀zé界\ufeff\0';
  const bytes = Buffer.from(text);
  await write(bytes);
  const read = (offsetBytes, maxBytes) => call('files_read', { offsetBytes, maxBytes, encoding: 'UTF-8' });
  assert.equal((await read(0, 2)).content, 'a');
  assert.equal((await read(0, 0)).error, 'invalid_read_range');
  for (const n of [1, 2, 3]) {
    assert.equal((await read(1, n)).error, 'utf8_budget_too_small');
    assert.equal((await read(1 + n, 5)).error, 'utf8_offset_inside_scalar');
  }
  for (let budget = 4; budget <= bytes.length; budget++) {
    let result = '', offset = 0;
    do {
      const r = await read(offset, budget);
      assert.equal(r.ok, true);
      assert.ok(r.returnedBytes > 0 && r.returnedBytes <= budget);
      const end = offset + r.returnedBytes;
      assert.equal(r.nextOffsetBytes, end < bytes.length ? end : null);
      assert.equal(r.contentHash, createHash('sha256').update(bytes.subarray(offset, end)).digest('hex').slice(0, 16));
      result += r.content;
      offset = r.nextOffsetBytes;
    } while (offset !== null);
    assert.equal(result, text);
  }
  assert.equal((await read(bytes.length, 1)).nextOffsetBytes, null);
  await write(Buffer.from([0xf0, 0x9f]));
  assert.equal((await read(0, 4)).error, 'invalid_utf8');
  await write('\ufeffstart');
  assert.equal((await read(0, 3)).content, '\ufeff');
});

test('read and traversal fingerprints ignore elapsed time but retain evidence changes', async t => {
  const { call, write } = await fixture(t);
  await write('needle');
  for (const tool of ['files_list', 'files_find', 'files_read', 'files_search', 'files_inspect']) {
    const a = await call(tool, { query: 'needle' });
    const b = await call(tool, { query: 'needle' }, 50);
    assert.ok(a.ok && b.ok);
    assert.notEqual(a.durationMs, b.durationMs);
    assert.equal(a.resultFingerprint, b.resultFingerprint);
  }
  const before = await call('files_read');
  await write('changed');
  assert.notEqual((await call('files_read')).resultFingerprint, before.resultFingerprint);
});

test('search centers real hits across chunks and long lines without splitting scalars', async t => {
  const { call, write } = await fixture(t);
  const query = '🚀needle';
  await write('a'.repeat(65534) + query + '界'.repeat(90000) + '\r\n\n' + '🚀'.repeat(90000) + query + query);
  const r = await call('files_search', { query });
  assert.equal(r.incomplete, false);
  assert.deepEqual(r.matches.map(m => m.line), [1, 3]);
  for (const { text } of r.matches) {
    assert.ok(text.includes(query));
    assert.ok(text.isWellFormed() && text.length <= 1000);
  }
  assert.equal((await call('files_search', { query: '\r' })).matches.length, 0);
});

test('large search results retain an explicit incomplete prefix, not a failed frame', async t => {
  const { call, write } = await fixture(t);
  await write(('x'.repeat(1001) + 'needle\n').repeat(2050));
  for (const maxMatches of [1900, 2050]) {
    const raw = await call('files_search', { query: 'needle', maxMatches });
    const packed = boundCompletedOutcome(raw, { operationId: 'op', requestId: 'req' });
    assert.ok(packed.ok && packed.incomplete);
    assert.ok(packed.matches.every(hit => hit.text.includes('needle')));
    if (maxMatches === 1900) assert.equal(packed.matches.length, 1900);
    else assert.ok(packed.matches.length >= 1900 && packed.matches.length < 2050);
    assert.match(packed.warnings.join(','), maxMatches === 1900 ? /result limit/ : /frame limit/);
  }
});

for (const [tool, field] of [['files_search','matches'], ['files_find','paths'], ['files_list','entries']]) {
  test(`${tool}: escaped rows, metadata and JSONL delimiter fit both envelopes`, () => {
    const rows = Array.from({length: 400}, (_, i) => `${i}:` + '\0'.repeat(1000));
    const requestId = 'r'.repeat(1000), operationId = 'op';
    const outcome = boundCompletedOutcome({tool, ok:true, [field]:rows, resultFingerprint:'old'}, {requestId,operationId});
    assert.ok(outcome.ok && outcome.incomplete && outcome.transportTruncated && outcome.truncated);
    assert.equal(outcome.resultFingerprint, undefined);
    assert.ok(outcome[field].length > 0 && outcome[field].length < rows.length);
    assert.deepEqual(outcome[field], rows.slice(0,outcome[field].length));
    for (const message of [{type:'response',requestId,ok:true,result:{operationId,replay:false,outcome}},
      {type:'process.terminal',operationId,seq:Number.MAX_SAFE_INTEGER,evidence:outcome}]) {
      assert.ok(Buffer.byteLength(JSON.stringify(message)) + 1 <= MAX_FRAME_BYTES);
    }
  });
}
