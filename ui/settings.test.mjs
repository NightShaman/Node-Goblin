import assert from 'node:assert/strict';
import test from 'node:test';
import { createSettingsContribution, formatGatewayTimestamp, handleSettingsAction, settingsContribution, settingsSections } from './settings.js';

const key = 'a'.repeat(64);
const pending = () => Response.json({ pairings: [{ gatewayId: 'gateway /?#', actionKey: key }] });
function settingsContext(gateways) {
  return {
    agents: [{ id: 'smatchet', name: 'Smatchet', executionEnvironment: { kind: 'local', workspaceRoot: '/workspace' } }],
    api: async path => path === '/gateway-trust?actions=1' ? { gateways } : {},
  };
}

test('formats gateway timestamps in the browser locale while preserving missing values', () => {
  const raw = '2026-09-05T04:47:55.495Z';
  const expected = new Date(raw).toLocaleString();
  assert.equal(formatGatewayTimestamp(raw), expected);
  assert.equal(formatGatewayTimestamp(), '—');
});

test('falls back to the raw value when a gateway timestamp is invalid', () => {
  assert.equal(formatGatewayTimestamp('not-a-date'), 'not-a-date');
});

test('legacy HMAC gateways expose clearly labelled credential forms and assignments use the form-inventory contract', async () => {
  const contribution = await createSettingsContribution(settingsContext([{ gatewayId: 'Hatchet', actionKey: key, controllerId: 'control-a', approved: true, method: 'hmac' }]));
  const section = contribution.sections.find(section => section.id === 'gateways');
  assert.equal(section.layout, 'form-inventory');
  assert.equal(section.actions[0].label, 'Enroll legacy HMAC gateway');
  assert.equal(section.fields[2].label, 'Legacy HMAC enrollment secret');
  assert.match(section.description, /legacy HMAC/i);
  assert.equal(section.items[0].fields[0].value, 'control-a');
  assert.equal(section.items[0].fields[1].label, 'New legacy HMAC secret');
  assert.deepEqual(section.items[0].actions.map(action => action.label), ['Save legacy HMAC secret', 'Revoke']);
  assert.deepEqual(section.items[0].metadata[0], { label: 'Credential method', value: 'Legacy HMAC' });
  const assignments = contribution.sections.find(section => section.id === 'assignments');
  assert.equal(assignments.layout, 'form-inventory');
  assert.equal(assignments.items[0].fields[0].control, 'select');
  assert.equal(section.items[0].metadata[1].label, 'Implementation');

  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => { if (!options.method) return Response.json({ gateways: [{ gatewayId: 'Hatchet', actionKey: key }] }); calls.push({ url, options }); return { ok: true }; };
  try {
    await handleSettingsAction(section.items[0].actions[0].id, { [`rotate-controller:${key}`]: 'control-a', [`rotate-secret:${key}`]: 'test-only' });
    assert.equal(calls[0].url, `/api/mods/node-goblin/gateway-trust/Hatchet?actionKey=${key}`);
    assert.deepEqual(JSON.parse(calls[0].options.body), { controllerId: 'control-a', secret: 'test-only' });
  } finally { globalThis.fetch = original; }
});

test('Ed25519 gateways identify their method without exposing shared-secret replacement', async () => {
  const contribution = await createSettingsContribution(settingsContext([{ gatewayId: 'KeyGoblin', controllerId: 'controller', approved: true, method: 'ed25519' }]));
  const gateway = contribution.sections.find(section => section.id === 'gateways').items[0];
  assert.match(gateway.description, /Ed25519 key-paired/);
  assert.match(gateway.meta, /Ed25519/);
  assert.deepEqual(gateway.metadata[0], { label: 'Credential method', value: 'Ed25519' });
  assert.equal('fields' in gateway, false);
  assert.equal('editLabel' in gateway, false);
  assert.deepEqual(gateway.actions.map(action => action.label), ['Revoke']);
});

test('method-specific Ed25519 conflict is displayed as a clean credential explanation', async () => {
  const original = globalThis.fetch;
  globalThis.fetch = async (_, options) => !options.method ? Response.json({ gateways: [{ gatewayId: 'KeyGoblin', actionKey: key }] }) : ({
    ok: false,
    status: 409,
    text: async () => JSON.stringify({ error: { code: 'gateway_credential_method_ed25519' } }),
  });
  try {
    await assert.rejects(
      handleSettingsAction(`rotate-gateway:${key}`, { [`rotate-controller:${key}`]: 'controller', [`rotate-secret:${key}`]: 'test-only' }),
      error => error.message === 'This gateway uses Ed25519 key pairing. Legacy HMAC shared-secret replacement is not available.',
    );
  } finally { globalThis.fetch = original; }
});


test('remote assignments display and save absolute paths without rewriting them', async () => {
  const workspaceRoots = [
    '/var/lib/Agent Work/../Workspace ', '/', String.raw`D:\Agent Work\..\Workspace`, 'e:/',
    String.raw`\\build-host\Agent Share\Projects`, '//build-host/agent-share/',
  ];
  const context = {
    ...settingsContext([{ gatewayId: 'Hatchet', approved: true }]),
    agents: [{ id: 'sma/tchet', executionEnvironment: {
      kind: 'remote', providerId: 'node-goblin', targetId: 'Hatchet', workspaceRoot: workspaceRoots[2],
    } }],
  };
  const { items: [assignment] } = (await createSettingsContribution(context)).sections.find(section => section.id === 'assignments');
  const workspaceField = assignment.fields.find(field => field.id === 'assignment-workspace:sma/tchet');
  assert.equal(workspaceField.value, workspaceRoots[2]);
  assert.match(workspaceField.description, /selected host/);

  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => { calls.push({ url, options }); return { ok: true }; };
  try {
    for (const workspaceRoot of workspaceRoots) {
      await handleSettingsAction('save-assignment:sma/tchet', {
        'assignment-kind:sma/tchet': 'remote', 'assignment-gateway:sma/tchet': 'Hatchet',
        'assignment-workspace:sma/tchet': workspaceRoot,
      });
    }
    assert.deepEqual(calls.map(({ url, options }) => [url, options.method, JSON.parse(options.body)]),
      workspaceRoots.map(workspaceRoot => ['/api/agents/sma%2Ftchet', 'PATCH', {
        executionEnvironment: { kind: 'remote', providerId: 'node-goblin', targetId: 'Hatchet', workspaceRoot },
      }]));
  } finally { globalThis.fetch = original; }
});

test('assignment validation rejects malformed remote roots and keeps local roots POSIX-only', async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (_url, options) => { calls.push(JSON.parse(options.body)); return { ok: true }; };
  const save = (kind, workspaceRoot, targetId = 'Hatchet') => handleSettingsAction('save-assignment:smatchet', {
    'assignment-kind:smatchet': kind, 'assignment-gateway:smatchet': targetId, 'assignment-workspace:smatchet': workspaceRoot,
  });
  try {
    for (const root of [
      '', 'C:relative', String.raw`\root-relative`, String.raw`\\server`, String.raw`\\server.\share`,
      String.raw`\\server\share.`, String.raw`\\server\share `, String.raw`\\server \share`,
      '///server/share', '//server//share', '//server/share//dir', '//server/share/dir?',
      '//?/C:/root', '//./pipe/name', String.raw`\\?\UNC\server\share`, '/root\0child',
    ]) {
      await assert.rejects(save('remote', root), /Enter an absolute workspace path/, JSON.stringify(root));
    }
    await assert.rejects(save('remote', '/workspace', ''), /Select a gateway/);
    await assert.rejects(save('local', String.raw`C:\workspace`), /starting with \//);
    await assert.rejects(save('local', String.raw`\\server\share`), /starting with \//);
    assert.deepEqual(calls, [], 'invalid values do not send a request');
    await save('local', ' /workspace ', '');
    assert.deepEqual(calls, [{ executionEnvironment: { kind: 'local', workspaceRoot: '/workspace' } }]);
  } finally { globalThis.fetch = original; }
});


test('settings omit operation activity and refresh only controller configuration data', async () => {
  const expectedIds = ['controller', 'pairings', 'gateways', 'assignments'];
  assert.deepEqual(settingsSections.map(section => section.id), expectedIds);
  assert.deepEqual(settingsContribution.sections.map(section => section.id), expectedIds);
  const calls = [];
  const context = {
    ...settingsContext([]),
    api: async path => {
      calls.push(path);
      assert.ok(['/controller', '/pairings?limit=50&actions=1', '/gateway-trust?actions=1', '/gateways'].includes(path), `Unexpected settings request: ${path}`);
      return {};
    },
  };
  for (let refresh = 0; refresh < 2; refresh++) {
    const contribution = await createSettingsContribution(context);
    assert.deepEqual(contribution.sections.map(section => section.id), expectedIds);
    assert.equal(contribution.sections.some(section => section.layout === 'activity'), false);
  }
  assert.deepEqual(calls, Array(2).fill(['/controller', '/pairings?limit=50&actions=1', '/gateway-trust?actions=1', '/gateways']).flat());
});

test('controller listener and TLS fields, status, and actions remain available', async () => {
  const contribution = await createSettingsContribution({
    api: async path => path === '/controller' ? {
      controller: {
        enabled: true, host: '0.0.0.0', port: 8443, running: true, error: 'restart pending',
        tls: { keyConfigured: true, certConfigured: true, caConfigured: false },
      },
    } : {},
  });
  const controller = contribution.sections.find(section => section.id === 'controller');
  assert.equal(controller.layout, 'form-inventory');
  const [listener, tls] = controller.items[0].formGroups;
  assert.deepEqual(listener.actions.map(action => action.id), ['save-controller']);
  assert.deepEqual(tls.actions.map(action => action.id), ['save-tls', 'clear-tls']);
  assert.ok([...listener.actions, ...tls.actions].every(action => action.confirm));
  assert.deepEqual(listener.fields.map(({ id, control, value }) => ({ id, control, value })), [
    { id: 'enabled', control: 'boolean', value: 'true' },
    { id: 'bind-host', control: 'text', value: '0.0.0.0' },
    { id: 'bind-port', control: 'number', value: '8443' },
  ]);
  assert.deepEqual(tls.fields.map(({ id, control, value }) => ({ id, control, value })), [
    { id: 'tls-key', control: 'password', value: undefined },
    { id: 'tls-cert', control: 'password', value: undefined },
    { id: 'tls-ca', control: 'password', value: undefined },
  ]);
  assert.match(tls.fields[0].description, /^Configured;/);
  assert.match(tls.fields[1].description, /^Configured;/);
  assert.match(tls.fields[2].description, /^Not configured;/);
  assert.match(controller.description, /running at 0\.0\.0\.0:8443 · restart pending/);

  const defaults = (await createSettingsContribution(settingsContext([]))).sections.find(section => section.id === 'controller');
  assert.deepEqual(defaults.items[0].formGroups[0].fields.map(field => field.value), ['false', '127.0.0.1', '7443']);
});

test('controller and TLS save/clear actions preserve their request contracts and validation', async () => {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, options) => { calls.push({ url, options }); return { ok: true }; };
  try {
    await handleSettingsAction('save-controller', { enabled: true, 'bind-host': ' 0.0.0.0 ', 'bind-port': '8443' });
    await handleSettingsAction('save-controller', { enabled: false, 'bind-port': '7443' });
    await handleSettingsAction('save-tls', { 'tls-key': ' test-key ', 'tls-cert': ' test-cert ', 'tls-ca': ' test-ca ' });
    await handleSettingsAction('save-tls', { 'tls-key': 'test-key', 'tls-cert': 'test-cert' });
    await handleSettingsAction('clear-tls', {});
    assert.deepEqual(calls.map(({ url, options }) => ({ url, method: options.method, body: options.body && JSON.parse(options.body) })), [
      { url: '/api/mods/node-goblin/controller', method: 'PUT', body: { enabled: true, host: '0.0.0.0', port: 8443 } },
      { url: '/api/mods/node-goblin/controller', method: 'PUT', body: { enabled: false, host: '127.0.0.1', port: 7443 } },
      { url: '/api/mods/node-goblin/controller/tls', method: 'PUT', body: { key: 'test-key', cert: 'test-cert', ca: 'test-ca' } },
      { url: '/api/mods/node-goblin/controller/tls', method: 'PUT', body: { key: 'test-key', cert: 'test-cert' } },
      { url: '/api/mods/node-goblin/controller/tls', method: 'DELETE', body: undefined },
    ]);
    assert.ok(calls.slice(0, 4).every(({ options }) => options.headers['content-type'] === 'application/json'));
    await assert.rejects(handleSettingsAction('save-controller', { 'bind-port': '65536' }), /valid bind host and port/);
    await assert.rejects(handleSettingsAction('save-tls', { 'tls-key': 'test-key' }), /private key and certificate are required/);
    assert.equal(calls.length, 5, 'invalid values do not send a request');
  } finally { globalThis.fetch = original; }
});

for (const operation of ['approve', 'reject']) {
  test(`${operation} pairing sends JSON accepted by the browser request contract`, async () => {
    const original = globalThis.fetch;
    const calls = [];
    globalThis.fetch = async (url, options) => {
      if (!options.method) return pending();
      const request = new Request(new URL(url, 'https://burrow.test'), options);
      assert.equal(request.method, 'POST');
      assert.equal(request.headers.get('content-type'), 'application/json');
      assert.deepEqual(await request.json(), {});
      calls.push(request.url);
      return new Response('{}', { status: 200 });
    };
    try {
      await handleSettingsAction(`${operation}-pairing:${key}`, {});
      assert.deepEqual(calls, [`https://burrow.test/api/mods/node-goblin/pairings/gateway%20%2F%3F%23/${operation}?actionKey=${key}`]);
    } finally { globalThis.fetch = original; }
  });

  test(`${operation} pairing preserves server failures`, async () => {
    const original = globalThis.fetch;
    globalThis.fetch = async (_, options) => !options.method ? pending() : new Response('pairing_expired', { status: 409 });
    try {
      await assert.rejects(handleSettingsAction(`${operation}-pairing:${key}`, {}), /pairing_expired/);
    } finally { globalThis.fetch = original; }
  });
}

const localExecution = { id: 'default', kind: 'local', workspaceRoot: '/mnt/local' };
const windowsExecution = { id: 'Laptop.build', kind: 'remote', providerId: 'node-goblin', targetId: 'Laptop', workspaceRoot: String.raw`D:\Work\Agents` };
const foreignExecution = { id: 'elsewhere', kind: 'remote', providerId: 'other-provider', targetId: 'Workstation', workspaceRoot: '/outside' };
const assignmentGroups = async (agent, gateways, live = []) => (await createSettingsContribution({
  agents: [agent],
  api: async path => path === '/gateway-trust?actions=1' ? { gateways } : path === '/gateways' ? { gateways: live } : {},
})).sections.find(section => section.id === 'assignments').items[0];
const agentWithExecution = (targets, id = 'default') => ({ id: 'smatchet.main', executionTargets: targets, defaultExecutionTargetId: id });

test('each editable scope declares one host save; commands do not accept unrelated drafts', async () => {
  const context = settingsContext([{ gatewayId: 'Hatchet', actionKey: key, approved: true }]);
  context.agents.push(agentWithExecution([localExecution, windowsExecution], windowsExecution.id));
  const { sections } = await createSettingsContribution(context);
  const scopes = sections.flatMap(section => [section, ...(section.items || []).flatMap(item => [item, ...(item.formGroups || [])])]);
  const saves = scopes.filter(scope => scope.fields?.length).map(scope => {
    const primary = scope.actions.filter(action => action.tone === 'primary' && action.fieldEffect !== 'preserve');
    assert.equal(primary.length, 1, scope.id);
    for (const action of scope.actions.filter(action => action !== primary[0])) {
      assert.equal(action.fieldEffect, 'preserve', action.id);
    }
    return primary[0];
  });
  assert.deepEqual(saves.map(action => action.id.split(':')[0]), [
    'save-controller', 'save-tls', 'enroll-gateway', 'rotate-gateway', 'save-assignment',
    'execution-save', 'execution-save', 'execution-add',
  ]);
  assert.deepEqual(saves.filter(action => action.fieldEffect === 'reset').map(action => action.id.split(':')[0]), ['enroll-gateway', 'execution-add']);
});

test('multi-host inventory shows the real default, preserves offline/foreign assignments, and offers only unassigned configured hosts', async () => {
  const item = await assignmentGroups(agentWithExecution([localExecution, windowsExecution, foreignExecution], windowsExecution.id), [
    { gatewayId: 'Laptop', approved: true }, { gatewayId: 'Hatchet', approved: true }, { gatewayId: 'Revoked', revoked: true },
  ], [{ gatewayId: 'Revoked', connected: true }]);
  assert.equal(item.meta, 'Default: Laptop · 3 hosts');
  const [local, windows, foreign, add] = item.formGroups;
  assert.equal(local.label, 'Local controller');
  assert.equal(windows.meta, 'Default · Disconnected');
  assert.equal(windows.fields[0].value, windowsExecution.workspaceRoot);
  assert.deepEqual(windows.actions.map(action => action.label), ['Save workspace']);
  assert.deepEqual(foreign.actions.map(action => action.label), ['Make default']);
  assert.equal(foreign.description, '/outside');
  assert.deepEqual(add.fields[0].options.map(option => option.value), ['', 'gateway:Hatchet']);
});

test('multi-host actions rebase edits without changing other paths or defaults, and clear only the last saved target', async () => {
  let agent = agentWithExecution([localExecution, windowsExecution, foreignExecution]);
  const initial = await assignmentGroups(agent, [{ gatewayId: 'Laptop', approved: true }, { gatewayId: 'Hatchet', approved: true }]);
  const [local, windows, foreign, add] = initial.formGroups;
  const writes = [];
  const context = {
    readAgents: async () => [agent],
    saveAgentExecutionConfiguration: async (id, patch) => {
      assert.equal(id, agent.id);
      writes.push(patch);
      agent = { ...agent, ...patch };
    },
  };
  const button = (group, label) => group.actions.find(action => action.label === label)?.id;
  const newHost = (host, root) => ({ [add.fields[0].id]: host, [add.fields[1].id]: root });
  const windowsRoot = String.raw`\\build-host\Workspace Root\Project`;
  await handleSettingsAction(button(windows, 'Save workspace'), { [windows.fields[0].id]: windowsRoot }, context);
  assert.deepEqual(writes[0], { executionTargets: [localExecution, { ...windowsExecution, workspaceRoot: windowsRoot }, foreignExecution], defaultExecutionTargetId: 'default' });
  await assert.rejects(handleSettingsAction(button(add, 'Add host'), newHost('gateway:Laptop', 'D:/work'), context), /already assigned/);
  await assert.rejects(handleSettingsAction(button(add, 'Add host'), newHost('gateway:Hatchet', 'relative'), context), /absolute workspace path/);
  await assert.rejects(handleSettingsAction(button(add, 'Add host'), newHost('local', '/other'), context), /already assigned/);
  await handleSettingsAction(button(add, 'Add host'), newHost('gateway:Hatchet', '/mnt/lab'), context);
  const appended = agent.executionTargets.at(-1);
  assert.match(appended.id, /^Hatchet-[0-9a-f]{20}$/);
  assert.equal(writes[1].defaultExecutionTargetId, 'default');
  assert.deepEqual(writes[1].executionTargets, [...writes[0].executionTargets, { id: appended.id, kind: 'remote', providerId: 'node-goblin', targetId: 'Hatchet', workspaceRoot: '/mnt/lab' }]);
  await handleSettingsAction(button(windows, 'Make default'), { [windows.fields[0].id]: 'unsaved' }, context);
  assert.deepEqual(writes[2], { defaultExecutionTargetId: windowsExecution.id });
  await assert.rejects(handleSettingsAction(button(windows, 'Remove host'), {}, context), /Make another host/);
  await handleSettingsAction(button(foreign, 'Make default'), {}, context);
  await handleSettingsAction(button(windows, 'Remove host'), {}, context);
  assert.deepEqual(writes[4], { executionTargets: [localExecution, foreignExecution, appended], defaultExecutionTargetId: foreignExecution.id });
  assert.ok(!button(local, 'Remove host'), 'default cannot be removed from the initial multi-host view');
  agent = agentWithExecution([localExecution]);
  const [remaining] = (await assignmentGroups(agent, [])).formGroups;
  await handleSettingsAction(button(remaining, 'Remove host'), {}, context);
  assert.deepEqual(writes[5], { executionTargets: [], defaultExecutionTargetId: 'default' });
  assert.equal((await assignmentGroups(agent, [])).meta, 'Default: Local controller');
  await handleSettingsAction(button(add, 'Add host'), newHost('gateway:Hatchet', '/mnt/lab'), context);
  assert.notEqual(writes[6].defaultExecutionTargetId, appended.id, 're-adding never reuses an old assignment ID');
  assert.equal(writes[6].defaultExecutionTargetId, writes[6].executionTargets[0].id);
});

test('an unresolved legacy assignment is not presented as local or inferred as a Node Goblin host', async () => {
  const agent = { ...agentWithExecution([]), executionEnvironment: { kind: 'unresolved', legacyKind: 'gateway', targetId: 'Legacy', workspaceRoot: '/work' } };
  const item = await assignmentGroups(agent, [{ gatewayId: 'Legacy', approved: true }]);
  assert.equal(item.meta, 'Unresolved legacy assignment');
  assert.match(item.formGroups[1].actions[0].confirm, /Replace the unresolved assignment/);
  assert.equal(item.formGroups[1].fields[0].value, undefined);
});

test('mixed identities use bounded opaque keys; stale or ambiguous rows never send a mutation', async t => {
  let gateways = ['healthy', 'Host.name', 'a.', 'a_', 'a-', 'E'.repeat(255), 'L'.repeat(300)].map((gatewayId, i) => ({ gatewayId, actionKey: String(i).repeat(64) }));
  const result = await createSettingsContribution({ api: async () => ({ gateways, pairings: gateways }) });
  for (const section of result.sections.filter(s => ['gateways', 'pairings'].includes(s.id))) {
    assert.equal(section.items.length, gateways.length);
    for (const item of section.items) {
      assert.ok(item.id.length <= 128);
      for (const field of [...(item.fields || []), ...item.actions]) assert.match(field.id, /^[a-z-]+:[a-f0-9]{64}$/);
    }
  }
  const writes = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    if (!options.method) return Response.json({ gateways, pairings: gateways });
    writes.push(url); return Response.json({});
  });
  const last = gateways.at(-1);
  const action = `revoke-gateway:${last.actionKey}`;
  gateways.reverse();
  await handleSettingsAction(action, {});
  assert.equal(writes[0], `/api/mods/node-goblin/gateway-trust/${last.gatewayId}?actionKey=${last.actionKey}`);
  gateways.push({ ...last, actionKey: key });
  await assert.rejects(handleSettingsAction(action, {}), /ambiguous/);
  gateways.shift();
  await assert.rejects(handleSettingsAction(action, {}), /changed/);
  assert.equal(writes.length, 1);
});
