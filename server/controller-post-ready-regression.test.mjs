// Audit 053a4a54 F2. No live listeners, settings, credentials, or native commands.
// Optional real Core child coverage:
// BURROW_CORE_SOURCE_ROOT=/absolute/backend node --test server/controller-post-ready-regression.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { activate, createControllerService } from './index.mjs';
import { GatewayControllerListener } from '../gateway/lib/controller-listener.mjs';

// Exercise the actual listener's server-error -> listenerError and server-close
// -> close adapters. Only the TLS server boundary is substituted.
function serverFixture() {
  const server = new EventEmitter();
  let closes = 0;
  server.listen = () => server.emit('listening');
  server.close = callback => { closes++; server.emit('close'); callback?.(); };
  return { server, get closes() { return closes; } };
}
function store() {
  const values = new Map([['controller', { enabled: true, host: '127.0.0.1', port: 7443 }]]);
  const secrets = new Map([['controller.tls.key', 'fixture-key'], ['controller.tls.cert', 'fixture-cert']]);
  return {
    get: async (name, fallback) => structuredClone(values.has(name) ? values.get(name) : fallback),
    set: async (name, value) => values.set(name, structuredClone(value)), delete: async name => values.delete(name),
    getSecret: async name => secrets.get(name) ?? null, hasSecret: async name => secrets.has(name),
    setSecret: async (name, value) => secrets.set(name, value), clearSecret: async name => secrets.delete(name), close: async () => {},
  };
}
const quiet = { error() {}, warn() {}, info() {}, event() {} };
const turn = () => new Promise(resolve => setImmediate(resolve));
for (const event of ['error', 'close']) {
  test(`post-readiness server ${event} withdraws the activated controller`, async t => {
    const fixture = serverFixture();
    const storage = store();
    const service = await createControllerService({ settings: storage,
      secrets: { get: storage.getSecret, set: storage.setSecret }, logger: quiet,
      listenerFactory: options => new GatewayControllerListener({ ...options, tlsServer: () => fixture.server }) });
    let controller = null, withdrawals = 0;
    const api = Object.fromEntries(['get', 'post', 'put', 'delete'].map(method => [method, () => {}]));
    const lifecycle = await activate({ api, settings: storage, controllerService: service, logger: quiet,
      processExecution: { registerController(value) { controller = value; return () => { withdrawals++; controller = null; }; } } });
    t.after(() => lifecycle.close());
    await service.ready();
    assert.equal(service.state().running, true);
    assert.ok(controller, 'controller registered after actual readiness');
    fixture.server.emit(event, event === 'error' ? Object.assign(new Error('fixture failure'), { code: 'EIO' }) : undefined);
    await turn();
    assert.equal(service.state().running, false);
    assert.equal(controller, null, 'unhealthy listener must withdraw its provider after readiness has settled');
    await lifecycle.close();
    await lifecycle.close();
    assert.equal(withdrawals, 1, 'failure and subsequent intentional cleanup withdraw only once');
    assert.equal(fixture.closes, 1);
  });
}

test('intentional activation close is idempotent and does not report listener failure', async () => {
  const fixture = serverFixture(), storage = store(), errors = [];
  const service = await createControllerService({ settings: storage, secrets: { get: storage.getSecret, set: storage.setSecret },
    logger: { error: message => errors.push(message) },
    listenerFactory: options => new GatewayControllerListener({ ...options, tlsServer: () => fixture.server }) });
  let withdrawals = 0;
  const lifecycle = await activate({ settings: storage, controllerService: service,
    api: Object.fromEntries(['get', 'post', 'put', 'delete'].map(method => [method, () => {}])),
    processExecution: { registerController() { let owned = true; return () => { if (owned) withdrawals++; owned = false; }; } } });
  await Promise.all([lifecycle.close(), lifecycle.close()]);
  await lifecycle.close();
  assert.equal(withdrawals, 1);
  assert.equal(fixture.closes, 1);
  assert.deepEqual(errors, []);
  assert.equal(service.state().running, false);
});

// Test-only fault injection. Ordinary callers must go through the real host
// admission barrier. A child can lose its controller independently of that
// barrier, so trigger its fixture route directly on owned child IPC.
function invokeModFault(mod, routePath) {
  const route = mod.routes.find(row => row.path === routePath);
  if (!route) throw new Error('fixture_fault_route_missing');
  const child = mod.host.child;
  const requestId = `fault-${randomUUID()}`;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => finish(new Error('fixture_fault_timeout')), 5000);
    function finish(error, value) {
      clearTimeout(timer); child.off('message', onMessage);
      error ? reject(error) : resolve(value);
    }
    function onMessage(message) {
      if (message?.type !== 'result' || message.requestId !== requestId) return;
      finish(message.error ? new Error(message.error) : null, message.result);
    }
    child.on('message', onMessage);
    child.send({ type: 'invoke', requestId, routeId: route.routeId || `route-${mod.routes.indexOf(route) + 1}`, request: {} }, error => { if (error) finish(error); });
  });
}

const coreRoot = process.env.BURROW_CORE_SOURCE_ROOT;
for (const event of ['error', 'close']) {
  test(`Core rejects exclusive Node update when server ${event} occurs during awaited catalog publication`,
    { skip: !coreRoot && 'set BURROW_CORE_SOURCE_ROOT to matching Core checkout', timeout: 20000 }, async t => {
      assert.ok(path.isAbsolute(coreRoot));
      const coreImport = file => import(pathToFileURL(path.join(coreRoot, file)).href);
      const [{ createModLifecycleService }, { createExecutionProviderRegistry }] = await Promise.all([
        coreImport('scripts/ui/mod-lifecycle-service.mjs'), coreImport('src/process-execution-router.mjs'),
      ]);
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'node-post-ready-'));
      let lifecycle;
      t.after(async () => { try { await lifecycle?.close(); } finally { await fs.rm(root, { recursive: true, force: true }); } });
      const nodeRoot = fileURLToPath(new URL('..', import.meta.url));
      const install = path.join(root, 'mods', 'node-goblin');
      await fs.mkdir(install, { recursive: true });
      for (const directory of ['server', 'gateway']) await fs.cp(path.join(nodeRoot, directory), path.join(install, directory), { recursive: true });
      const manifest = JSON.parse(await fs.readFile(path.join(nodeRoot, 'burrow.mod.json'), 'utf8'));
      manifest.server = 'fixture.mjs';
      manifest.managedSkills = [];
      await fs.writeFile(path.join(install, 'burrow.mod.json'), JSON.stringify(manifest));
      // Fixture wraps, rather than replaces, real Node activation in Core's child.
      await fs.writeFile(path.join(install, 'fixture.mjs'), `
import { EventEmitter } from 'node:events';
import { activate as activateNode } from './server/index.mjs';
import { GatewayControllerListener } from './gateway/lib/controller-listener.mjs';
export async function activate(context) {
  const server = new EventEmitter();
  server.listen = () => server.emit('listening');
  server.close = callback => { server.emit('close'); callback?.(); };
  context.api.post('/fixture/listener-failure', () => {
    server.emit(${JSON.stringify(event)}, Object.assign(new Error('fixture failure'), { code: 'EIO' }));
    return { ok: true };
  });
  return activateNode({ ...context, listenerFactory: options => new GatewayControllerListener({ ...options, tlsServer: () => server }) });
}
`);
      const registry = createExecutionProviderRegistry();
      let updating = false, publicationReached = false, unhealthy = false;
      lifecycle = createModLifecycleService({ modLoadOptions: {
        runtimeRoot: root, executionProviders: registry, enabledModIds: async () => ['node-goblin'],
        modStoreFactory: async () => store(), logger: quiet,
        modAuthority: { read: async () => ({ grants: ['execution-provider-v1'] }), assertAllowed: async () => {} },
        modCatalogWriter: async candidate => {
          if (!updating) return;
          publicationReached = true;
          assert.equal(registry.get('node-goblin'), null, 'exclusive candidate remains private during publication');
          await assert.rejects(candidate.routes.find(value => value.path === '/controller').handler({}), /mod_busy/, 'ordinary requests remain blocked during publication');
          // Faults happen independently of ordinary agent admissions. Inject
          // through fixture IPC, then observe the actual Node listener state.
          const invoke = (_method, route) => invokeModFault(candidate, route);
          assert.equal((await invoke('GET', '/controller')).controller.running, true, 'candidate was ready before failure');
          await invoke('POST', '/fixture/listener-failure');
          // A second child RPC observes the real service after its failure handler,
          // and lets the preceding unregister IPC reach Core before publication resumes.
          unhealthy = (await invoke('GET', '/controller')).controller.running === false;
        },
      }, logger: quiet, getManagedSkillRoot: async () => path.join(root, 'skills'), managedSkillSynchronizer: { tick: async () => {} } });
      await lifecycle.initialize(); lifecycle.markReady();
      const old = lifecycle.getMods()[0];
      assert.equal(old.status, 'loaded', old.error);
      assert.ok(registry.get('node-goblin'));
      updating = true;
      let failure;
      try { await lifecycle.transition({ modId: 'node-goblin', installed: true, enabled: true, action: 'update', updateStrategy: 'stop-before-start' }); }
      catch (error) { failure = error; }
      assert.equal(publicationReached, true);
      assert.equal(unhealthy, true, 'failure happened after readiness and before publication returned');
      assert.ok(failure, 'update must reject rather than report success for a controller whose listener failed');
      assert.equal(registry.get('node-goblin'), null, 'failed exclusive candidate must never become the active provider');
      assert.equal(lifecycle.getMods()[0], old, 'retain prior lifecycle record for distribution compensation');
      assert.equal(old.status, 'failed', 'exclusive handoff cannot pretend its stopped predecessor is still running');
    });
}
