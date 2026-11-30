import test from 'node:test';
import assert from 'node:assert/strict';
import { createProcessController } from './index.mjs';

for (const kind of ['process', 'filesystem']) {
  const operationId = `outcome-${kind}`;
  const request = { operationId, targetId: 'host', parentRunId: 'run', toolCallId: 'call',
    ...(kind === 'process' ? { process: { command: 'not executed' } } : { operation: { tool: 'files_read', arguments: {} } }) };
  function fixture(dispatch, operationStore) {
    const controller = createProcessController({ dispatchProcessExec: dispatch, dispatchFilesystem: dispatch, dispatchCancel() {} }, { operationStore });
    return input => kind === 'process' ? controller.executeProcess(input ?? request) : controller.executeNativeFilesystem(input ?? request);
  }
  test(`${kind}: pre-dispatch validation failure is explicitly not-started`, async () => {
    let calls = 0;
    await assert.rejects(fixture(() => { calls++; })({ ...request, operationId: 'invalid/id' }), error => error.operationState === 'not-started');
    assert.equal(calls, 0);
  });
  test(`${kind}: authenticated disconnect remains unknown, without private error fields`, async () => {
    const error = Object.assign(new Error('private payload'), { code: 'gateway_disconnected', payload: 'private payload' });
    await assert.rejects(fixture(() => Promise.reject(error))(), result => result.code === 'gateway_disconnected'
      && result.operationState === undefined && !JSON.stringify(result).includes('private'));
  });
  test(`${kind}: listener pre-dispatch proof survives sanitized adapter error`, async () => {
    await assert.rejects(fixture(() => Promise.reject(Object.assign(new Error('gateway_not_connected'), { code: 'gateway_not_connected', operationState: 'not-started' })))(),
      error => error.operationState === 'not-started');
  });
  for (const accepted of [false, true]) {
    test(`${kind}: remote error ${accepted ? 'after acceptance' : 'without acceptance'} ${accepted ? 'is terminal' : 'is uncertain'}`, async () => {
      const dispatch = { accepted: accepted ? { operationId } : null, response: { ok: false, error: { code: 'gateway_dispatch_failed', operationId } } };
      await assert.rejects(fixture(() => dispatch)(), error => error.operationState === (accepted ? 'terminal' : undefined));
    });
  }
  test(`${kind}: in-progress/conflict replies cannot release prior work`, async () => {
    for (const code of ['operation_in_progress', 'operation_id_conflict']) {
      await assert.rejects(fixture(() => ({ response: { ok: false, error: { code, operationId } } }))(), error => error.code === code && error.operationState === undefined);
    }
  });
  test(`${kind}: terminal evidence remains terminal if correlation persistence fails`, async () => {
    const outcome = kind === 'process' ? { type: 'process.result', exitCode: 0 } : { tool: 'files_read', ok: true };
    const dispatch = { response: { ok: true, result: { operationId, outcome } } };
    await assert.rejects(fixture(() => dispatch, { begin() {}, terminal() { throw new Error('persistence_failed'); } })(),
      error => error.message === 'persistence_failed' && error.operationState === 'terminal');
  });
}
