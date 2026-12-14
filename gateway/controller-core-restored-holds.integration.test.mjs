// BURROW_CORE_SOURCE_ROOT=/absolute/Core node --test gateway/controller-core-restored-holds.integration.test.mjs
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const coreRoot = process.env.BURROW_CORE_SOURCE_ROOT;
test('new Core and Node Goblin children reconcile restored holds using only exact terminal lookup',
  { skip: !coreRoot, timeout: 15_000 }, async t => {
    const coreImport = file => import(pathToFileURL(path.join(coreRoot, file)).href);
    const { createModLifecycleService } = await coreImport('scripts/ui/mod-lifecycle-service.mjs');
    const { cleanupMods } = await coreImport('src/mod-runtime.mjs');
    const { createExecutionProviderRegistry } = await coreImport('src/process-execution-router.mjs');
    const { openCoreOperationHolds } = await coreImport('src/core-operation-holds.mjs');
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'restored-holds-'));
    const install = path.join(root, 'mods', 'node-goblin');
    const journal = path.join(root, '.core-operation-holds');
    const callsFile = path.join(root, 'calls');
    const recordsFile = path.join(root, 'correlations');
    const allowFile = path.join(root, 'terminal');
    const lifecycles = [];
    t.after(async () => {
      try { for (const lifecycle of lifecycles) await cleanupMods(lifecycle.getMods()); }
      finally { await fs.rm(root, { recursive: true, force: true }); }
    });
    await fs.mkdir(install, { recursive: true });
    await fs.writeFile(callsFile, '');
    const manifest = JSON.parse(await fs.readFile(new URL('../burrow.mod.json', import.meta.url), 'utf8'));
    await fs.writeFile(path.join(install, 'burrow.mod.json'), JSON.stringify({ ...manifest, server: 'fixture.mjs' }));
    await fs.writeFile(path.join(install, 'fixture.mjs'), `
      import fs from 'node:fs/promises';
      import { createProcessController, createOperationCorrelationStore } from ${JSON.stringify(new URL('../server/index.mjs', import.meta.url).href)};
      const [calls, records, allowed] = ${JSON.stringify([callsFile, recordsFile, allowFile])};
      export function activate(c) {
        const record = (...fields) => fs.appendFile(calls, JSON.stringify(fields) + '\\n');
        const noOpDispatch = kind => async () => { await record(kind); throw new Error('fixture_no_dispatch'); };
        const operationStore = createOperationCorrelationStore({
          get: async () => { try { return JSON.parse(await fs.readFile(records, 'utf8')); } catch (error) { if (error.code !== 'ENOENT') throw error; return []; } },
          set: async (_key, value) => fs.writeFile(records, JSON.stringify(value)),
        });
        return c.processExecution.registerController(createProcessController({
          dispatchProcessExec: noOpDispatch('process.exec'), dispatchFilesystem: noOpDispatch('filesystem.execute'),
          dispatchCancel: noOpDispatch('cancel'),
          lookupOperationReceipt: async (target, operationId, digest) => {
            await record('operation.recover', target, operationId, digest);
            const mode = await fs.readFile(allowed, 'utf8').catch(() => 'unknown');
            const outcome = operationId === 'process' ? { type: 'process.result', exitCode: 0 } : { tool: 'files_inspect', ok: false };
            if (mode === 'unknown') return { response: { ok: false } };
            return { response: { ok: true, result: { operationId: mode === 'mismatch' ? 'wrong' : operationId,
              replay: mode !== 'not-replay', outcome: mode === 'malformed' ? {} : outcome } } };
          },
        }, { operationStore }));
      }
    `);
    async function start() {
      const registry = createExecutionProviderRegistry();
      const lifecycle = createModLifecycleService({ modLoadOptions: {
        runtimeRoot: root, enabledModIds: async () => ['node-goblin'], executionProviders: registry,
        modStoreFactory: async () => ({ close: async () => {} }), modCatalogWriter: async () => {},
        modAuthority: { read: async () => ({ grants: ['execution-provider-v1'] }), assertAllowed: async () => {} },
      }, coreManagedSkills: [], getManagedSkillRoot: async () => path.join(root, 'skills'), managedSkillSynchronizer: { tick: async () => {} } });
      lifecycles.push(lifecycle);
      await lifecycle.initialize(); lifecycle.markReady();
      const mod = lifecycle.getMods()[0];
      assert.equal(mod.status, 'loaded', mod.error);
      return { lifecycle, mod, controller: registry.get('node-goblin') };
    }
    const records = () => fs.readdir(journal);
    const calls = async () => (await fs.readFile(callsFile, 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse);
    async function eventually(predicate) {
      for (let i = 0; i < 250; i++) { if (await predicate()) return; await delay(20); }
      assert.fail('restored hold fixture did not converge');
    }
    const old = await start();
    const request = { targetId: 'fixture', parentRunId: 'run', toolCallId: 'call' };
    const processRequest = { ...request, operationId: 'process', process: { command: 'never-run' } };
    await assert.rejects(old.controller.executeProcess(processRequest));
    await assert.rejects(old.controller.executeNativeFilesystem({ ...request, operationId: 'filesystem',
      operation: { tool: 'files_inspect', arguments: { path: 'never-read' } } }));
    assert.equal((await records()).length, 2);
    await cleanupMods(old.lifecycle.getMods());
    // Add an identity with no matching Node correlation. It must not even reach the lookup service.
    const holdStore = openCoreOperationHolds(root);
    const original = holdStore.restoredForMod('node-goblin')[0];
    holdStore.persist({ ...original, requestId: 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa', operationId: 'uncorrelated' });
    const restarted = await start();
    assert.notEqual(old.mod.host.controllerInstanceId, restarted.mod.host.controllerInstanceId);
    const preflight = () => restarted.lifecycle.transition({ modId: 'node-goblin', installed: true, enabled: true, action: 'update-preflight' });
    await assert.rejects(restarted.controller.executeProcess(processRequest), { code: 'operation_in_progress' });
    for (const mode of ['unknown', 'mismatch', 'not-replay', 'malformed']) {
      const before = (await calls()).length;
      if (mode !== 'unknown') await fs.writeFile(allowFile, mode);
      await eventually(async () => (await calls()).length > before);
      await assert.rejects(preflight(), { message: 'mod_busy', statusCode: 409 });
      assert.equal((await records()).length, 3);
      assert.equal(restarted.lifecycle.getMods()[0], restarted.mod);
    }
    await fs.writeFile(allowFile, 'terminal');
    await eventually(async () => (await records()).length === 1);
    assert.deepEqual(await records(), ['aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa.json']);
    await assert.rejects(preflight(), { message: 'mod_busy', statusCode: 409 });
    const log = await calls();
    assert.deepEqual(log.slice(0, 2), [['process.exec'], ['filesystem.execute']]);
    assert.deepEqual([...new Set(log.slice(2).map(entry => entry[2]))].sort(), ['filesystem', 'process']);
    assert.ok(log.slice(2).every(([method, target, , digest]) => method === 'operation.recover'
      && target === 'fixture' && /^[a-f0-9]{64}$/.test(digest)));
  });
