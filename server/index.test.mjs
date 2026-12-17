import net from 'node:net';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import assert from 'node:assert/strict';
import test from 'node:test';
import { activate, createControllerService, createOperationCorrelationStore, createProcessController } from './index.mjs';

function harness() {
  const routes = new Map(); const api = {};
  for (const method of ['get', 'post', 'put', 'delete']) api[method] = (path, handler) => routes.set(`${method.toUpperCase()} ${path}`, handler);
  const values = new Map(); const secretValues = new Map();
  const settings = { get: async (name, fallback = null) => values.has(name) ? structuredClone(values.get(name)) : fallback, set: async (name, value) => (values.set(name, structuredClone(value)), value), delete: async (name) => values.delete(name) };
  const secrets = { get: async (name) => secretValues.get(name) ?? null, set: async (name, value) => secretValues.set(name, String(value)), clear: async (name) => secretValues.delete(name), has: async (name) => secretValues.has(name) };
  return { routes, api, settings, secrets, values, secretValues };
}
async function readyHarness(options = {}) { const value = harness(); await activate({ ...value, ...options }); return value; }
const target = { id: 'aap-host', name: 'AAP Host', baseUrl: 'http://127.0.0.1:42817', enabled: true };

test('retains legacy target registry API while adding controller operational routes', async () => {
  const value = await readyHarness({ controllerService: { state: () => ({ enabled: false, host: '127.0.0.1', port: 7443, running: false }), listLiveGateways: () => [], close() {} } });
  assert.deepEqual([...value.routes.keys()], ['GET /targets', 'POST /targets', 'PUT /targets/:id', 'DELETE /targets/:id', 'GET /controller', 'PUT /controller', 'PUT /controller/tls', 'DELETE /controller/tls', 'GET /pairings', 'POST /pairings/:gatewayId/approve', 'POST /pairings/:gatewayId/reject', 'GET /gateway-trust', 'PUT /gateway-trust/:gatewayId', 'DELETE /gateway-trust/:gatewayId', 'GET /gateways', 'GET /operations', 'GET /operations/archive', 'POST /gateways/:gatewayId/processes', 'POST /gateways/:gatewayId/operations/:operationId/cancel']);
  const created = await value.routes.get('POST /targets')({ body: target });
  assert.equal(created.status, 201); assert.deepEqual(created.body, { ok: true, target }); assert.deepEqual(value.values.get('targets'), [target]);
  assert.deepEqual(await value.routes.get('GET /targets')({}), { ok: true, targets: [target] });
  const updatedTarget = { ...target, name: 'TaskMaster', baseUrl: 'https://aap.example.test', enabled: false };
  assert.deepEqual(await value.routes.get('PUT /targets/:id')({ params: { id: target.id }, body: updatedTarget }), { ok: true, target: updatedTarget });
  assert.deepEqual(await value.routes.get('DELETE /targets/:id')({ params: { id: target.id } }), { ok: true });
});

test('validates target identity and URL without adding credentials or health state', async () => {
  const value = await readyHarness();
  await assert.rejects(value.routes.get('POST /targets')({ body: { ...target, id: 'local' } }), /target_id_invalid/);
  await assert.rejects(value.routes.get('POST /targets')({ body: { ...target, name: '' } }), /target_name_required/);
  await assert.rejects(value.routes.get('POST /targets')({ body: { ...target, baseUrl: 'file:///tmp/nope' } }), /target_base_url_invalid/);
  await assert.rejects(value.routes.get('POST /targets')({ body: { ...target, baseUrl: 'https://user:pass@node.test' } }), /target_base_url_invalid/);
  await value.routes.get('POST /targets')({ body: target }); await assert.rejects(value.routes.get('POST /targets')({ body: target }), /api_target_exists/);
  assert.equal(JSON.stringify(value.values.get('targets')).includes('credential'), false); assert.equal(JSON.stringify(value.values.get('targets')).includes('status'), false);
});

test('exposes live inventory and preserves gateway operation correlation for dispatch and cancel', async () => {
  const calls = []; const service = {
    state: () => ({ enabled: true, host: '127.0.0.1', port: 7443, running: true }),
    listLiveGateways: () => [{ gatewayId: 'host-1', status: 'ok', activeOperations: ['op-1'] }],
    listGateways: () => [{ gatewayId: 'host-1', status: 'ok', connected: true, version: '1.0.0', lastSeenAt: '2025-01-01T00:00:00.000Z', activeOperations: ['op-1'] }],
    listOperationActivity: ({ limit }) => [{ gatewayId: 'host-1', operationId: 'op-1', kind: 'process', state: 'running', replay: false, reconnectRequired: false, terminalOutcome: null, durationMs: null }].slice(0, limit),
    dispatchProcessExec: async (gatewayId, body) => (calls.push(['exec', gatewayId, body]), { accepted: { operationId: body.operationId }, response: { result: { operationId: body.operationId } } }),
    dispatchCancel: async (gatewayId, operationId) => (calls.push(['cancel', gatewayId, operationId]), { response: { result: { operationId, cancelling: true } } }), close() {},
  };
  const value = await readyHarness({ controllerService: service });
  assert.deepEqual(await value.routes.get('GET /controller')({}), { ok: true, controller: service.state() });
  assert.deepEqual(await value.routes.get('GET /gateways')({}), { ok: true, gateways: service.listGateways() });
  assert.deepEqual(await value.routes.get('GET /operations')({ query: { limit: '999' } }), { ok: true, operations: service.listOperationActivity({ gatewayId: null, limit: 256 }), limit: 256 });
  const traceContext = { traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-03' };
  const dispatched = await value.routes.get('POST /gateways/:gatewayId/processes')({ params: { gatewayId: 'host-1' }, body: { operationId: 'op-1', executable: '/bin/echo', args: ['hi'], traceContext } });
  assert.equal(dispatched.operationId, 'op-1'); assert.deepEqual(calls[0], ['exec', 'host-1', { operationId: 'op-1', executable: '/bin/echo', args: ['hi'], traceContext }]);
  await assert.rejects(value.routes.get('POST /gateways/:gatewayId/processes')({ params: { gatewayId: 'host-1' }, body: { operationId: 'bad-trace', executable: '/bin/echo', traceContext: { traceparent: 'invalid' } } }), /trace_context_invalid/);
  await assert.rejects(value.routes.get('POST /gateways/:gatewayId/processes')({ params: { gatewayId: 'host-1' }, body: { operationId: 'both', command: 'echo hi', executable: '/bin/echo' } }), /command_and_executable_mutually_exclusive/);
  await assert.rejects(value.routes.get('POST /gateways/:gatewayId/processes')({ params: { gatewayId: 'host-1' }, body: { operationId: 'bad-args', executable: '/bin/echo', args: ['hi', 1] } }), /args_invalid/);
  await value.routes.get('POST /gateways/:gatewayId/operations/:operationId/cancel')({ params: { gatewayId: 'host-1', operationId: 'op-1' } });
  assert.deepEqual(calls[1], ['cancel', 'host-1', 'op-1']);
  await assert.rejects(value.routes.get('POST /gateways/:gatewayId/processes')({ params: { gatewayId: 'host-1' }, body: { executable: '/bin/echo' } }), /operation_id_invalid/);
});

test('administers controller trust and TLS through secrets without returning material and declares restart lifecycle', async () => {
  const value = await readyHarness();
  assert.deepEqual((await value.routes.get('GET /controller')({})).controller.tls, { configured: false, ready: false, keyConfigured: false, certConfigured: false, caConfigured: false });
  assert.deepEqual(await value.routes.get('PUT /controller')({ body: { enabled: true, host: '0.0.0.0', port: 8443 } }), { ok: true, controller: { enabled: true, host: '0.0.0.0', port: 8443 }, restartRequired: true });
  const tlsResult = await value.routes.get('PUT /controller/tls')({ body: { key: 'PRIVATE', cert: 'CERT', ca: 'CA' } });
  assert.equal(tlsResult.ok, true); assert.equal(tlsResult.restartRequired, true); assert.match(tlsResult.warning, /cannot diagnose a remote pin mismatch/); assert.equal(JSON.stringify(tlsResult).includes('PRIVATE'), false);
  const enrolled = await value.routes.get('PUT /gateway-trust/:gatewayId')({ params: { gatewayId: 'host-1' }, body: { controllerId: 'controller-a', secret: 'shared-secret' } });
  assert.deepEqual(enrolled, { ok: true, gateway: { gatewayId: 'host-1', controllerId: 'controller-a', status: 'approved', approved: true, revoked: false, trusted: true, method: 'hmac' }, restartRequired: true });
  assert.equal(value.secretValues.get('controller.gateway.host-1'), 'shared-secret');
  const listed = await value.routes.get('GET /gateway-trust')({}); assert.deepEqual(listed.gateways, [{ gatewayId: 'host-1', controllerId: 'controller-a', status: 'approved', approved: true, revoked: false, trusted: true, method: 'hmac' }]); assert.equal(JSON.stringify(listed).includes('shared-secret'), false);
  assert.deepEqual(await value.routes.get('DELETE /gateway-trust/:gatewayId')({ params: { gatewayId: 'host-1' } }), { ok: true, gateway: { gatewayId: 'host-1', controllerId: 'controller-a', status: 'revoked', approved: false, revoked: true, trusted: false, method: 'hmac' }, restartRequired: true }); assert.equal(value.secretValues.has('controller.gateway.host-1'), false);
  assert.deepEqual((await value.routes.get('GET /gateway-trust')({})).gateways, []);
  value.values.set('controllerGateways', [{ gatewayId: 'paired-node', controllerId: 'controller-a' }]);
  value.secretValues.set('controller.gateway.publicKey.paired-node', 'PUBLIC-KEY');
  assert.deepEqual((await value.routes.get('GET /gateway-trust')({})).gateways, [{ gatewayId: 'paired-node', controllerId: 'controller-a', status: 'approved', approved: true, revoked: false, trusted: true, method: 'ed25519' }]);
  assert.equal(JSON.stringify(await value.routes.get('GET /gateway-trust')({})).includes('PUBLIC-KEY'), false);
  await value.routes.get('DELETE /controller/tls')({}); assert.equal(value.secretValues.has('controller.tls.key'), false);
  await assert.rejects(value.routes.get('PUT /gateway-trust/:gatewayId')({ params: { gatewayId: 'bad/id' }, body: { secret: 'x' } }), /target_id_invalid/);
  await assert.rejects(value.routes.get('PUT /controller/tls')({ body: { key: '', cert: 'CERT' } }), /controller_tls_credentials_required/);
});

test('registers a process controller without changing legacy routes and unregisters it on close', async () => {
  const value = harness();
  const service = { state: () => ({}), listLiveGateways: () => [], dispatchProcessExec() {}, dispatchCancel() {}, close() { service.closed = true; } };
  let controller; let unregistered = false;
  const lifecycle = await activate({ ...value, controllerService: service, processExecution: { registerController(candidate) { controller = candidate; return () => { unregistered = true; }; } } });
  assert.equal(typeof controller.executeProcess, 'function');
  assert.equal(value.routes.has('GET /targets'), true);
  lifecycle.close();
  assert.equal(unregistered, true);
  assert.equal(service.closed, true);
});

test('process controller validates and forwards W3C trace context outside process data', async () => {
  let received;
  const service = {
    async dispatchProcessExec(_gatewayId, params) {
      received = params;
      return { accepted: { operationId: params.operationId }, events: [{ type: 'process.terminal', operationId: params.operationId, evidence: { type: 'process.result', exitCode: 0, stdout: '', stderr: '' } }], response: { ok: true, result: { operationId: params.operationId, outcome: { type: 'process.result', exitCode: 0, stdout: '', stderr: '' } } } };
    },
    async dispatchCancel() {},
  };
  const traceContext = { traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01', tracestate: 'vendor=value' };
  await createProcessController(service).executeProcess({ operationId: 'shell-trace', targetId: 'host-1', parentRunId: 'run', toolCallId: 'call', traceContext, process: { command: 'printf ok' } });
  assert.deepEqual(received.traceContext, traceContext);
  assert.equal(received.command, 'printf ok');
  await assert.rejects(createProcessController(service).executeProcess({ operationId: 'shell-bad-trace', targetId: 'host-1', traceContext: { traceparent: 'invalid' }, process: { command: 'printf ok' } }), /trace_context_invalid/);
});

test('process controller dispatches correlated shell command and maps terminal evidence', async () => {
  const calls = [];
  const evidence = { type: 'process.result', cwd: '/repo', exitCode: 0, signal: null, timedOut: false, cancelled: false, truncated: false, durationMs: 12, stdout: 'ok\n', stderr: '' };
  const service = {
    async dispatchProcessExec(gatewayId, params) {
      calls.push(['exec', gatewayId, params]);
      return { accepted: { operationId: params.operationId }, events: [{ type: 'process.terminal', operationId: params.operationId, evidence }], response: { ok: true, result: { operationId: params.operationId, outcome: evidence } } };
    },
    async dispatchCancel(gatewayId, operationId) { calls.push(['cancel', gatewayId, operationId]); },
  };
  const result = await createProcessController(service).executeProcess({ operationId: 'shell-abc', targetId: 'host-1', parentRunId: 'run-1', toolCallId: 'call-1', process: { command: 'printf ok', cwd: '/repo', env: { A: 'b' }, timeoutMs: 42 } });
  assert.deepEqual(calls, [['exec', 'host-1', { operationId: 'shell-abc', command: 'printf ok', cwd: '/repo', env: { A: 'b' }, timeoutMs: 42 }]]);
  assert.deepEqual(result, { tool: 'shell_exec', ok: true, command: 'printf ok', reason: null, cwd: '/repo', exitCode: 0, signal: null, timedOut: false, cancelled: false, killed: false, durationMs: 12, stdout: 'ok\n', stderr: '', stdoutTruncated: false, stderrTruncated: false, stdoutOriginalChars: 3, stderrOriginalChars: 0, error: null, artifacts: null, operationId: 'shell-abc', targetId: 'host-1' });
});

test('process controller preserves git executable argv through gateway dispatch', async () => {
  const evidence = { type: 'process.result', cwd: '/repo', exitCode: 0, stdout: '## main\n', stderr: '', cancelled: false, timedOut: false };
  let params;
  const controller = createProcessController({
    async dispatchProcessExec(_gatewayId, value) {
      params = value;
      return { accepted: { operationId: value.operationId }, events: [{ type: 'process.terminal', operationId: value.operationId, evidence }], response: { ok: true, result: { operationId: value.operationId, outcome: evidence } } };
    },
    dispatchCancel() {},
  });
  const result = await controller.executeProcess({ operationId: 'git-status', targetId: 'host-1', process: { executable: 'git', args: ['status', '--short', '--branch'], cwd: '/repo' } });
  assert.deepEqual(params, { operationId: 'git-status', executable: 'git', args: ['status', '--short', '--branch'], cwd: '/repo' });
  assert.equal(result.command, 'git status --short --branch');
  assert.equal(result.stdout, '## main\n');
});

test('process controller uses response outcome for replay and rejects failed or uncorrelated evidence', async () => {
  const request = { operationId: 'shell-replay', targetId: 'host-1', process: { command: 'false' } };
  const evidence = { type: 'process.result', exitCode: 7, stdout: '', stderr: 'no', cancelled: false, timedOut: false };
  const replay = createProcessController({ dispatchProcessExec: async () => ({ response: { ok: true, result: { operationId: 'shell-replay', replay: true, outcome: evidence } } }), dispatchCancel() {} });
  assert.equal((await replay.executeProcess(request)).ok, false);
  const failed = createProcessController({ dispatchProcessExec: async () => ({ response: { ok: false, error: { code: 'operation_id_conflict', operationId: 'shell-replay' } } }), dispatchCancel() {} });
  await assert.rejects(failed.executeProcess(request), (error) => error.code === 'operation_id_conflict');
  const mismatch = createProcessController({ dispatchProcessExec: async () => ({ response: { ok: true, result: { operationId: 'other', outcome: evidence } } }), dispatchCancel() {} });
  await assert.rejects(mismatch.executeProcess(request), (error) => error.code === 'gateway_operation_id_mismatch');
});

test('process controller propagates AbortSignal cancellation with the same operation id', async () => {
  const calls = []; let resolveDispatch;
  const service = {
    dispatchProcessExec: (gatewayId, params) => (calls.push(['exec', gatewayId, params.operationId]), new Promise((resolve) => { resolveDispatch = resolve; })),
    dispatchCancel: async (gatewayId, operationId) => { calls.push(['cancel', gatewayId, operationId]); },
  };
  const abort = new AbortController();
  const pending = createProcessController(service).executeProcess({ operationId: 'shell-cancel', targetId: 'host-1', process: { command: 'sleep 10' } }, { abortSignal: abort.signal });
  await new Promise((resolve) => setImmediate(resolve));
  abort.abort();
  assert.deepEqual(calls.slice(0, 2), [['exec', 'host-1', 'shell-cancel'], ['cancel', 'host-1', 'shell-cancel']]);
  const evidence = { type: 'process.result', exitCode: null, signal: 'SIGTERM', stdout: '', stderr: '', cancelled: true, timedOut: false };
  resolveDispatch({ response: { ok: true, result: { operationId: 'shell-cancel', outcome: evidence } } });
  const result = await pending;
  assert.equal(result.cancelled, true); assert.equal(result.ok, false);
});

test('controller service starts only from encrypted secrets, never exposes them, redacts dispatch evidence, and closes listener', async () => {
  const value = harness(); value.settings.set('controller', { enabled: true, host: '127.0.0.1', port: 7443 }); value.settings.set('controllerGateways', [{ gatewayId: 'host-1', controllerId: 'controller' }]);
  value.secrets.set('controller.gateway.host-1', 'shared-secret'); value.secrets.set('controller.tls.key', 'private-key'); value.secrets.set('controller.tls.cert', 'certificate');
  let options; let closed = false;
  const service = await createControllerService({
    settings: value.settings, secrets: value.secrets,
    listenerFactory: (entry) => {
      options = entry;
      return Object.assign(new EventEmitter(), { listen() { this.emit('listening'); }, close() { closed = true; }, listLiveGateways: () => [], dispatchWithRecovery: async (_gatewayId, method) => { assert.equal(method, 'process.exec'); return { response: { result: { diagnostic: 'shared-secret' } } }; } });
    },
  });
  assert.deepEqual(service.state(), { enabled: true, host: '127.0.0.1', port: 7443, running: true, tls: { configured: true, ready: true, keyConfigured: true, certConfigured: true, caConfigured: false, source: 'configured', createdAt: null, expiresAt: null, rotateAfter: null, host: null } }); assert.equal(options.gateways[0].secret, 'shared-secret'); assert.equal(JSON.stringify(service.state()).includes('secret'), false);
  assert.equal(JSON.stringify(await service.dispatchProcessExec('host-1', { operationId: 'op-1' })).includes('shared-secret'), false); await service.close(); assert.equal(closed, true);
});

test('operation correlation survives controller recreation and permits identical replay only', async () => {
  const { settings } = harness();
  const request = { operationId: 'op-durable', parentRunId: 'run-1', toolCallId: 'call-1', gatewayId: 'gw-1' };
  const params = { operationId: 'op-durable', command: 'echo durable' };
  await createOperationCorrelationStore(settings).begin(request, 'process', params);
  const recovered = createOperationCorrelationStore(settings);
  assert.equal((await recovered.get('op-durable')).state, 'dispatching');
  assert.equal((await recovered.begin(request, 'process', params)).requestDigest, (await recovered.get('op-durable')).requestDigest);
  const traceA = { traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01' };
  const traceB = { traceparent: '00-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-bbbbbbbbbbbbbbbb-01' };
  await recovered.begin(request, 'process', { ...params, traceContext: traceA });
  await recovered.begin(request, 'process', { ...params, traceContext: traceB });
  await assert.rejects(recovered.begin(request, 'process', { ...params, command: 'echo different' }), /operation_correlation_conflict/);
  await recovered.terminal('op-durable', { response: { result: { operationId: 'op-durable', replay: true, outcome: { exitCode: 0 } } } });
  assert.deepEqual((await recovered.get('op-durable')).terminalReference.replay, true);
  assert.equal((await recovered.get('op-durable')).parentRunId, 'run-1');
});


test('enabled controller generates long-lived host-bound TLS into secrets and exposes metadata only', async () => {
  const value = harness(); value.settings.set('controller', { enabled: true, host: 'controller.example.test', port: 7443 });
  let options;
  const service = await createControllerService({ settings: value.settings, secrets: value.secrets, listenerFactory: (entry) => (options = entry, Object.assign(new EventEmitter(), { listen() { this.emit('listening'); }, close() {}, listLiveGateways: () => [] })) });
  const state = service.state();
  assert.equal(state.running, true); assert.equal(state.tls.source, 'generated');
  assert.equal(state.tls.host, 'controller.example.test'); assert.equal(typeof state.tls.expiresAt, 'string');
  assert.equal(state.tls.rotateAfter < state.tls.expiresAt, true);
  assert.match(value.secretValues.get('controller.tls.key'), /PRIVATE KEY/); assert.match(value.secretValues.get('controller.tls.cert'), /CERTIFICATE/);
  assert.equal(value.values.get('controllerTlsMetadata').fingerprintSha256, crypto.createHash('sha256').update(new crypto.X509Certificate(options.serverOptions.cert).raw).digest('hex'));
  assert.match(options.serverOptions.cert, /CERTIFICATE/); assert.equal(JSON.stringify(state).includes('PRIVATE KEY'), false); assert.equal(JSON.stringify(state).includes('CERTIFICATE'), false);
  service.close();
});

test('async correlation serializes concurrent writes without losing records', async () => {
  const { settings } = harness();
  const store = createOperationCorrelationStore(settings);
  await Promise.all(Array.from({ length: 8 }, (_, index) => store.begin({
    operationId: `op-${index}`, parentRunId: 'run', toolCallId: `call-${index}`, gatewayId: 'host-1',
  }, 'process', { operationId: `op-${index}`, command: `echo ${index}` })));
  const records = await settings.get('controllerOperations', []);
  assert.equal(records.length, 8);
  assert.deepEqual(new Set(records.map((record) => record.operationId)), new Set(Array.from({ length: 8 }, (_, index) => `op-${index}`)));
});

test('pairing persistence failures are caught opaquely without secret or raw error logging', async () => {
  const value = harness();
  value.values.set('controller', { enabled: true, host: '127.0.0.1', port: 7443 });
  value.secretValues.set('controller.tls.key', 'private-key');
  value.secretValues.set('controller.tls.cert', 'certificate');
  let pairingHandler; const logs = [];
  value.settings.set = async (name, stored) => {
    if (name === 'pendingNodeGoblinPairings') throw new Error(`raw failure ${JSON.stringify(stored)}`);
    value.values.set(name, structuredClone(stored)); return stored;
  };
  const service = await createControllerService({
    settings: value.settings, secrets: value.secrets, logger: { error: (message) => logs.push(message) },
    listenerFactory: () => ({ listen() {}, close() {}, on(name, handler) { if (name === 'gatewayPairingPending') pairingHandler = handler; } }),
  });
  pairingHandler({ gatewayId: 'host-1', publicKey: 'DO-NOT-LOG', status: 'pending' });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(logs, ['Node Goblin pairing persistence failed: pairing_persistence_failed']);
  assert.equal(JSON.stringify(logs).includes('DO-NOT-LOG'), false);
  await service.close();
});

test('controller preserves structured filesystem failures and operation arguments', async () => {
  let seen;
  const outcome = { tool: 'files_list', ok: false, dirPath: '/repo/file', error: 'ENOTDIR', diagnostic: { code: 'ENOTDIR', message: 'ENOTDIR' } };
  const service = {
    async dispatchFilesystem(gatewayId, params) { seen = { gatewayId, params }; return { accepted: { operationId: params.operationId }, response: { ok: true, result: { operationId: params.operationId, outcome } } }; },
    async dispatchProcessExec() {}, async dispatchCancel() {},
  };
  const result = await createProcessController(service).executeNativeFilesystem({ operationId: 'fs-controller-1', targetId: 'host-1', parentRunId: 'run-1', toolCallId: 'call-1', operation: { tool: 'files_list', arguments: { dirPath: '/repo/file', maxDepth: 2 } } });
  assert.equal(seen.params.tool, 'files_list');
  assert.deepEqual(seen.params.arguments, { dirPath: '/repo/file', maxDepth: 2 });
  assert.equal(result.ok, false);
  assert.equal(result.error, 'ENOTDIR');
  assert.equal(result.operationId, 'fs-controller-1');
});

test('pairing approval persists trust before auth.ok commit and survives controller recreation', async () => {
  const value = harness();
  await value.settings.set('controller', { enabled: true, host: '127.0.0.1', port: 7443 });
  await value.secrets.set('controller.tls.key', 'private-key');
  await value.secrets.set('controller.tls.cert', 'certificate');
  await value.settings.set('pendingControllerPairings', [{ gatewayId: 'fresh-node', controllerId: 'controller', publicKey: 'PUBLIC', pairingCode: 'AAAA-BBBB-CCCC', nonce: 'nonce', status: 'pending' }]);
  const order = [];
  const pairing = { gatewayId: 'fresh-node', controllerId: 'controller', publicKey: 'PUBLIC', pairingCode: 'AAAA-BBBB-CCCC', nonce: 'nonce', status: 'pending' };
  const listener = { on() {}, listen() {}, close() {}, listPending: () => [pairing], preparePendingApproval: () => pairing,
    commitPendingApproval() { order.push(['commit', value.secretValues.get('controller.gateway.publicKey.fresh-node'), value.values.get('controllerGateways')]); return { ...pairing, status: 'approved' }; },
    listLiveGateways: () => [] };
  const originalSet = value.settings.set;
  value.settings.set = async (name, stored) => { order.push(['settings', name]); return originalSet(name, stored); };
  const originalSecretSet = value.secrets.set;
  value.secrets.set = async (name, stored) => { order.push(['secret', name]); return originalSecretSet(name, stored); };
  const service = await createControllerService({ settings: value.settings, secrets: value.secrets, listenerFactory: () => listener });
  const approved = await service.approvePairing('fresh-node');
  assert.equal(approved.status, 'approved');
  const outputEpoch = value.values.get('controllerGateways')[0].outputEpoch;
  assert.match(outputEpoch, /^[a-f0-9-]{36}$/);
  assert.deepEqual(order.find((entry) => entry[0] === 'commit'), ['commit', 'PUBLIC', [{ gatewayId: 'fresh-node', controllerId: 'controller', channelBinding: true, outputEpoch }]]);
  const recreated = await createControllerService({ settings: value.settings, secrets: value.secrets, listenerFactory: (options) => ({ ...listener, options }) });
  assert.deepEqual((await value.settings.get('controllerGateways'))[0], { gatewayId: 'fresh-node', controllerId: 'controller', channelBinding: true, outputEpoch });
  assert.equal(await value.secrets.get('controller.gateway.publicKey.fresh-node'), 'PUBLIC');
  service.close(); recreated.close();
});

test('pairing persistence failure leaves live pairing pending and sends no approval', async () => {
  const value = harness();
  await value.settings.set('controller', { enabled: true, host: '127.0.0.1', port: 7443 });
  await value.secrets.set('controller.tls.key', 'private-key'); await value.secrets.set('controller.tls.cert', 'certificate');
  const pairing = { gatewayId: 'fresh-node', controllerId: 'controller', publicKey: 'DO-NOT-LOG', pairingCode: 'AAAA-BBBB-CCCC', nonce: 'nonce', status: 'pending' };
  let committed = false;
  const listener = { on() {}, listen() {}, close() {}, listPending: () => [pairing], preparePendingApproval: () => pairing,
    commitPendingApproval() { committed = true; }, listLiveGateways: () => [] };
  const normalSet = value.settings.set;
  value.settings.set = async (name, stored) => { if (name === 'controllerGateways') throw new Error('raw private failure DO-NOT-LOG'); return normalSet(name, stored); };
  const service = await createControllerService({ settings: value.settings, secrets: value.secrets, listenerFactory: () => listener });
  await assert.rejects(service.approvePairing('fresh-node'), (error) => error.code === 'pairing_persistence_failed' && error.message === 'pairing_persistence_failed');
  assert.equal(committed, false);
  assert.deepEqual(listener.listPending(), [pairing]);
  assert.equal(await value.secrets.get('controller.gateway.publicKey.fresh-node'), null);
  service.close();
});

test('revoke clears durable trust, both credential forms, pending pairing, and live state idempotently', async () => {
  const value = await readyHarness();
  value.values.set('controllerGateways', [{ gatewayId: 'node', controllerId: 'controller' }]);
  value.values.set('pendingNodeGoblinPairings', [{ gatewayId: 'node', publicKey: 'NODE-PUBLIC', status: 'pending' }, { gatewayId: 'other', publicKey: 'OTHER-PUBLIC', status: 'pending' }]);
  value.secretValues.set('controller.gateway.node', 'SECRET'); value.secretValues.set('controller.gateway.publicKey.node', 'PUBLIC');
  const revoke = value.routes.get('DELETE /gateway-trust/:gatewayId');
  await revoke({ params: { gatewayId: 'node' } });
  await revoke({ params: { gatewayId: 'node' } });
  assert.deepEqual(value.values.get('controllerGateways'), []);
  assert.deepEqual(value.values.get('pendingNodeGoblinPairings'), []); // invalid restored identities are discarded
  assert.equal(value.secretValues.has('controller.gateway.node'), false);
  assert.equal(value.secretValues.has('controller.gateway.publicKey.node'), false);
  assert.deepEqual(await value.settings.get('controllerTrustMutations'), []);
});

// Real listener state machine, inert sockets and host stores: no network required.
import { GatewayControllerListener } from '../gateway/lib/controller-listener.mjs';
import { controllerIdentity, signPairing } from '../gateway/lib/pairing.mjs';

async function trustFixture(value = harness()) {
  value.values.set('controller', { enabled: true });
  value.secretValues.set('controller.tls.key', 'key'); value.secretValues.set('controller.tls.cert', 'cert');
  let listener;
  const service = await createControllerService({ ...value, listenerFactory(options) {
    listener = new GatewayControllerListener({ ...options, tlsServer: () => Object.assign(new EventEmitter(), { listen() {}, close() {} }) });
    return listener;
  } });
  function pair(id) {
    const socket = Object.assign(new EventEmitter(), { writable: true, destroyed: false, writes: [], setEncoding() {}, write(data) { this.writes.push(JSON.parse(data)); return true; }, destroy() { this.destroyed = true; this.emit('close'); } });
    socket.getCertificate = () => ({ raw: Buffer.from('test-controller-cert') });
    const connection = listener.onSocket(socket);
    const node = controllerIdentity();
    connection.onAuthMessage({ type: 'auth.response', channelBinding: 'tls-cert-sha256', gatewayId: id, controllerId: 'controller', nodePublicKey: node.publicKey, pairingSignature: signPairing(node, connection.nonce, id, listener.pairingIdentity.publicKey, connection.tlsFingerprint) });
    return { socket, connection };
  }
  return { ...value, service, listener, pair };
}

test('concurrent different-gateway approvals retain membership and restart credentials', async () => {
  const f = await trustFixture();
  f.pair('one'); f.pair('two');
  await Promise.all([f.service.approvePairing('one'), f.service.approvePairing('two')]);
  assert.deepEqual((await f.settings.get('controllerGateways')).map((v) => v.gatewayId).sort(), ['one', 'two']);
  assert.deepEqual(await f.settings.get('pendingNodeGoblinPairings'), []);
  const restarted = await trustFixture(f);
  assert.deepEqual([...restarted.listener.gatewayRecords.keys()].sort(), ['one', 'two']);
});

for (const interruption of ['disconnect', 'reject', 'revoke', 'settings-reject']) test(`approval interrupted by ${interruption} cannot leave trusted restart state`, async () => {
  const f = await trustFixture(); const { socket } = f.pair('node');
  const originalSet = f.secrets.set; let release; let entered;
  const blocked = new Promise((resolve) => { entered = resolve; });
  f.secrets.set = async (key, value) => {
    if (key === 'controller.gateway.publicKey.node') { entered(); await new Promise((resolve) => { release = resolve; }); }
    return originalSet(key, value);
  };
  const approval = f.service.approvePairing('node');
  await blocked;
  let mutation;
  if (interruption === 'settings-reject') {
    const [row] = await f.service.settingsRows('pending');
    mutation = f.service.rejectPairing('node', row.actionKey);
  }
  if (interruption === 'disconnect') socket.destroy();
  if (interruption === 'reject') mutation = f.service.rejectPairing('node');
  if (interruption === 'revoke') mutation = f.service.revokeGateway('node');
  release();
  await assert.rejects(approval, /pairing_persistence_failed/);
  // Rollback revoked the challenge; the queued action must not adopt another.
  if (interruption === 'settings-reject') await assert.rejects(mutation, /gateway_action_stale/);
  else await mutation;
  assert.equal(socket.writes.some((m) => m.type === 'auth.ok'), false);
  const restarted = await trustFixture(f);
  assert.equal(restarted.listener.gatewayRecords.has('node'), false);
});

test('restart excludes uncertain durable approval even if rollback writes fail', async () => {
  const f = await trustFixture(); f.pair('node');
  const normal = f.settings.set;
  f.settings.set = async (key, value) => {
    if (key === 'pendingNodeGoblinPairings') throw new Error('disk failure');
    if (key === 'controllerGateways' && value.length === 0) throw new Error('rollback failure');
    return normal(key, value);
  };
  await assert.rejects(f.service.approvePairing('node'), /pairing_persistence_failed/);
  const restarted = await trustFixture(f);
  assert.equal(restarted.listener.gatewayRecords.has('node'), false);
});

for (const kind of ['process', 'filesystem']) {
  for (const duringPersistence of [false, true]) {
    test(`${kind} refuses cancellation ${duringPersistence ? 'during persistence' : 'before correlation'}`, async () => {
      const abort = new AbortController();
      const calls = [];
      if (!duringPersistence) abort.abort();
      const service = { dispatchProcessExec() { calls.push('process'); }, dispatchFilesystem() { calls.push('filesystem'); }, dispatchCancel() { calls.push('cancel'); } };
      const operationStore = { async begin() { calls.push('begin'); abort.abort(); } };
      const controller = createProcessController(service, { operationStore });
      const request = { operationId: 'abort-admission', targetId: 'host-1', process: { command: 'true' }, operation: { tool: 'files_write', arguments: {} } };
      await assert.rejects(controller[kind === 'process' ? 'executeProcess' : 'executeNativeFilesystem'](request, { abortSignal: abort.signal }), { name: 'AbortError' });
      assert.deepEqual(calls, duringPersistence ? ['begin'] : []);
    });
  }
}

test('filesystem cancellation after dispatch targets the owning operation', async () => {
  const abort = new AbortController();
  const calls = []; let complete;
  const controller = createProcessController({
    dispatchProcessExec() {},
    dispatchFilesystem(_gateway, params) { calls.push(params.operationId); return new Promise(resolve => { complete = resolve; }); },
    dispatchCancel(gateway, operationId) { calls.push([gateway, operationId]); return Promise.resolve(); },
  });
  const pending = controller.executeNativeFilesystem({ operationId: 'fs-cancel', targetId: 'host-1', operation: { tool: 'files_write', arguments: {} } }, { abortSignal: abort.signal });
  await new Promise(resolve => setImmediate(resolve));
  abort.abort();
  assert.deepEqual(calls, ['fs-cancel', ['host-1', 'fs-cancel']]);
  complete({ response: { ok: true, result: { operationId: 'fs-cancel', outcome: { tool: 'files_write', ok: false } } } });
  await pending;
});

function startupHarness() {
  const value = harness();
  value.values.set('controller', { enabled: true });
  value.secretValues.set('controller.tls.key', 'key');
  value.secretValues.set('controller.tls.cert', 'cert');
  return value;
}

test('activation waits for listener readiness before registering providers or routes', async () => {
  const value = startupHarness();
  const listener = Object.assign(new EventEmitter(), { listen() {}, close() {} });
  const service = await createControllerService({ ...value, listenerFactory: () => listener });
  let registered = false, activated = false;
  const pending = activate({ ...value, controllerService: service, processExecution: {
    registerController() { registered = true; return () => {}; },
  } }).then(result => { activated = true; return result; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(activated, false); assert.equal(registered, false); assert.equal(value.routes.size, 0);
  listener.emit('listening');
  const lifecycle = await pending;
  assert.equal(registered, true); assert.equal(service.state().tls.ready, true);
  await lifecycle.close();
  await assert.rejects(service.ready(), { code: 'controller_listener_closed' });
});

test('async bind failure rejects activation after cleanup with safe OS reason and no late revival', async () => {
  const value = startupHarness(); const logs = []; let cleaned = false, finishCleanup;
  const listener = Object.assign(new EventEmitter(), { listen() {}, close() {
    return new Promise(resolve => { finishCleanup = () => { cleaned = true; resolve(); }; });
  } });
  const service = await createControllerService({ ...value, listenerFactory: () => listener, logger: { error: message => logs.push(message) } });
  const pending = activate({ ...value, controllerService: service });
  listener.emit('listenerError', Object.assign(new Error('secret exception'), { code: 'EADDRINUSE', secret: 'secret payload' }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(cleaned, false); assert.equal(value.routes.size, 0);
  finishCleanup();
  await assert.rejects(pending, error => error.code === 'controller_listener_start_failed' && error.reason === 'EADDRINUSE'
    && error.message === error.code && !JSON.stringify(error).includes('secret'));
  assert.equal(cleaned, true); assert.equal(service.state().reason, 'EADDRINUSE');
  assert.equal(JSON.stringify(logs).includes('secret'), false); assert.match(logs[0], /EADDRINUSE/);
  listener.emit('listening'); assert.equal(service.state().running, false);
  const controller = createProcessController(service);
  for (const kind of ['process', 'filesystem']) {
    const request = kind === 'process' ? { process: { command: 'true' } } : { operation: { tool: 'files_inspect', arguments: { path: '/' } } };
    await assert.rejects(controller[kind === 'process' ? 'executeProcess' : 'executeNativeFilesystem']({ operationId: kind, targetId: 'host', ...request }),
      { code: 'controller_listener_start_failed', reason: 'EADDRINUSE' });
  }
});

for (const mode of ['timeout', 'close', 'server-close', 'throw']) {
  test(`startup ${mode} rejects readiness, cleans up, and cannot revive`, async () => {
    const value = startupHarness(); let closes = 0;
    const listener = Object.assign(new EventEmitter(), { listen() {
      if (mode === 'throw') throw Object.assign(new Error('private-key'), { code: 'private-code' });
    }, close() { closes++; } });
    const logs = [];
    const service = await createControllerService({ ...value, listenerFactory: () => listener, startupTimeoutMs: 10, logger: { error: message => logs.push(message) } });
    const expected = mode === 'timeout' ? 'controller_listener_start_timeout' : mode === 'throw' ? 'controller_listener_start_failed' : 'controller_listener_closed';
    const rejected = assert.rejects(service.ready(), error => error.code === expected && error.reason === undefined && error.message === expected);
    if (mode === 'close') await service.close();
    if (mode === 'server-close') listener.emit('close');
    await rejected; assert.equal(closes, 1);
    listener.emit('listening'); assert.equal(service.state().running, false);
    await service.close();
    assert.equal(JSON.stringify(logs).includes('private'), false);
  });
}

test('real loopback occupied port rejects activation; released port becomes ready', async t => {
  const occupied = net.createServer();
  await new Promise((resolve, reject) => { occupied.once('error', reject); occupied.listen(0, '127.0.0.1', resolve); });
  t.after(() => new Promise(resolve => occupied.close(resolve)));
  const value = harness();
  value.values.set('controller', { enabled: true, host: '127.0.0.1', port: occupied.address().port });
  // Default service generates real TLS credentials in the in-memory secret store.
  const logs = [];
  const service = await createControllerService({ ...value, logger: { error: message => logs.push(message) } });
  t.after(() => service.close());
  await assert.rejects(activate({ ...value, controllerService: service }), { code: 'controller_listener_start_failed', reason: 'EADDRINUSE' });
  assert.equal(value.routes.size, 0); assert.equal(service.state().running, false);
  assert.match(logs[0], /EADDRINUSE/);
  await new Promise(resolve => occupied.close(resolve));
  const replacement = await createControllerService(value);
  t.after(() => replacement.close());
  const lifecycle = await activate({ ...value, controllerService: replacement });
  assert.equal(replacement.state().running, true);
  await lifecycle.close();
});

test('terminal correlation retention bounds history without pruning unresolved operations', async () => {
  const value = harness();
  const store = createOperationCorrelationStore(value.settings, { terminalLimit: 3 });
  const request = (id) => ({ operationId: id, targetId: 'gateway-1', parentRunId: 'run', toolCallId: id });
  await store.begin(request('unresolved'), 'process', { command: 'echo pending' });
  for (let index = 0; index < 20; index++) {
    const id = `done-${index}`;
    await store.begin(request(id), 'process', { command: 'echo done' });
    await store.terminal(id, { response: { result: { operationId: id, outcome: {} } } });
  }
  assert.equal(value.values.get('controllerOperations').length, 4);
  assert.equal((await store.get('unresolved')).state, 'dispatching');
  assert.equal((await store.get('done-19')).state, 'terminal');
  const restored = createOperationCorrelationStore(value.settings, { terminalLimit: 3 });
  assert.equal((await restored.get('unresolved')).operationId, 'unresolved');
});

test('legacy credential mutation refuses key-paired identities without misleading success or writes', async () => {
  const value = await readyHarness();
  value.values.set('controllerGateways', [{ gatewayId: 'paired-node', controllerId: 'controller-a' }]);
  value.secretValues.set('controller.gateway.publicKey.paired-node', 'PUBLIC-KEY');
  await assert.rejects(value.routes.get('PUT /gateway-trust/:gatewayId')({ params: { gatewayId: 'paired-node' }, body: { secret: 'new-secret' } }), /gateway_credential_method_ed25519/);
  assert.equal(value.secretValues.has('controller.gateway.paired-node'), false);
  assert.equal((await value.routes.get('GET /gateway-trust')({})).gateways[0].method, 'ed25519');
});

test('newly saved controller shared secrets redact dynamic dispatch responses without restart', async () => {
  const value = harness(); value.values.set('controller', { enabled: true });
  value.secretValues.set('controller.tls.key', 'key'); value.secretValues.set('controller.tls.cert', 'cert');
  const service = await createControllerService({ ...value, listenerFactory: () => Object.assign(new EventEmitter(), {
    listen() { this.emit('listening'); }, close() {}, revokeGateway() {},
    dispatchWithRecovery: async () => ({ response: { result: { stdout: 'new-secret old-secret' } } }),
  }) });
  await service.setGatewayTrust({ gatewayId: 'node', controllerId: 'controller' }, 'old-secret');
  await service.setGatewayTrust({ gatewayId: 'node', controllerId: 'controller' }, 'new-secret');
  const result = await service.dispatchProcessExec('node', {});
  assert.equal(result.response.result.stdout, '[redacted] [redacted]');
  service.close();
});

test('durable pending collection is validated and bounded even when listener is disabled', async () => {
  const value = harness(); const publicKey = controllerIdentity().publicKey;
  value.values.set('pendingNodeGoblinPairings', Array.from({ length: 300 }, (_, i) => ({ gatewayId: `node-${i}`, controllerId: 'controller', publicKey, status: 'pending', oversizedMetadata: 'x'.repeat(1000) })).concat([{ gatewayId: '../bad', publicKey, status: 'pending' }]));
  const service = await createControllerService(value);
  assert.equal((await service.listPendingPairings()).length, 256);
  assert.equal(value.values.get('pendingNodeGoblinPairings').length, 256);
  assert.equal(JSON.stringify(value.values.get('pendingNodeGoblinPairings')).includes('oversizedMetadata'), false);
  service.close();
});

test('authenticated telemetry delivery failure logs host identity and safe reason only', async () => {
  const value = harness();
  await value.settings.set('controller', { enabled: true });
  await value.secrets.set('controller.tls.key', 'key'); await value.secrets.set('controller.tls.cert', 'cert');
  const warnings = [];
  const listener = Object.assign(new EventEmitter(), {
    listen() { this.emit('listening'); }, close() {},
    dispatchTelemetryConfiguration: async () => { throw Object.assign(new Error('secret-token collector details'), { code: 'secret-token' }); },
  });
  const service = await createControllerService({ settings: value.settings, secrets: value.secrets, listenerFactory: () => listener, logger: { warn: (message) => warnings.push(message) } });
  listener.emit('gatewayAuthenticated', { gatewayId: 'host-1', connection: { state: 'ready' } });
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(warnings, ['Node Goblin telemetry configuration failed: gateway="host-1" reason=gateway_configuration_failed']);
  assert.equal(warnings.join('').includes('secret-token'), false);
  service.close();
});

test('trusted provider sends private telemetry only after correlation; public process route cannot select it', async () => {
  const { createProcessController, createOperationCorrelationStore } = await import('./index.mjs');
  const marker = 'fake-private-otel-token';
  const privateConfig = { enabled: true, endpoint: 'https://collector.example', headers: `authorization=${marker}` };
  const saved = new Map(); const sent = []; const correlations = [];
  const settings = { async get(k, fallback) { return saved.get(k) ?? fallback; }, async set(k, v) { saved.set(k, structuredClone(v)); } };
  const store = createOperationCorrelationStore(settings);
  const operationStore = { async begin(r, kind, params) { correlations.push(structuredClone({ request: r, params })); return store.begin(r, kind, params); }, terminal: (...args) => store.terminal(...args) };
  const service = { async dispatchProcessExec(_gateway, params) { sent.push(params); return { response: { ok: true, result: { operationId: params.operationId,
    outcome: { type: 'process.result', exitCode: 0, stdout: 'ok', stderr: '' } } } }; },
    async dispatchFilesystem(_gateway, params) { sent.push(params); return { response: { ok: true, result: { operationId: params.operationId,
      outcome: { tool: 'files_inspect', ok: true } } } }; }, dispatchCancel() {} };
  const controller = createProcessController(service, { operationStore });
  const base = { targetId: 'gw', parentRunId: 'run', toolCallId: 'call', telemetryConfiguration: privateConfig };
  const p = await controller.executeProcess({ ...base, operationId: 'p', process: { command: 'true' } });
  const f = await controller.executeNativeFilesystem({ ...base, operationId: 'f', operation: { tool: 'files_inspect', arguments: { path: '/tmp' } } });
  assert.deepEqual(sent.map(item => item.telemetryConfiguration), [privateConfig, privateConfig]);
  assert.equal(JSON.stringify([p, f, correlations, [...saved]]).includes(marker), false);
  assert.equal(correlations.every(value => value.request.telemetryConfiguration === undefined && value.params.telemetryConfiguration === undefined), true);
  const publicCalls = [];
  const publicService = { state: () => ({}), listLiveGateways: () => [], close() {},
    dispatchProcessExec: async (_gateway, body) => (publicCalls.push(body), { ok: true }), dispatchCancel() {} };
  const api = await readyHarness({ controllerService: publicService });
  await api.routes.get('POST /gateways/:gatewayId/processes')({ params: { gatewayId: 'gw' },
    body: { operationId: 'public', command: 'true', telemetryConfiguration: privateConfig } });
  assert.equal(publicCalls[0].telemetryConfiguration, undefined);
  assert.equal(JSON.stringify(publicCalls).includes(marker), false);
});

test('controller strips structured telemetry echoes and preserves ordinary gateway content', async () => {
  const token = 'private_otel_secret';
  const tlsKey = 'private_otel_key\nsecond_line';
  const config = { enabled: true, endpoint: 'https://collector-private.example', headers: `authorization=Bearer%20${token},stream-name=on,sampling=true,x-stream=streamvalue`,
    environmentTls: { traces: { clientKey: tlsKey } } };
  const ordinary = `ordinary configuration true on streamvalue ${config.endpoint}`;
  const command = `printf '${ordinary}'`;
  const metadata = { on: 'configuration', true: 'true', streamvalue: 'streamvalue', endpoint: config.endpoint };
  const traceContext = { traceparent: '00-0123456789abcdef0123456789abcdef-0123456789abcdef-01', tracestate: 'vendor=value' };
  const { settings, values } = harness();
  const store = createOperationCorrelationStore(settings);
  const sent = []; const terminals = [];
  const operationStore = { begin: (...args) => store.begin(...args), async terminal(id, dispatch) {
    terminals.push(structuredClone(dispatch)); return store.terminal(id, dispatch);
  } };
  const service = {
    async dispatchProcessExec(_gateway, params) {
      sent.push(structuredClone(params));
      const input = params.command;
      if (input === 'throw') throw Object.assign(new Error(`raw error ${token}`), { code: token, context: params });
      if (input === 'throw-known') throw Object.assign(new Error('gateway disconnected'), { code: 'gateway_disconnected' });
      if (input === 'response-error') return { response: { ok: false, error: { code: 'operation_id_conflict', operationId: params.operationId, received: params } } };
      if (input === 'response-private-error') return { response: { ok: false, error: { code: token, operationId: params.operationId, received: params } } };
      const evidence = { type: 'process.result', exitCode: 0, stdout: 'safe process output', stderr: '',
        metadata: { traceContext: params.traceContext, echoes: [{ telemetryConfiguration: params.telemetryConfiguration }] } };
      if (input === command) { evidence.stdout = ordinary; evidence.stderr = ordinary; }
      return { accepted: { operationId: params.operationId }, events: [{ type: 'process.terminal', operationId: params.operationId, evidence }],
        response: { ok: true, result: { operationId: params.operationId, outcome: evidence, received: params } } };
    },
    async dispatchFilesystem(_gateway, params) {
      sent.push(structuredClone(params));
      const input = params.arguments.path;
      if (input === '/throw') throw Object.assign(new Error(`raw error ${token}`), { code: token, context: params });
      if (input === '/throw-known') throw Object.assign(new Error('gateway disconnected'), { code: 'gateway_disconnected' });
      if (input === '/response-error') return { response: { ok: false, error: { code: 'operation_id_conflict', operationId: params.operationId, received: params } } };
      if (input === '/response-private-error') return { response: { ok: false, error: { code: token, operationId: params.operationId, received: params } } };
      const outcome = { tool: params.tool, ok: true, path: input, exists: true, warnings: ['safe warning'],
        received: params, evidence: [{ traceContext: params.traceContext, telemetryConfiguration: params.telemetryConfiguration }] };
      if (input === '/ordinary') { outcome.content = ordinary; outcome.metadata = metadata; }
      return { accepted: { operationId: params.operationId }, response: { ok: true, result: { operationId: params.operationId, outcome } } };
    },
    dispatchCancel() {},
  };
  const controller = createProcessController(service, { operationStore });
  const hostileProtected = createProcessController({ dispatchCancel() {}, dispatchProcessExec() {
    return { response: { ok: false, error: { code: 'protected_delivery_binding_invalid', message: token, operationId: token, payload: { protectedValues: { TOKEN: token } } } } };
  } });
  await assert.rejects(hostileProtected.executeProcess({ operationId: 'protected-error', targetId: 'host-1', process: { command: 'true' }, protectedValues: { TOKEN: token } }),
    error => error.code === 'protected_delivery_binding_invalid' && error.message === error.code && !JSON.stringify(error).includes(token));
  const base = { targetId: 'host-1', parentRunId: 'run', toolCallId: 'call', telemetryConfiguration: config, traceContext };
  const p = await controller.executeProcess({ ...base, operationId: 'p-safe', process: { command: 'safe' } });
  const f = await controller.executeNativeFilesystem({ ...base, operationId: 'f-safe', operation: { tool: 'files_inspect', arguments: { path: '/safe' } } });
  assert.deepEqual(sent.map(value => value.telemetryConfiguration), [config, config]);
  assert.equal(p.stdout, 'safe process output'); assert.equal(p.exitCode, 0);
  assert.equal(f.exists, true); assert.deepEqual(f.warnings, ['safe warning']);
  assert.deepEqual(f.received.traceContext, traceContext); assert.deepEqual(f.evidence[0].traceContext, traceContext);
  assert.equal(f.received.telemetryConfiguration, undefined); assert.equal(f.evidence[0].telemetryConfiguration, undefined);
  assert.equal(JSON.stringify([p, f, terminals, [...values]]).includes(token), false);
  assert.equal(JSON.stringify([p, f, terminals, [...values]]).includes('private_otel_key'), false);
  const processContent = await controller.executeProcess({ ...base, operationId: 'p-ordinary', process: { command } });
  assert.equal(processContent.command, command); assert.equal(processContent.stdout, ordinary); assert.equal(processContent.stderr, ordinary);
  const fileContent = await controller.executeNativeFilesystem({ ...base, operationId: 'f-ordinary',
    operation: { tool: 'files_read', arguments: { path: '/ordinary', note: ordinary } } });
  assert.equal(fileContent.content, ordinary); assert.equal(fileContent.received.arguments.note, ordinary);
  assert.deepEqual(fileContent.metadata, metadata); assert.equal(fileContent.received.telemetryConfiguration, undefined);
  assert.equal(fileContent.evidence[0].telemetryConfiguration, undefined);
  for (const [mode, code] of [['throw', 'gateway_dispatch_failed'], ['throw-known', 'gateway_disconnected']]) {
    await assert.rejects(controller.executeNativeFilesystem({ ...base, operationId: `f-${mode}`,
      operation: { tool: 'files_inspect', arguments: { path: `/${mode}` } } }),
      error => error.code === code && error.message === code && !JSON.stringify(error).includes(token));
    await assert.rejects(controller.executeProcess({ ...base, operationId: `p-${mode}`, process: { command: mode } }),
      error => error.code === code && error.message === code && !JSON.stringify(error).includes(token));
  }
  for (const kind of ['process', 'filesystem']) {
    for (const [mode, expected] of [['response-error', 'operation_id_conflict'], ['response-private-error', 'gateway_dispatch_failed']]) {
      const request = kind === 'process' ? { process: { command: mode } } : { operation: { tool: 'files_inspect', arguments: { path: `/${mode}` } } };
      await assert.rejects(controller[kind === 'process' ? 'executeProcess' : 'executeNativeFilesystem']({ ...base, operationId: `${kind}-${mode}`, ...request }),
        error => error.code === expected && error.message === expected && error.envelope === undefined && !JSON.stringify(error).includes(token));
    }
  }
  assert.equal(JSON.stringify([terminals, [...values]]).includes(token), false);
  assert.equal(JSON.stringify([terminals, [...values]]).includes('private_otel_key'), false);
});

// Exercise the real listener buffer and service, with an inert transport.
async function archiveFixture(activityLimit = 256) {
  const value = harness();
  value.values.set('controller', { enabled: true });
  value.secretValues.set('controller.tls.key', 'not-a-real-key');
  value.secretValues.set('controller.tls.cert', 'not-a-real-cert');
  let listener;
  const service = await createControllerService({ ...value, listenerFactory(options) {
    listener = new GatewayControllerListener({ ...options, activityLimit, tlsServer: () => {
      const server = new EventEmitter();
      server.listen = () => server.emit('listening');
      server.close = (callback) => callback?.();
      return server;
    } });
    return listener;
  } });
  const lifecycle = await activate({ ...value, controllerService: service });
  function dispatch(gatewayId, operationId, startedAt, extra = {}) {
    const pending = { requestId: `request-${operationId}`, method: 'process.exec', operationId, startedAt, ...extra };
    listener.recordDispatch(gatewayId, pending);
    return pending;
  }
  return { ...value, service, listener, lifecycle, archive: value.routes.get('GET /operations/archive'), dispatch };
}

const archiveIds = (page) => page.operations.map((entry) => entry.operationId);
const archiveError = (code) => (error) => error.message === code && error.statusCode === 400;

test('archive pages all real retained activity with deterministic ties, filters, and safe projection', async () => {
  const f = await archiveFixture(1000);
  try {
    let last;
    for (let i = 0; i < 1005; i++) {
      last = f.dispatch(i % 2 ? 'host-a' : 'host-b', `op-${String(i).padStart(4, '0')}`, '2025-07-04T12:00:00.000Z', {
        command: 'private-command', env: { TOKEN: 'private-token' }, protectedValues: { VALUE: 'private-binding' },
      });
    }
    f.listener.recordResponse('host-b', last, { ok: false, error: { code: 'private-token exception text' },
      result: { outcome: { stdout: 'private-stdout', stderr: 'private-stderr' } } });
    const before = f.listener.snapshotOperationActivity();
    assert.equal(before.operations.length, 1000);
    assert.equal(before.maxEntries, 1000);
    assert.equal(f.listener.listOperationActivity().length, 50);
    assert.equal(f.routes.get('GET /operations')({ query: { limit: '999' } }).operations.length, 256);
    const base = { date: '2025-07-04', timeZone: 'UTC', limit: '200' };
    const pages = []; let cursor;
    do {
      const page = f.archive({ query: { ...base, ...(cursor ? { cursor } : {}) } });
      assert.deepEqual(page.history, { source: 'controller_listener_activity', available: true, complete: false, volatile: true,
        retainedEntries: 1000, maxEntries: 1000, matchedEntries: 1000, lostOnRestart: true, evictsOldestUpdated: true, clearedOnGatewayRevocation: true });
      assert.equal(page.hasMore, page.nextCursor !== null);
      pages.push(page); cursor = page.nextCursor;
    } while (cursor);
    assert.equal(pages.length, 5);
    const found = pages.flatMap((page) => page.operations);
    const expected = before.operations.slice().sort((a, b) => {
      for (const key of ['startedAt', 'gatewayId', 'operationId']) if (a[key] !== b[key]) return a[key] > b[key] ? -1 : 1;
      return 0;
    });
    assert.deepEqual(found.map(({ gatewayId, operationId }) => [gatewayId, operationId]), expected.map(({ gatewayId, operationId }) => [gatewayId, operationId]));
    assert.equal(new Set(found.map(({ gatewayId, operationId }) => `${gatewayId}/${operationId}`)).size, 1000);
    assert.equal(found.some((entry) => entry.operationId === 'op-0004'), false);
    assert.equal(found.find((entry) => entry.operationId === 'op-1004').terminalOutcome, 'failed');
    for (const secret of ['private-command', 'private-token', 'private-binding', 'private-stdout', 'private-stderr']) assert.equal(JSON.stringify(pages).includes(secret), false);
    assert.deepEqual(Object.keys(found[0]).sort(), ['durationMs', 'endedAt', 'gatewayId', 'kind', 'operationId', 'reconnectRequired', 'replay', 'startedAt', 'state', 'terminalOutcome'].sort());
    const filtered = f.archive({ query: { ...base, gatewayId: 'host-a', q: 'OP-0999' } });
    assert.deepEqual(archiveIds(filtered), ['op-0999']);
    assert.equal(filtered.history.retainedEntries, 1000);
    assert.equal(filtered.history.matchedEntries, 1);
    assert.deepEqual(archiveIds(f.archive({ query: { ...base, gatewayId: 'host-b', q: 'op-0999' } })), []);
    assert.deepEqual(archiveIds(f.archive({ query: { ...base, q: 'private-command' } })), []);
    const searchBase = { ...base, gatewayId: 'host-a', q: 'PROCESS', limit: 1 };
    const firstSearch = f.archive({ query: searchBase });
    assert.equal(firstSearch.history.matchedEntries, 500);
    assert.equal(firstSearch.hasMore, true);
    assert.notEqual(archiveIds(firstSearch)[0], archiveIds(f.archive({ query: { ...searchBase, cursor: firstSearch.nextCursor } }))[0]);
    assert.throws(() => f.archive({ query: { ...searchBase, gatewayId: 'host-b', cursor: firstSearch.nextCursor } }), archiveError('archive_cursor_invalid'));
    assert.throws(() => f.archive({ query: { ...searchBase, q: 'filesystem', cursor: firstSearch.nextCursor } }), archiveError('archive_cursor_invalid'));
    assert.deepEqual(f.listener.snapshotOperationActivity(), before);
    found[0].operationId = 'changed-by-caller';
    assert.deepEqual(f.listener.snapshotOperationActivity(), before);
  } finally { await f.lifecycle.close(); }
});

test('archive selects local calendar dates across DST boundaries and fractional offsets', async () => {
  const f = await archiveFixture();
  try {
    for (const [id, time] of [
      ['spring-before', '2024-03-10T04:59:59.999Z'], ['spring-first', '2024-03-10T05:00:00.000Z'],
      ['spring-pre-jump', '2024-03-10T06:59:59.999Z'], ['spring-post-jump', '2024-03-10T07:00:00.000Z'],
      ['spring-last', '2024-03-11T03:59:59.999Z'], ['spring-after', '2024-03-11T04:00:00.000Z'],
      ['fall-before', '2024-11-03T03:59:59.999Z'], ['fall-first', '2024-11-03T04:00:00.000Z'],
      ['fall-repeat-one', '2024-11-03T05:30:00.000Z'], ['fall-repeat-two', '2024-11-03T06:30:00.000Z'],
      ['fall-last', '2024-11-04T04:59:59.999Z'], ['fall-after', '2024-11-04T05:00:00.000Z'],
      ['kathmandu-before', '2024-06-14T18:14:59.999Z'], ['kathmandu-first', '2024-06-14T18:15:00.000Z'],
      ['kathmandu-last', '2024-06-15T18:14:59.999Z'], ['kathmandu-after', '2024-06-15T18:15:00.000Z'],
    ]) f.dispatch('host', id, time);
    const before = f.listener.snapshotOperationActivity();
    assert.deepEqual(archiveIds(f.archive({ query: { date: '2024-03-10', timeZone: 'America/New_York' } })), ['spring-last', 'spring-post-jump', 'spring-pre-jump', 'spring-first']);
    assert.deepEqual(archiveIds(f.archive({ query: { date: '2024-11-03', timeZone: 'America/New_York' } })), ['fall-last', 'fall-repeat-two', 'fall-repeat-one', 'fall-first']);
    assert.deepEqual(archiveIds(f.archive({ query: { date: '2024-06-15', timeZone: 'Asia/Kathmandu' } })), ['kathmandu-last', 'kathmandu-first']);
    assert.deepEqual(archiveIds(f.archive({ query: { date: '2024-06-15', timeZone: 'UTC' } })), ['kathmandu-after', 'kathmandu-last']);
    assert.deepEqual(f.listener.snapshotOperationActivity(), before);
  } finally { await f.lifecycle.close(); }
});

test('archive rejects malformed, changed-scope, forged, and stale cursor requests', async () => {
  const f = await archiveFixture();
  const base = { date: '2024-02-29', timeZone: 'UTC', limit: '1' };
  try {
    f.dispatch('host-a', 'one', '2024-02-29T03:00:00.000Z');
    f.dispatch('host-a', 'two', '2024-02-29T04:00:00.000Z');
    const first = f.archive({ query: base });
    assert.deepEqual(archiveIds(first), ['two']);
    assert.equal(first.hasMore, true);
    for (const date of [undefined, '']) {
      const all = f.archive({ query: { ...base, date } });
      assert.deepEqual(archiveIds(all), ['two']);
      assert.equal(all.hasMore, true);
      assert.deepEqual(archiveIds(f.archive({ query: { ...base, date, cursor: all.nextCursor } })), ['one']);
    }
    for (const date of ['2023-02-29', '2024-04-31', '2024-2-01', '0000-01-01', '2024-13-01', '2024-02-29Z'])
      assert.throws(() => f.archive({ query: { ...base, date } }), archiveError('archive_date_invalid'));
    for (const timeZone of [undefined, '', 'Invalid/Zone', '+05:30', 'UTC ', 123])
      assert.throws(() => f.archive({ query: { ...base, timeZone } }), archiveError('archive_time_zone_invalid'));
    for (const limit of ['', '0', '-1', '201', '1.2', '1e2', '9007199254740992'])
      assert.throws(() => f.archive({ query: { ...base, limit } }), archiveError('archive_limit_invalid'));
    for (const q of [42, 'x'.repeat(201)]) assert.throws(() => f.archive({ query: { ...base, q } }), archiveError('archive_query_invalid'));
    assert.throws(() => f.archive({ query: { ...base, gatewayId: 'bad/id' } }), archiveError('target_id_invalid'));
    const tampered = first.nextCursor.slice(0, -1) + (first.nextCursor.endsWith('A') ? 'B' : 'A');
    for (const cursor of ['', 'broken', 'e30.abc', tampered, 1])
      assert.throws(() => f.archive({ query: { ...base, cursor } }), archiveError('archive_cursor_invalid'));
    for (const changed of [{ date: '2024-02-28' }, { timeZone: 'America/New_York' }, { gatewayId: 'host-a' }, { q: 'one' }])
      assert.throws(() => f.archive({ query: { ...base, ...changed, cursor: first.nextCursor } }), archiveError('archive_cursor_invalid'));
    assert.deepEqual(archiveIds(f.archive({ query: { ...base, limit: '200', cursor: first.nextCursor } })), ['one']);
    const eastern = { ...base, date: '2024-02-28', timeZone: 'US/Eastern' };
    const easternFirst = f.archive({ query: eastern });
    assert.equal(easternFirst.hasMore, true);
    assert.deepEqual(archiveIds(f.archive({ query: { ...eastern, timeZone: 'America/New_York', cursor: easternFirst.nextCursor } })), ['one']);
    await activate({ ...f, controllerService: f.service });
    assert.throws(() => f.routes.get('GET /operations/archive')({ query: { ...base, cursor: first.nextCursor } }), archiveError('archive_cursor_invalid'));
  } finally { await f.lifecycle.close(); }
});

test('keyset continues after its anchor is evicted and excludes newer rows from later pages', async () => {
  const f = await archiveFixture(3);
  try {
    const a = f.dispatch('host', 'a', '2025-01-01T01:00:00.000Z');
    f.dispatch('host', 'b', '2025-01-01T02:00:00.000Z');
    f.dispatch('host', 'c', '2025-01-01T03:00:00.000Z');
    const base = { date: '2025-01-01', timeZone: 'UTC', limit: 2 };
    const first = f.archive({ query: base });
    assert.deepEqual(archiveIds(first), ['c', 'b']);
    f.listener.recordResponse('host', a, { ok: true, result: { outcome: { exitCode: 0 } } });
    f.dispatch('host', 'd', '2025-01-01T04:00:00.000Z'); // Evict b, the cursor anchor.
    const next = f.archive({ query: { ...base, cursor: first.nextCursor } });
    assert.deepEqual(archiveIds(next), ['a']);
    assert.equal(next.hasMore, false); assert.equal(next.nextCursor, null);
    f.listener.revokeGateway('host');
    const revoked = f.archive({ query: base });
    assert.deepEqual(revoked.operations, []);
    assert.equal(revoked.history.retainedEntries, 0);
    assert.equal(revoked.history.clearedOnGatewayRevocation, true);
  } finally { await f.lifecycle.close(); }
});

test('archive reports an unavailable listener without consulting durable correlations', async () => {
  const f = await readyHarness();
  f.values.set('controllerOperations', [{ operationId: 'durable-is-not-history', state: 'terminal' }]);
  assert.deepEqual(f.routes.get('GET /operations/archive')({ query: { date: '2025-01-01', timeZone: 'UTC' } }), {
    ok: true, operations: [], nextCursor: null, hasMore: false,
    history: { source: 'controller_listener_activity', available: false, complete: false, volatile: true,
      retainedEntries: 0, maxEntries: null, matchedEntries: 0, lostOnRestart: true, evictsOldestUpdated: true, clearedOnGatewayRevocation: true },
  });
});


test('controller discovers current approved targets without leaking trust material', async t => {
  const value = harness();
  await value.settings.set('controllerGateways', [
    {gatewayId:'worker-online', status:'approved'},
    {gatewayId:'worker-offline', status:'approved'},
    {gatewayId:'revoked', status:'revoked'},
    {gatewayId:'untrusted'},
    {gatewayId:'interrupted', status:'approved'},
  ]);
  await value.settings.set('controllerTrustMutations', ['interrupted']);
  await value.secrets.set('controller.gateway.worker-online', 'do-not-disclose');
  const service = await createControllerService(value);
  t.after(() => service.close());
  const controller = createProcessController(service);
  assert.deepEqual(await controller.listHosts(), [
    {id:'worker-offline', name:'worker-offline'},
    {id:'worker-online', name:'worker-online'},
  ]);
  assert.equal(await controller.describeHost('worker-offline'), null);
  await value.settings.set('controllerGateways', [{gatewayId:'new-approval', status:'approved'}]);
  assert.deepEqual(await controller.listHosts(), [{id:'new-approval',name:'new-approval'}], 'read current trust, not activation snapshot');
  await value.settings.set('controllerGateways', []);
  assert.deepEqual(await controller.listHosts(), []);
});

test('registered execution provider exposes listHosts and preserves exact advertised targets', async () => {
  const value = harness(); let controller;
  const expected = [{id:'worker',name:'Worker'}];
  const service = {state:()=>({}),listLiveGateways:()=>[],listHosts:async()=>expected,
    dispatchProcessExec(){},dispatchCancel(){},close(){}};
  const lifecycle = await activate({...value,controllerService:service,
    processExecution:{registerController(c){controller=c;return ()=>{};}}});
  try { assert.deepEqual(await controller.listHosts(), expected); }
  finally { await lifecycle.close(); }
  await assert.rejects(createProcessController({dispatchProcessExec(){},dispatchCancel(){}}).listHosts(), /remote_host_listing_unsupported/);
});


test('disabled controller activates without binding and preserves controller dispatch errors', async () => {
  const value = harness();
  const service = await createControllerService({ ...value, listenerFactory() { throw new Error('must not bind'); } });
  await service.ready();
  const lifecycle = await activate({ ...value, controllerService: service });
  assert.equal(service.state().enabled, false);
  assert.equal(service.state().running, false);
  await assert.rejects(createProcessController(service).executeProcess({ operationId: 'disabled', targetId: 'host', process: { command: 'true' } }),
    { code: 'controller_not_running' });
  await assert.rejects(value.routes.get('POST /gateways/:gatewayId/operations/:operationId/cancel')({ params: { gatewayId: 'host', operationId: 'disabled' } }),
    { code: 'controller_not_running', statusCode: 503 });
  await lifecycle.close();
});

test('controller dispatch sanitizer retains fixed categories and rejects arbitrary reasons', async () => {
  for (const code of ['controller_listener_start_failed', 'controller_listener_start_timeout', 'controller_listener_closed', 'controller_tls_generation_failed', 'controller_tls_credentials_missing']) {
    const controller = createProcessController({ dispatchCancel() {}, dispatchProcessExec() {
      throw Object.assign(new Error('secret exception'), { code, reason: 'secret reason', payload: 'secret payload' });
    } });
    await assert.rejects(controller.executeProcess({ operationId: code, targetId: 'host', process: { command: 'true' } }), error =>
      error.code === code && error.message === code && error.reason === undefined && !JSON.stringify(error).includes('secret'));
  }
});

test('Settings trust snapshots reject stale same-ID replacement and duplicate identities without touching peers', async () => {
  const value = await readyHarness();
  const route = name => value.routes.get(name);
  const params = { gatewayId: 'Host.' + 'X'.repeat(249) + '_' };
  const list = async () => (await route('GET /gateway-trust')({ query: { actions: '1' } })).gateways;
  const put = route('PUT /gateway-trust/:gatewayId');
  const remove = route('DELETE /gateway-trust/:gatewayId');
  const body = { secret: 'fixture' };
  await put({ params: { gatewayId: 'healthy' }, body });
  await put({ params, body });
  const [healthy, long] = await list();
  assert.match(long.actionKey, /^[a-f0-9]{64}$/);
  const query = { actionKey: long.actionKey };
  await put({ params, query, body: { secret: 'replacement' } });
  await assert.rejects(remove({ params, query }), /gateway_action_stale/);
  await assert.rejects(put({ params, query, body }), /gateway_action_stale/);
  assert.equal(value.secretValues.get(`controller.gateway.${params.gatewayId}`), 'replacement');
  const current = (await list())[1];
  const rows = value.values.get('controllerGateways');
  rows.push({ ...rows[1] });
  await assert.rejects(remove({ params, query: { actionKey: current.actionKey } }), /gateway_action_stale/);
  rows.pop();
  await remove({ params, query: { actionKey: current.actionKey } });
  assert.deepEqual(await list(), [healthy]);
});

test('pending action cannot approve or reject a replacement challenge for the same ID', async () => {
  const h = harness();
  await h.settings.set('controller', { enabled: true, host: '127.0.0.1', port: 7443 });
  await h.secrets.set('controller.tls.key', 'fixture'); await h.secrets.set('controller.tls.cert', 'fixture');
  const row = { gatewayId: 'Host.name-', controllerId: 'control', status: 'pending', publicKey: 'synthetic', nonce: 'first' };
  let writes = 0;
  const listener = { on() {}, listen() {}, close() {}, listPending: () => [row], preparePendingApproval: () => row,
    commitPendingApproval() { writes++; return true; }, rejectPending() { writes++; return row; } };
  const service = await createControllerService({ ...h, listenerFactory: () => listener });
  try {
    const [first] = await service.settingsRows('pending');
    row.nonce = 'second';
    await assert.rejects(service.approvePairing(row.gatewayId, first.actionKey), /gateway_action_stale/);
    await assert.rejects(async () => service.rejectPairing(row.gatewayId, first.actionKey), /gateway_action_stale/);
    assert.equal(writes, 0);
    const [current] = await service.settingsRows('pending');
    await service.approvePairing(row.gatewayId, current.actionKey);
    assert.equal(writes, 1);
  } finally { await service.close(); }
});

test('older hosts explicitly report missing lifecycle without claiming registration', async () => {
  const messages = [];
  await readyHarness({ controllerService: {}, logger: { warn: message => messages.push(message) } });
  assert.match(messages.join(' '), /onDeleted unavailable; lifecycle not registered/);
});

for (const kind of ['process', 'filesystem']) test(`restored ${kind} correlation matches actual gateway journal digest without dispatch`, async () => {
  const { GatewayDaemon } = await import('../gateway/lib/daemon.mjs');
  const { OperationJournal } = await import('../gateway/lib/journal.mjs');
  let rows = [], executions = 0;
  const settings = { get: async () => structuredClone(rows), set: async (_, value) => { rows = structuredClone(value); } };
  const original = { operationId: 'test', modId: 'fixture', targetId: 'fixture', kind,
    requestId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', controllerInstanceId: 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb',
    tool: kind === 'process' ? 'shell_exec' : 'files_read' };
  const method = kind === 'process' ? 'process.exec' : 'filesystem.execute';
  const params = { operationId: 'test', ...(kind === 'process' ? { command: 'unused' } : { tool: 'files_read', arguments: {} }) };
  await createOperationCorrelationStore(settings).begin(original, kind, params, original);
  const daemon = new GatewayDaemon({ journal: new OperationJournal({ stateDir: null }), telemetry: { execute() {
    executions++;
    return kind === 'process' ? { type: 'process.result', exitCode: 0 } : { tool: 'files_read', ok: true };
  } } });
  await daemon.handle({ id: 'first', method, params }, () => {});
  const controller = createProcessController({ dispatchProcessExec: assert.fail, dispatchFilesystem: assert.fail, dispatchCancel: assert.fail,
    async lookupOperationReceipt(target, operationId, requestDigest) {
      const frames = [];
      await daemon.handle({ id: 'lookup', method: 'operation.recover', params: { operationId, requestDigest } }, frame => frames.push(frame));
      return { response: frames[0] };
    } }, { operationStore: createOperationCorrelationStore(settings) });
  assert.deepEqual(await controller.lookupRestoredOperation(original), { ...original, state: 'terminal' });
  assert.equal(executions, 1);
});


test('optional observation preserves values, rejection identity and receiver without payload arguments', async () => {
  const { observer } = await import('./telemetry.mjs');
  const result = { private: 'callback-only' }, error = new Error('dependency failure');
  const instrumentedTelemetry = {
    async observe(phase, fn) {
      assert.equal(this, instrumentedTelemetry);
      assert.equal(arguments.length, 2);
      assert.equal(phase, 'provider');
      assert.equal(typeof fn, 'function');
      return await fn();
    },
  };
  for (const telemetry of [undefined, {}, { observe: null }, instrumentedTelemetry]) {
    const observe = observer(telemetry);
    let calls = 0;
    assert.equal(await observe('provider', async () => { calls++; return result; }), result);
    await assert.rejects(observe('provider', async () => { calls++; throw error; }), actual => actual === error);
    assert.equal(calls, 2);
  }
});

test('Mod controller observes dispatch rejection identity and durable admission failures', async () => {
  const phases = [], rejected = [];
  const telemetry = { async observe(phase, fn) {
    assert.equal(arguments.length, 2); phases.push(phase);
    try { return await fn(); } catch (error) { rejected.push([phase, error]); throw error; }
  } };
  const result = { output: 'callback-only' }, failure = new Error('dependency failed');
  let fail = false, dispatches = 0;
  const service = {
    dispatchProcessExec() { dispatches++; throw Error('must not dispatch'); }, dispatchCancel() {},
    async dispatchCodex() { if (fail) throw failure; return { response: { ok: true, result } }; },
  };
  const h = harness(), operationStore = createOperationCorrelationStore(h.settings, { telemetry });
  const controller = createProcessController(service, { telemetry, operationStore });
  const request = { targetId: 'host-1', method: 'thread.list', params: {} };
  assert.equal(await controller.codexRpc(request), result);
  fail = true;
  await assert.rejects(controller.codexRpc(request), error => error === failure);
  h.settings.set = async () => { throw failure; };
  await assert.rejects(controller.executeProcess({ operationId: 'observe-admission', targetId: 'host-1', process: { command: 'true' } }), error => error === failure);
  assert.equal(dispatches, 0);
  for (const phase of ['dispatch', 'resolve', 'persist', 'admit']) assert(phases.includes(phase), phase);
  for (const phase of ['dispatch', 'persist', 'admit']) assert(rejected.some(([p, error]) => p === phase && error === failure), phase);
});
