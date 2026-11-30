// Explicit cross-repository contract. All listeners, storage and commands are disposable.
// BURROW_CORE_SOURCE_ROOT=/absolute/Core node --test gateway/controller-core-handoff.integration.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFileSync, spawn } from 'node:child_process';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { GatewayDaemon } from './lib/daemon.mjs';
import { CodexProcesses } from './lib/codex-process.mjs';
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

test('installed Node controller rejects updates during native sessions, then hot updates TLS and reconnects saved-trust gateway',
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
    // Real connection-owned children; never launch a paid/live native CLI.
    const nativeProcesses = new CodexProcesses({
      executable: () => process.execPath, claudeExecutable: () => process.execPath, geminiExecutable: () => process.execPath,
      spawnProcess: (exe, args, options) => spawn(exe, ['-e', 'process.stdin.pipe(process.stdout)'], options),
    });
    daemon.codex = nativeProcesses;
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
    // Audit 053a4a54 F1: actual TLS disconnect while an accepted remote
    // operation remains alive. No synthetic child IPC or error classification.
    for (const kind of ['process', 'filesystem']) {
      const controller = registry.get('node-goblin');
      const old = current(), host = old.host, pid = host.child.pid;
      const operationId = `uncertain-${kind}`;
      const filePath = path.join(root, `${kind}-after-disconnect.txt`);
      const request = { operationId, targetId: 'fixture-node', parentRunId: 'run-disconnect', toolCallId: `call-${kind}`,
        ...(kind === 'process' ? { process: { command: `printf once >> '${filePath}'`, cwd: root, timeoutMs: 5000 } }
          : { operation: { tool: 'files_write', arguments: { filePath, content: 'once' } } }) };
      const call = () => kind === 'process' ? controller.executeProcess(request) : controller.executeNativeFilesystem(request);
      const telemetry = daemon.telemetry;
      let release;
      const gate = new Promise(resolve => { release = resolve; });
      let entered = false, executions = 0;
      daemon.telemetry = { ...telemetry, async execute(input) {
        if (input.operationId === operationId) { entered = true; executions++; await gate; }
        return telemetry.execute(input);
      } };
      try {
        const pending = call().then(result => ({ result }), error => ({ error }));
        await until(() => entered && daemon.controllers.has(operationId), `${kind} accepted and gated at gateway`);
        assert.equal(host.activeOperationCount(), 1);
        const count = authentications;
        transport.socket.destroy();
        const outcome = await pending;
        assert.equal(outcome.error?.message, 'gateway_disconnected');
        assert.equal(daemon.controllers.has(operationId), true, 'remote operation survives transport disconnect');
        assert.equal(host.activeOperationCount(), 1, 'correlated transport error is not terminal proof');
        await assert.rejects(lifecycle.transition({ modId: 'node-goblin', installed: true, enabled: true, action: 'update', updateStrategy: 'stop-before-start' }),
          error => error.message === 'mod_busy' && error.statusCode === 409);
        assert.equal(current(), old); assert.equal(host.child.pid, pid); assert.equal(host.child.connected, true);
        assert.equal(registry.get('node-goblin'), controller);
        await until(() => authentications > count && transport.authenticated, `${kind} reconnects without controller replacement`);
        // Existing same-ID reconciliation is deliberate, not an automatic retry.
        // In-progress is not terminal either, and must not release the first call.
        await assert.rejects(call(), /operation_in_progress/);
        assert.ok(host.activeOperationCount() >= 1);
        assert.equal(executions, 1);
        release();
        await until(() => !daemon.controllers.has(operationId) && daemon.journal.inspect(operationId), `${kind} genuine terminal journal entry`);
        assert.equal(host.activeOperationCount() > 0, true, 'unobserved remote completion cannot silently release Core accounting');
        assert.equal((await call()).ok, true, 'validated journal replay reconciles retained identity');
        assert.equal(host.activeOperationCount(), 0);
        assert.equal(executions, 1, 'journal replay never re-executes remote work');
        assert.equal(await fs.readFile(filePath, 'utf8'), 'once');
      } finally { release(); daemon.telemetry = telemetry; }
    }
    for (const runtime of ['codex', 'claude', 'gemini']) {
      const old = current();
      const host = old.host;
      const controller = registry.get('node-goblin');
      const socket = transport.socket;
      const connectionId = transport.connectionId;
      const count = authentications;
      const operationId = `native-handoff-${runtime}`;
      const rpc = (action, params = {}) => controller.codexRpc({ targetId: 'fixture-node', method: `${runtime}.${action}`, params: { operationId, ...params } });
      const params = runtime === 'claude'
        ? { token: 'disposable-test-oauth', args: ['-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose',
          '--allowedTools', 'Bash,Edit,Write,Read,Glob,Grep,NotebookEdit', '--permission-prompts', 'none', '--model', 'claude-sonnet-4-6'] }
        : runtime === 'gemini'
          ? { apiKey: 'disposable-test-key', args: ['-p', 'Echo acceptance test', '--output-format', 'stream-json', '--model', 'gemini-3-pro-preview', '--approval-mode', 'yolo', '--skip-trust'] }
          : {};
      let child;
      try {
        assert.equal(host.activeOperationCount(), 0, `${runtime}: idle before open`);
        // Native validation creates private CLI settings before spawning. Scope
        // those writes to this fixture, even when ambient CLI homes are set.
        const savedEnv = { BURROW_GATEWAY_STATE_DIR: process.env.BURROW_GATEWAY_STATE_DIR, CODEX_HOME: process.env.CODEX_HOME };
        try {
          process.env.BURROW_GATEWAY_STATE_DIR = path.join(root, 'native-state');
          process.env.CODEX_HOME = path.join(root, 'native-state', 'codex');
          assert.deepEqual(await rpc('open', { cwd: root, ...params }), { operationId });
        } finally {
          for (const [name, value] of Object.entries(savedEnv)) {
            if (value === undefined) delete process.env[name]; else process.env[name] = value;
          }
        }
        const session = nativeProcesses.sessions.get(operationId);
        assert.ok(session, `${runtime}: real native session exists`);
        child = session.child;
        assert.ok(child.pid, `${runtime}: native process spawned`);
        assert.equal(session.owner, connectionId, `${runtime}: authenticated connection owns process`);
        assert.equal(session.runtime, runtime);
        assert.equal(host.activeOperationCount(), 1, `${runtime}: Core retains session between RPCs`);
        assert.equal((await rpc('read')).done, false);
        assert.equal(host.activeOperationCount(), 1, `${runtime}: nonterminal read retains session`);
        await assert.rejects(lifecycle.transition({ modId: 'node-goblin', installed: true, enabled: true, action: 'update', updateStrategy: 'stop-before-start' }),
          error => error.message === 'mod_busy' && error.statusCode === 409, `${runtime}: update rejects live native session`);
        assert.equal(current(), old, `${runtime}: original mod preserved`);
        assert.equal(current().host.child, host.child);
        assert.equal(host.child.connected, true);
        assert.equal(registry.get('node-goblin'), controller);
        const assertConnection = () => {
          assert.equal(transport.socket, socket, `${runtime}: original TLS socket preserved`);
          assert.equal(socket.destroyed, false);
          assert.equal(transport.authenticated, true);
          assert.equal(transport.connectionId, connectionId);
          assert.equal(authentications, count, `${runtime}: no reconnect`);
        };
        assertConnection();
        assert.equal(nativeProcesses.sessions.get(operationId), session);
        assert.equal(child.exitCode, null);
        assert.equal(child.signalCode, null);
        const echo = `echo-after-rejected-update-${runtime}\n`;
        assert.equal((await rpc('write', { data: echo })).written, true);
        let output = '';
        await until(async () => {
          const result = await rpc('read');
          assert.equal(result.done, false);
          output += result.data;
          assert.equal(host.activeOperationCount(), 1, `${runtime}: echo retains Core session`);
          return output === echo;
        }, `${runtime} echo after rejected update`);
        assertConnection();
        const closed = await rpc('close'); // EOF, without cancellation or a synthetic terminal response.
        if (!closed.closed) assert.equal(host.activeOperationCount(), 1, `${runtime}: stdin close alone retains session`);
        let terminal;
        await until(async () => {
          terminal = await rpc('read');
          return terminal.done === true;
        }, `${runtime} actual terminal read`);
        assert.equal(terminal.exitCode, 0);
        assert.equal(terminal.signal, null);
        assert.equal(nativeProcesses.sessions.has(operationId), false);
        assert.equal(host.activeOperationCount(), 0, `${runtime}: terminal read releases Core session`);
        assertConnection();
      } finally {
        child ??= nativeProcesses.sessions.get(operationId)?.child;
        nativeProcesses.destroy(operationId);
        if (child) await until(() => child.exitCode !== null || child.signalCode !== null, `${runtime} child cleanup`);
      }
    }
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
