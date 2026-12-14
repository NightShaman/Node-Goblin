// BURROW_CORE_SOURCE_ROOT=/absolute/Core node --test gateway/controller-core-reconciliation.integration.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const coreRoot = process.env.BURROW_CORE_SOURCE_ROOT;
test('installed controller holds Mod update until lookup-only terminal evidence for both operation kinds',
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
          throw Object.assign(new Error('outcome_unknown'), { code: 'outcome_unknown', retryable: false });
        };
        const controller = createProcessController({
          dispatchProcessExec: noOpDispatch('process.exec'), dispatchFilesystem: noOpDispatch('filesystem.execute'),
          dispatchCancel: async () => { calls.push('cancel'); },
          recoverOperation: async (_target, method, params) => {
            calls.push('operation.recover');
            const outcome = method === 'process.exec' ? { type: 'process.result', exitCode: 0 } : { tool: params.tool, ok: true };
            const receipt = { operationId: finish ? params.operationId : 'wrong-operation', replay: true, outcome };
            return { response: { ok: true, result: receipt } };
          },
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
    for (const kind of ['process', 'filesystem']) {
      const old = lifecycle.getMods()[0];
      assert.equal(old.status, 'loaded', old.error);
      const controller = registry.get('node-goblin');
      const request = { operationId: `unknown-${kind}`, targetId: 'fixture', parentRunId: 'run', toolCallId: kind,
        process: { command: 'not-executed' }, operation: { tool: 'files_inspect', arguments: { path: 'not-read' } } };
      const call = () => kind === 'process' ? controller.executeProcess(request) : controller.executeNativeFilesystem(request);
      const fixtureRoute = method => old.routes.find(route => route.method === method && route.path === '/fixture').handler({});
      await assert.rejects(call(), { code: 'outcome_unknown', retryable: false });
      assert.equal(old.host.activeOperationCount(), 1);
      await assert.rejects(call(), { code: 'operation_in_progress' });
      await eventually(async () => (await fixtureRoute('GET')).body.includes('operation.recover'));
      assert.equal(old.host.activeOperationCount(), 1, 'mismatched lookup receipt retains the hold');
      await assert.rejects(update(), { message: 'mod_busy', statusCode: 409 });
      assert.equal(lifecycle.getMods()[0], old);
      assert.equal(registry.get('node-goblin'), controller);
      await fixtureRoute('POST');
      await eventually(() => old.host.activeOperationCount() === 0);
      const calls = (await fixtureRoute('GET')).body;
      assert.equal(calls[0], kind === 'process' ? 'process.exec' : 'filesystem.execute');
      assert.ok(calls.length >= 3 && calls.slice(1).every(method => method === 'operation.recover'));
      await update();
      assert.notEqual(lifecycle.getMods()[0].host, old.host);
    }
  });
