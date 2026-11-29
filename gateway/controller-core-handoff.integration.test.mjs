// Explicit cross-repository contract. All listeners, storage and commands are disposable.
// BURROW_CORE_SOURCE_ROOT=/absolute/Core node --test gateway/controller-core-handoff.integration.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFileSync } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { GatewayDaemon } from './lib/daemon.mjs';
import { OperationJournal } from './lib/journal.mjs';
import { OutboundGatewayTransport } from './lib/network-transport.mjs';

const coreRoot = process.env.BURROW_CORE_SOURCE_ROOT;
const nodeRoot = fileURLToPath(new URL('..', import.meta.url));
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function until(predicate, label) {
  const deadline = Date.now() + 12000;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(20);
  }
  assert.fail(`timeout: ${label}`);
}
function memoryStore(initial) {
  const settings = new Map(Object.entries(initial.settings));
  const secrets = new Map(Object.entries(initial.secrets));
  return {
    settings, secrets,
    get: async (name, fallback) => structuredClone(settings.has(name) ? settings.get(name) : fallback),
    set: async (name, value) => settings.set(name, structuredClone(value)),
    delete: async name => settings.delete(name),
    getSecret: async name => secrets.get(name) ?? null,
    hasSecret: async name => secrets.has(name),
    setSecret: async (name, value) => secrets.set(name, value),
    clearSecret: async name => secrets.delete(name),
    close: async () => {},
  };
}

test('installed Node controller hot updates close old TLS listener, reconnect saved-trust gateway and execute afterward',
  { skip: !coreRoot ? 'set BURROW_CORE_SOURCE_ROOT to a Core source checkout with dependencies' : false, timeout: 60000 }, async t => {
    assert.ok(path.isAbsolute(coreRoot));
    const coreImport = file => import(pathToFileURL(path.join(coreRoot, file)).href);
    const [{ createModLifecycleService }, { createExecutionProviderRegistry }] = await Promise.all([
      coreImport('scripts/ui/mod-lifecycle-service.mjs'), coreImport('src/process-execution-router.mjs'),
    ]);
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'controller-handoff-tls-'));
    let transport, daemon, lifecycle;
    t.after(async () => {
      try { await transport?.stop({ flushTelemetry: false }); }
      finally {
        try { await daemon?.stop(); }
        finally {
          try { await lifecycle?.close(); }
          finally { await fs.rm(root, { recursive: true, force: true }); }
        }
      }
    });
    const reservation = net.createServer();
    await new Promise((resolve, reject) => { reservation.once('error', reject); reservation.listen(0, '127.0.0.1', resolve); });
    const port = reservation.address().port;
    await new Promise(resolve => reservation.close(resolve));
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
      '-addext', 'subjectAltName=IP:127.0.0.1,DNS:localhost', '-keyout', path.join(root, 'key.pem'), '-out', path.join(root, 'cert.pem')], { stdio: 'ignore' });
    const key = await fs.readFile(path.join(root, 'key.pem'), 'utf8');
    const cert = await fs.readFile(path.join(root, 'cert.pem'), 'utf8');
    const runtimeRoot = path.join(root, 'runtime');
    const install = path.join(runtimeRoot, 'mods', 'node-goblin');
    await fs.mkdir(path.join(install, 'gateway'), { recursive: true });
    const manifest = JSON.parse(await fs.readFile(path.join(nodeRoot, 'burrow.mod.json'), 'utf8'));
    assert.equal(manifest.updateStrategy, 'stop-before-start');
    // Start without the declaration to cover the first update from the old release.
    const oldManifest = { ...manifest }; delete oldManifest.updateStrategy;
    await fs.writeFile(path.join(install, 'burrow.mod.json'), JSON.stringify(oldManifest));
    await fs.cp(path.join(nodeRoot, 'server'), path.join(install, 'server'), { recursive: true });
    await fs.cp(path.join(nodeRoot, 'gateway', 'lib'), path.join(install, 'gateway', 'lib'), { recursive: true });
    await fs.copyFile(path.join(nodeRoot, 'gateway', 'index.mjs'), path.join(install, 'gateway', 'index.mjs'));
    await fs.copyFile(path.join(nodeRoot, 'gateway', 'VERSION'), path.join(install, 'gateway', 'VERSION'));
    const shared = 'disposable-controller-reconnect-credential';
    const store = memoryStore({ settings: { controller: { enabled: true, host: '127.0.0.1', port },
      controllerGateways: [{ gatewayId: 'fixture-node', controllerId: 'controller' }] },
      secrets: { 'controller.gateway.fixture-node': shared, 'controller.tls.key': key, 'controller.tls.cert': cert } });
    const logs = [];
    const logger = { info: (...args) => logs.push(args), warn: (...args) => logs.push(args), error: (...args) => logs.push(args), event: (...args) => logs.push(args) };
    const registry = createExecutionProviderRegistry();
    lifecycle = createModLifecycleService({ modLoadOptions: {
      runtimeRoot, executionProviders: registry, enabledModIds: async () => ['node-goblin'],
      modStoreFactory: async () => store,
      modCatalogWriter: async mod => {
        if (mod.manifest.updateStrategy) assert.equal(registry.get('node-goblin'), null, 'candidate provider private until catalog publication');
      },
      modAuthority: { read: async () => ({ grants: ['execution-provider-v1'] }), assertAllowed: async () => {} }, logger,
    }, logger, getManagedSkillRoot: async () => path.join(root, 'skills'), managedSkillSynchronizer: { tick: async () => {} } });
    await lifecycle.initialize(); lifecycle.markReady();
    const current = () => lifecycle.getMods()[0];
    const controllerState = async () => current().routes.find(route => route.path === '/controller' && route.method === 'GET').handler({});
    assert.equal(current().status, 'loaded', current().error);
    assert.equal((await controllerState()).controller.running, true, 'activation itself establishes listener readiness');
    daemon = new GatewayDaemon({ journal: new OperationJournal({ filePath: path.join(root, 'journal.json') }) });
    transport = new OutboundGatewayTransport({ host: '127.0.0.1', port, gatewayId: 'fixture-node', stateDir: path.join(root, 'trust'),
      enrollmentToken: shared, ca: cert, daemon, reconnectMinMs: 10, reconnectMaxMs: 100 });
    let authentications = 0;
    transport.on('authenticated', () => { authentications++; });
    transport.start();
    await until(() => transport.authenticated, 'initial authenticated TLS connection');
    const trustFiles = await fs.readdir(path.join(root, 'trust'));
    const trustSnapshot = Object.fromEntries(await Promise.all(trustFiles.map(async name => [name, await fs.readFile(path.join(root, 'trust', name), 'utf8')])));
    const identity = store.secrets.get('controller.pairing.identity');
    const gateways = structuredClone(store.settings.get('controllerGateways'));
    const execute = async index => {
      const result = await registry.get('node-goblin').executeProcess({ operationId: `handoff-${index}`, targetId: 'fixture-node', parentRunId: 'test-handoff', toolCallId: `call-${index}`,
        process: { command: `printf 'after-handoff-${index}'`, cwd: root, timeoutMs: 2000 } });
      assert.equal(result.ok, true, JSON.stringify(result));
      assert.equal(result.stdout, `after-handoff-${index}`);
      assert.equal(result.targetId, 'fixture-node');
    };
    await execute(0);
    for (let index = 1; index <= 3; index++) {
      const old = current();
      const oldHost = old.host;
      const count = authentications;
      await fs.writeFile(path.join(install, 'burrow.mod.json'), JSON.stringify(manifest));
      await lifecycle.transition({ modId: 'node-goblin', installed: true, enabled: true, action: 'update', updateStrategy: manifest.updateStrategy });
      assert.equal(oldHost.child.connected, false, 'previous child and listener are closed');
      assert.notEqual(current().host.child.pid, oldHost.child.pid);
      assert.equal(current().status, 'loaded');
      assert.equal((await controllerState()).controller.running, true);
      await until(() => authentications > count && transport.authenticated, `saved-trust reconnect ${index}`);
      await execute(index);
      assert.deepEqual(store.settings.get('controllerGateways'), gateways);
      assert.equal(store.secrets.get('controller.pairing.identity'), identity);
      assert.equal(store.secrets.get('controller.tls.key'), key);
      assert.equal(store.secrets.get('controller.tls.cert'), cert);
    }
    for (const [name, bytes] of Object.entries(trustSnapshot)) assert.equal(await fs.readFile(path.join(root, 'trust', name), 'utf8'), bytes, 'host saved trust unchanged');
    assert.equal(JSON.stringify(logs).includes('EADDRINUSE'), false);
    assert.equal(JSON.stringify(logs).includes('controller_listener_start_failed'), false);
  });
