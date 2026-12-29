import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { CodexProcesses } from './lib/codex-process.mjs';

async function fixture(t, continuousReader, protocol = 1) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const child = Object.assign(new EventEmitter(), { stdin: new EventEmitter(), stderr: new EventEmitter(),
    stdout: Object.assign(new EventEmitter(), { pause() {}, resume() {}, destroy() {} }) });
  const pool = new CodexProcesses({ executable: () => 'fixture', spawnProcess: () => child });
  t.after(() => pool.closeAll());
  const owner = { connectionId: 'first', gatewayId: 'test', nativePairingId: 'pair', nativeTransport: Symbol() };
  const operationId = 'test';
  const opened = await pool.handle('codex.open', { operationId, cwd: process.cwd() }, owner, protocol, continuousReader);
  const { readProof } = opened;
  const read = (sequence, params = {}, context = {}, method = 'codex.read') =>
    pool.handle(method, { operationId, sequence, readProof, ...params }, { ...owner, ...context });
  return { child, pool, read, opened, entry: pool.sessions.get(operationId) };
}

test('one charged immutable read; disconnect cancels, permits only exact read recovery; final receipt expires', async t => {
  const { child, pool, read, entry } = await fixture(t);
  child.stdout.emit('data', Buffer.from('🌍'));
  const first = await read(1);
  assert(Object.isFrozen(first));
  assert.equal(entry.unread, 4);
  child.stdout.emit('data', Buffer.from('end'));
  await assert.rejects(read(2));
  await assert.rejects(read(2, { ack: true }));
  t.mock.timers.tick(20_000);
  pool.disconnect('first');
  assert(entry.cancelling);
  child.emit('close', null, 'SIGTERM');
  const next = { connectionId: 'second' };
  for (const changes of [{ nativePairingId: 'other' }, { gatewayId: 'other' }, { nativeTransport: Symbol() }])
    await assert.rejects(read(1, {}, { ...next, ...changes }));
  for (const params of [{ readProof: null }, { readProof: 'wrong' }, { operationId: 'other' }])
    await assert.rejects(read(1, params, next));
  for (const method of ['codex.write', 'codex.close', 'claude.read']) await assert.rejects(read(1, {}, next, method));
  assert.deepEqual(await read(1, {}, next), first);
  const ack = await read(1, { ack: true }, next);
  assert.equal(entry.unread, 3);
  const final = await read(2, {}, next);
  assert.deepEqual(await read(1, { ack: true }, next), ack);
  assert.equal(final.data, 'end');
  assert.equal(final.signal, 'SIGTERM');
  assert.equal(final.done, true);
  assert.equal(pool.sessions.size, 1);
  t.mock.timers.tick(39_999);
  const receipt = await read(2, { ack: true }, next);
  assert.equal(pool.sessions.size, 0);
  assert.equal(entry.unread, 0);
  assert.deepEqual(await read(2, { ack: true }, next), receipt);
  assert.equal(receipt.data, undefined);
  await assert.rejects(read(2, { ack: true }, { ...next, nativePairingId: 'other' }));
  t.mock.timers.tick(1);
  assert.equal(pool.finalAcks.size, 0);
  await assert.rejects(read(2, { ack: true }, next));
});

for (const overflow of [true, false]) test(`replays do not evade ${overflow ? 'byte bound' : 'pressure lease'}`, async t => {
  const { pool, child, read, entry } = await fixture(t);
  child.stdout.emit('data', Buffer.alloc(8 * 1024 * 1024, 97));
  t.mock.timers.tick(20_000);
  await read(1); await read(1);
  assert.equal(entry.unread, 8 * 1024 * 1024);
  if (overflow) child.stdout.emit('data', Buffer.from('x'));
  else {
    await read(1, { ack: true });
    await read(2); pool.disconnect('first'); child.emit('close', 0);
    t.mock.timers.tick(40_000);
  }
  assert.equal(pool.sessions.size, 0);
});

test('replaced pairing cannot receive a proof even under the same gateway name', async () => {
  const { GatewayControllerListener } = await import('./lib/controller-listener.mjs');
  const listener = new GatewayControllerListener({ tlsServer: () => new EventEmitter() });
  listener.gatewayRecords.set('same', {});
  const readProof = `${listener.nativePairingId('same')}.fixture`;
  const calls = [];
  listener.liveGateway = () => ({ dispatch: method => calls.push(method) });
  listener.dispatchCodex('same', 'codex.read', { readProof });
  listener.gatewayRecords.set('same', {});
  assert.throws(() => listener.dispatchCodex('same', 'codex.read', { readProof }), /pairing_invalid/);
  assert.deepEqual(calls, ['codex.read']);
});

test('continuous reader survives delayed open, silent polling and lost ACK response', async t => {
  const { opened, read, pool, child } = await fixture(t, true);
  assert.equal(opened.continuousReader, true);
  t.mock.timers.tick(359_999);
  for (let sequence = 1; sequence <= 4; sequence++) {
    assert.equal((await read(sequence)).data, '');
    t.mock.timers.tick(59_999);
    const receipt = await read(sequence, { ack: true });
    t.mock.timers.tick(59_000);
    assert.equal(await read(sequence, { ack: true }), receipt);
    t.mock.timers.tick(59_000);
  }
  child.stdout.emit('data', Buffer.from('late'));
  assert.equal((await read(5)).data, 'late');
  assert.equal(pool.sessions.size, 1);
});

for (const [phase, timeout] of [['open', 360_000], ['page', 60_000], ['ACK', 120_000]]) {
  test(`lost continuous reader expires after ${phase}; replay cannot renew`, async t => {
    const { read, pool, entry } = await fixture(t, true);
    if (phase !== 'open') await read(1);
    if (phase === 'ACK') await read(1, { ack: true });
    t.mock.timers.tick(timeout - 1);
    if (phase === 'page') await read(1);
    if (phase === 'ACK') await read(1, { ack: true });
    await assert.rejects(read(3));
    await assert.rejects(read(1, { readProof: 'wrong' }));
    assert.equal(pool.sessions.size, 1);
    t.mock.timers.tick(1);
    assert.equal(pool.sessions.size, 0);
    assert(entry.cancelling);
  });
}

for (const cause of ['disconnect', 'pressure', 'exit']) {
  test(`${cause} shortens reader wait; read recovery cannot extend it`, async t => {
    const { child, read, pool } = await fixture(t, true);
    const context = {};
    if (cause === 'disconnect') {
      pool.disconnect('first');
      context.connectionId = 'second';
    } else if (cause === 'pressure') child.stdout.emit('data', Buffer.alloc(6 * 1024 * 1024));
    else child.emit('close', 0);
    t.mock.timers.tick(59_999);
    await read(1, {}, context);
    await read(1, { ack: true }, context);
    t.mock.timers.tick(1);
    assert.equal(pool.sessions.size + pool.finalAcks.size, 0);
  });
}

for (const [protocol, flag] of [[1, undefined], [1, 'true'], [0, true]]) {
  test(`no reader lease without mutual opt-in (${protocol}, ${flag})`, async t => {
    const { opened, read, pool } = await fixture(t, flag, protocol);
    assert.equal(opened.continuousReader, undefined);
    if (protocol === 1) {
      await read(1);
      await read(1, { ack: true });
    } else assert.deepEqual(opened, { operationId: 'test' });
    t.mock.timers.tick(400_000);
    assert.equal(pool.sessions.size, 1);
  });
}
