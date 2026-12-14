import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ProcessOutput } from './lib/process-output.mjs';
import { runProcess } from './lib/process-runner.mjs';
import { boundCompletedOutcome, MAX_FRAME_BYTES } from './lib/output-frame.mjs';

const operationId = 'shell-' + 'a'.repeat(24), outputScope = 'b'.repeat(64);
const query = { operationId, outputScope, stream: 'stdout', offsetBytes: 0 };
function fixture(t, quota) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'process-output-'));
  let time = Date.now();
  const restart = () => {
    const store = new ProcessOutput(root, () => time, quota);
    t.after(() => clearInterval(store.timer));
    return store;
  };
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const store = restart();
  return { root, store, retention: store.begin('host', operationId, outputScope), restart, expire: () => { time += 3600001; } };
}

test('5 MiB, escaped NUL, split protected input, durable UTF8 paging and authenticated blocks', async t => {
  const { retention, restart, root, expire } = fixture(t);
  const result = await runProcess({ executable: process.execPath, args: ['-e', `
    process.stdout.write(Buffer.alloc(5*1024*1024));
    process.stderr.write('synthetic-');
    setTimeout(() => process.stderr.write('fixture!'), 20);
    process.stdout.write('x'.repeat(16383)+'⭐');
  `] }, { retention, protectedEnv: { KEY: 'synthetic-fixture' } });
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout.length + result.stderr.length, 1048576);
  assert.equal(result.outputReceipt.status, 'complete');
  const bounded = boundCompletedOutcome(result, { operationId, requestId: 'req' });
  assert.ok(Buffer.byteLength(JSON.stringify(bounded)) < MAX_FRAME_BYTES);
  assert.equal(bounded.outputReceipt.stdoutBytes, 5242880 + 16386);
  const store = restart();
  let offsetBytes = 0, text = '';
  do {
    const page = store.read('host', { ...query, offsetBytes });
    assert.equal(page.status, 'complete');
    text += page.text;
    offsetBytes = page.nextOffsetBytes;
  } while (offsetBytes != null);
  assert.ok(text === '\0'.repeat(5242880) + 'x'.repeat(16383) + '⭐');
  assert.equal(store.read('host', { ...query, stream: 'stderr' }).text, '[redacted]!');
  assert.equal(store.read('other', query).status, 'unavailable');
  for (const change of [{ operationId: 'different' }, { outputScope: 'different' }, { offsetBytes: 5242880 + 16384 }])
    assert.equal(store.read('host', { ...query, ...change }).status, 'unavailable');
  const dir = path.join(root, 'process-output-v1');
  const data = path.join(dir, fs.readdirSync(dir).find(name => name.length === 64));
  const file = path.join(data, 'stderr-0');
  const bytes = fs.readFileSync(file);
  assert.ok(!bytes.includes('[redacted]') && !bytes.includes('synthetic'));
  bytes[12] ^= 1;
  fs.writeFileSync(file, bytes);
  assert.equal(store.read('host', { ...query, stream: 'stderr' }).status, 'unavailable');
  expire(); store.sweep();
  assert.equal(store.read('host', query).status, 'expired');
  assert.deepEqual(fs.readdirSync(data), ['meta']);
});

test('crash leaves only published partial prefixes; quota does not claim completeness', t => {
  const { retention, restart } = fixture(t, 65536);
  retention.append('stdout', 'a'.repeat(70000));
  const page = restart().read('host', query);
  assert.equal(page.status, 'partial');
  assert.equal(page.unknownTail, true);
  assert.equal(page.stdoutBytes, 65536);
  const receipt = retention.finish({ stopReason: null, unknownTail: false });
  assert.equal(receipt.status, 'partial');
  assert.equal(receipt.reason, 'quota');
});

test('hard combined limit and interrupted redaction prefix', async t => {
  const { store, retention } = fixture(t);
  const result = await runProcess({ executable: process.execPath, maxOutputBytes: 32,
    args: ['-e', `process.stderr.write('synthetic-');setTimeout(()=>process.stdout.write('a'.repeat(1000)),50)`] },
  { retention, protectedEnv: { KEY: 'synthetic-fixture' } });
  assert.equal(result.outputReceipt.stopReason, 'outputLimit');
  assert.equal(result.outputReceipt.unknownTail, true);
  assert.equal(store.read('host', { ...query, stream: 'stderr' }).text, '');
  assert.equal(store.read('host', query).text.length, 32);
});

test('controller permits missing-terminal retrieval only for original operation, caller and pairing', async () => {
  const { createOperationCorrelationStore, createProcessController } = await import('../server/index.mjs');
  const records = new Map();
  const operationStore = createOperationCorrelationStore({ get: async key => records.get(key), set: async (key, value) => records.set(key, value) });
  let epoch = 'initial', reads = 0, dispatches = 0;
  const controller = createProcessController({
    processOutputScope: (host, id, caller) => `${epoch}:${host}:${id}:${caller}`,
    dispatchCancel() {},
    async dispatchProcessExec() { dispatches++; throw new Error('gateway_disconnected'); },
    async readProcessOutput() { reads++; return 'page'; },
  }, { operationStore });
  const request = { operationId, targetId: 'host', outputCaller: 'caller' };
  await assert.rejects(controller.executeProcess({ ...request, process: { command: 'never executed' } }));
  assert.equal(await controller.readProcessOutput(request), 'page');
  for (const change of [{ operationId: 'other' }, { targetId: 'other' }, { outputCaller: 'other' }])
    await assert.rejects(controller.readProcessOutput({ ...request, ...change }));
  epoch = 'replacement';
  await assert.rejects(controller.readProcessOutput(request));
  assert.equal(reads, 1);
  assert.equal(dispatches, 1);
});

test('controller redacts overlapping credentials across block and page boundaries without expanding or exposing context', async t => {
  const { maskOutputPage } = await import('../server/index.mjs');
  const { store, retention } = fixture(t);
  const prefix = 'p'.repeat(65530);
  retention.append('stdout', prefix + 'xxxxab🌵cdef/path');
  retention.finish({ stopReason: null, unknownTail: false });
  const read = offsetBytes => maskOutputPage({ ...store.read('host', { ...query, offsetBytes, maxBytes: 4 }, true), operationId }, ['x', 'ab🌵cdef']);
  let result = '';
  for (let offset = prefix.length; offset !== null;) {
    const page = read(offset);
    assert.equal(page.operationId, operationId);
    assert.ok(!('before' in page) && !('after' in page));
    assert.ok(Buffer.byteLength(page.text) <= 4);
    result += page.text;
    offset = page.nextOffsetBytes;
  }
  assert.equal(result, '*'.repeat(14) + '/path');
  assert.equal(read(prefix.length + 6).text, '****');
});

test('gateway credential is redacted before spool and preview, not injected into the environment', async t => {
  const { store, retention } = fixture(t);
  const result = await runProcess({ executable: process.execPath, args: ['-e', `process.stdout.write('disposable-');setTimeout(()=>process.stdout.write('pair'),20)`] },
    { retention, redactCredential: 'disposable-pair' });
  assert.equal(result.stdout, '[redacted]');
  assert.equal(store.read('host', query).text, '[redacted]');
});
