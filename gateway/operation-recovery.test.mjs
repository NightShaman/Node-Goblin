import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { GatewayDaemon } from './lib/daemon.mjs';
import { OperationJournal } from './lib/journal.mjs';
import { requestDigestFromParams } from './lib/protocol.mjs';

function fixture(t) {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-recovery-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  let now = Date.now();
  let dispatches = 0;
  const open = (executor = () => ({ type: 'fixture.result', value: 'complete' })) => new GatewayDaemon({
    now: () => now,
    journal: new OperationJournal({ stateDir, limit: 1, ttlMs: 10_000 }),
    telemetry: { execute: () => { dispatches++; return executor(); } },
  });
  return { open, count: () => dispatches, expire: () => { now += 10_001; } };
}

const original = { id: 'test', method: 'process.exec', params: { operationId: 'first', executable: 'unused-fixture' } };
const recovery = {
  id: 'lookup', method: 'operation.recover',
  params: { operationId: original.params.operationId, requestDigest: requestDigestFromParams(original.params, original.method) },
};

async function request(worker, message) {
  const frames = [];
  await worker.handle(message, (frame) => frames.push(frame));
  return frames;
}

function unknown(frames) {
  assert.equal(frames.length, 1);
  assert.equal(frames[0].ok, false);
  assert.equal(frames[0].error.code, 'outcome_unknown');
}

for (const reason of ['expiry', 'eviction', 'restart before result']) {
  test(`recovery does not dispatch after ${reason}`, async (t) => {
    const { open, count, expire } = fixture(t);
    let worker;
    let finish;
    let pending;
    if (reason === 'restart before result') {
      worker = open(() => new Promise((resolve) => { finish = resolve; }));
      const frames = [];
      pending = worker.handle(original, (frame) => frames.push(frame));
      assert.equal(frames[0].type, 'accepted');
      assert.equal(worker.journal.inspect(original.params.operationId), null);
    } else {
      worker = open();
      assert.equal((await request(worker, original)).at(-1).ok, true);
      if (reason === 'expiry') expire();
      else await request(worker, { ...original, params: { ...original.params, operationId: 'evicts-first' } });
    }
    const restarted = open();
    const before = reason === 'eviction' ? 2 : 1;
    try {
      assert.equal(count(), before);
      unknown(await request(restarted, recovery));
      // Legacy callers resending the execution request are blocked by durable acceptance too.
      unknown(await request(restarted, original));
      assert.equal(count(), before);
      const fresh = await request(restarted, { ...original, params: { ...original.params, operationId: 'fresh' } });
      assert.equal(fresh[0].type, 'accepted');
      assert.equal(fresh.at(-1).ok, true);
      assert.equal(count(), before + 1);
    } finally { if (finish) { finish({ type: 'fixture.result' }); await pending; } }
  });
}

test('recovery returns a retained result, rejects mismatched digests and does not admit an unknown ID', async (t) => {
  const { open, count } = fixture(t);
  const first = open();
  unknown(await request(first, recovery));
  assert.equal(count(), 0);
  const frames = await request(first, original);
  const fresh = open();
  const recovered = await request(fresh, recovery);
  assert.equal(recovered.length, 1);
  assert.equal(recovered[0].result.replay, true);
  assert.deepEqual(recovered[0].result.outcome, frames.at(-1).result.outcome);
  const mismatch = await request(fresh, { ...recovery, params: { ...recovery.params, requestDigest: '0'.repeat(64) } });
  assert.equal(mismatch[0].error.code, 'operation_id_conflict');
  assert.equal(count(), 1);
});

for (const failure of ['directory creation', 'marker entry', 'none']) {
  test(`acceptance persists before dispatch: ${failure}`, { skip: process.platform === "win32" }, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-acceptance-'));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const stateDir = path.join(root, 'new-state');
    const markerDir = path.join(stateDir, 'operations.json.accepted');
    const synced = [];
    const journal = new OperationJournal({ stateDir, syncAcceptanceDirectory(directory) {
      synced.push(directory);
      if ((failure === 'directory creation' && directory === root) || (failure === 'marker entry' && directory === markerDir)) {
        throw Object.assign(new Error('synthetic I/O failure'), { code: 'EIO' });
      }
      const fd = fs.openSync(directory, 'r');
      try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    } });
    let dispatches = 0;
    const daemon = new GatewayDaemon({ journal, telemetry: { execute() {
      dispatches++;
      assert.equal(synced[0], stateDir);
      assert.equal(synced[1], root);
      assert.equal(synced.at(-1), markerDir);
      assert.equal(journal.acceptedDigest(original.params.operationId), recovery.params.requestDigest);
      return { type: 'fixture.result' };
    } } });
    const frames = await request(daemon, original);
    if (failure === 'none') {
      assert.equal(dispatches, 1);
      assert.equal(frames[0].type, 'accepted');
      assert.equal(frames.at(-1).ok, true);
    } else {
      assert.equal(dispatches, 0);
      assert.equal(frames.length, 1);
      assert.equal(frames[0].error.code, 'operation_acceptance_not_persisted');
    }
  });
}

test('Windows acceptance-store failure prevents acknowledgement and dispatch', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-acceptance-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, 'operations.json.acceptance.sqlite'));
  let dispatches = 0;
  const daemon = new GatewayDaemon({ journal: new OperationJournal({ stateDir: root, windowsAcceptance: true }), telemetry: { execute() { dispatches++; } } });
  const frames = await request(daemon, original);
  assert.equal(dispatches, 0);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].error.code, 'operation_acceptance_not_persisted');
});

test('SQLite acceptance commits before acknowledgement and survives missing results and legacy markers', async t => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-sqlite-'));
  t.after(() => fs.rmSync(stateDir, { recursive: true, force: true }));
  const open = () => new OperationJournal({ stateDir, windowsAcceptance: true,
    syncAcceptanceDirectory() { assert.fail('Windows must not fsync directories'); } });
  const journal = open();
  const marker = journal.acceptancePath('legacy');
  fs.mkdirSync(path.dirname(marker));
  fs.writeFileSync(marker, '');
  assert.equal(journal.reserve('legacy', recovery.params.requestDigest), false);
  let executions = 0;
  const telemetry = { execute() { executions++; return { type: 'fixture.result' }; } };
  const worker = new GatewayDaemon({ journal, telemetry });
  const frames = [];
  await worker.handle(original, frame => {
    if (frame.type === 'accepted') assert.equal(open().acceptedDigest('first'), recovery.params.requestDigest);
    frames.push(frame);
  });
  assert.equal(frames[0].type, 'accepted');
  assert.equal((await request(new GatewayDaemon({ journal: open(), telemetry }), recovery))[0].result.replay, true);
  fs.unlinkSync(journal.filePath);
  const next = new GatewayDaemon({ journal: open(), telemetry });
  unknown(await request(next, recovery));
  unknown(await request(next, original));
  assert.equal(executions, 1);
});
