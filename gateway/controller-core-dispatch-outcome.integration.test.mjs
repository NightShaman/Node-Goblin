// BURROW_CORE_SOURCE_ROOT=/absolute/Core node --test gateway/controller-core-reconciliation.integration.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const coreRoot = process.env.BURROW_CORE_SOURCE_ROOT;
for (const legacy of [false, true]) for (const scenario of ['cancel', 'process-loss', 'filesystem-loss']) test(`installed controller (legacy=${legacy}): ${scenario} before and after dispatch`,
  { skip: !coreRoot, timeout: 15_000 }, async t => {
    assert.ok(path.isAbsolute(coreRoot));
    const coreImport = file => import(pathToFileURL(path.join(coreRoot, file)).href);
    const { createModLifecycleService } = await coreImport('scripts/ui/mod-lifecycle-service.mjs');
    const { cleanupMods } = await coreImport('src/mod-runtime.mjs');
    const { createExecutionProviderRegistry } = await coreImport('src/process-execution-router.mjs');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'installed-operation-reconciliation-'));
    const install = path.join(root, 'mods', 'node-goblin');
    const registry = createExecutionProviderRegistry();
    const lifecycle = createModLifecycleService({ modLoadOptions: {
      runtimeRoot: root, enabledModIds: async () => ['node-goblin'], executionProviders: registry,
      modStoreFactory: async () => ({ close: async () => {} }), modCatalogWriter: async () => {},
      modAuthority: { read: async () => ({ grants: ['execution-provider-v1'] }), assertAllowed: async () => {} },
    }, coreManagedSkills: [], getManagedSkillRoot: async () => path.join(root, 'skills'), managedSkillSynchronizer: { tick: async () => {} } });
    t.after(async () => { try { await cleanupMods(lifecycle.getMods()); } finally { await fs.rm(root, { recursive: true, force: true }); } });
    await fs.mkdir(install, { recursive: true });
    const manifest = JSON.parse(await fs.readFile(new URL('../burrow.mod.json', import.meta.url), 'utf8'));
    await fs.writeFile(path.join(install, 'burrow.mod.json'), JSON.stringify({ ...manifest, server: 'fixture.mjs' }));
    await fs.writeFile(path.join(install, 'fixture.mjs'), `
      import { createProcessController } from ${JSON.stringify(new URL('../server/index.mjs', import.meta.url).href)};
      export function activate(c) {
        let finish = false;
        const calls = [];
        const noOpDispatch = method => async (_target, params) => {
          calls.push(method);
          if (!params.operationId) throw new Error('missing fixture operationId');
          return new Promise(() => {});
        };
        const controller = createProcessController({
          dispatchProcessExec: noOpDispatch('process.exec'), dispatchFilesystem: noOpDispatch('filesystem.execute'),
          dispatchCancel: async () => { calls.push('cancel'); },
          ...(${legacy} ? {} : { recoverOperation: async (_target, method, params) => {
            calls.push('operation.recover');
            const outcome = method === 'process.exec' ? { type: 'process.result', exitCode: 0 } : { tool: params.tool, ok: true };
            const receipt = { operationId: finish ? params.operationId : 'wrong-operation', replay: true, outcome };
            return { response: { ok: true, result: receipt } };
          } }),
        });
        c.api.get('/fixture', () => ({ body: calls }));
        c.api.post('/fixture', () => { finish = true; return { body: true }; });
        return c.processExecution.registerController(controller);
      }
    `);
    await lifecycle.initialize(); lifecycle.markReady();
    const update = () => lifecycle.transition({ modId: 'node-goblin', installed: true, enabled: true, action: 'update', updateStrategy: 'stop-before-start' });
    const eventually = async predicate => {
      for (let n = 0; n < 200; n++) { if (await predicate()) return; await delay(20); }
      assert.fail('fixture did not reach expected lifecycle state');
    };
    const old = lifecycle.getMods()[0];
    assert.equal(old.status, 'loaded', old.error);
    const controller = registry.get('node-goblin');
    const kind = scenario === 'process-loss' ? 'process' : 'filesystem';
    const request = { operationId: 'fixture-operation', targetId: 'fixture', parentRunId: 'run', toolCallId: kind,
      process: { command: 'not-executed' }, operation: { tool: 'files_inspect', arguments: { path: 'not-read' } } };
    const call = signal => kind === 'process' ? controller.executeProcess(request, { abortSignal: signal }) : controller.executeNativeFilesystem(request, { abortSignal: signal });
    const getCalls = async () => (await old.routes.find(r => r.method === 'GET' && r.path === '/fixture').handler({})).body;
    await assert.rejects(call(AbortSignal.abort()), { code: kind === 'process' ? 'remote_process_aborted' : 'remote_filesystem_aborted' });
    assert.deepEqual(await getCalls(), []);
    const abort = new AbortController();
    const completion = assert.rejects(call(abort.signal), { code: 'outcome_unknown', retryable: false });
    await eventually(async () => (await getCalls()).length === 1);
    const dispatch = kind === 'process' ? 'process.exec' : 'filesystem.execute';
    assert.deepEqual(await getCalls(), [dispatch]);
    const sent = [];
    const send = old.host.child.send.bind(old.host.child);
    old.host.child.send = (message, ...args) => { sent.push(message.type); return send(message, ...args); };
    if (scenario === 'cancel') abort.abort();
    else old.host.child.kill('SIGKILL');
    await completion;
    assert.equal(old.host.activeOperationCount(), 1);
    await assert.rejects(update(), { message: 'mod_busy', statusCode: 409 });
    if (scenario === 'cancel') {
      const calls = await getCalls();
      assert.deepEqual(calls.filter(x => x === dispatch), [dispatch]);
    } else {
      await assert.rejects(call(), { code: kind === 'process' ? 'remote_process_controller_unavailable' : 'remote_native_filesystem_controller_unavailable' });
    }
    if (legacy) assert.ok(!sent.some(x => /reconcil|recover|lookup/.test(x)), JSON.stringify(sent));
    assert.ok(!sent.some(x => /system-controller-(process-exec|filesystem-execute)$/.test(x)));
  });
