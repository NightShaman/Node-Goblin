import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { CodexProcesses } from './lib/codex-process.mjs';
import { GatewayControllerListener } from './lib/controller-listener.mjs';
import { createProcessController } from '../server/index.mjs';

const challenge = 'https://accounts.google.com/o/oauth2/v2/auth?state=fixture-private-state';
const code = 'fixture-private-code';
const acp = ['acp', '--stdio', '--dangerously-skip-permissions'];
const login = ['acp', '--login'];
const linuxOnly = process.platform !== 'linux' && 'Antigravity gateway profiles are Linux-only';
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));
async function poll(rpc, predicate) {
  let data = '';
  for (let i = 0; i < 100; i++) {
    const result = await rpc('read');
    data += result.data;
    if (predicate(result, data)) return { ...result, data };
    await delay(20);
  }
  assert.fail('Private stream did not reach expected state');
}

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-agy-'));
  const stateDir = path.join(root, 'state');
  fs.mkdirSync(stateDir, { mode: 0o700 });
  const profile = path.join(stateDir, 'antigravity', 'default');
  const marker = path.join(profile, '.burrow-oauth-enrolled');
  const exe = path.join(root, 'fixture-agy');
  fs.writeFileSync(exe, `#!${process.execPath}
    const args = process.argv.slice(2);
    if (JSON.stringify(args) === ${JSON.stringify(JSON.stringify(login))}) {
      if (process.cwd() !== process.env.HOME || process.env.GOOGLE_OAUTH_TOKEN || process.env.BURROW_GATEWAY_ENROLLMENT_TOKEN) process.exit(90);
      process.on('SIGTERM', () => process.exit(0));
      process.stderr.write(${JSON.stringify(challenge + '\n')});
      let data = '';
      process.stdin.setEncoding('utf8');
      process.stdin.on('data', chunk => { data += chunk; });
      process.stdin.on('end', () => {
        if (data === ${JSON.stringify(code + '\n')}) process.stdout.write('authorization accepted\\n');
        else if (data.trim()) process.exitCode = 1;
      });
    } else if (JSON.stringify(args) === ${JSON.stringify(JSON.stringify(acp))}) {
      process.stderr.write('acp-fixture-private-diagnostic\\n');
      process.stdout.write(JSON.stringify({ cwd: process.cwd(), home: process.env.HOME, config: process.env.XDG_CONFIG_HOME,
        data: process.env.XDG_DATA_HOME, cache: process.env.XDG_CACHE_HOME, ambient: !!process.env.GOOGLE_OAUTH_TOKEN }) + '\\n');
      process.stdin.pipe(process.stdout);
    } else process.exit(91);
  `, { mode: 0o700 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  return { root, stateDir, profile, marker, exe };
}

test('Antigravity profile, authenticated parameters and login marker failure paths', { skip: linuxOnly }, async t => {
  const { root, stateDir, marker, exe, profile } = fixture(t);
  const previous = process.env.BURROW_ANTIGRAVITY_EXECUTABLE;
  t.after(() => {
    if (previous === undefined) delete process.env.BURROW_ANTIGRAVITY_EXECUTABLE;
    else process.env.BURROW_ANTIGRAVITY_EXECUTABLE = previous;
  });
  const sessions = new CodexProcesses({ stateDir });
  t.after(() => sessions.closeAll());
  const owner = { connectionId: 'owner' };
  const rpc = (action, params = {}) => sessions.handle(`antigravity.${action}`, { operationId: 'login', ...params }, owner);
  for (const method of ['open', 'login', 'status', 'clear-sign-in', 'read', 'write', 'close']) {
    await assert.rejects(sessions.handle(`antigravity.${method}`, {}, null), /authenticated/);
  }
  process.env.BURROW_ANTIGRAVITY_EXECUTABLE = './relative-agy';
  assert.deepEqual(await rpc('status', { operationId: null }), { ok: true, status: 'cli_unavailable' });
  process.env.BURROW_ANTIGRAVITY_EXECUTABLE = exe;
  assert.deepEqual(await rpc('status', { operationId: { ignored: true } }), { ok: true, status: 'not_configured' });
  fs.chmodSync(profile, 0o755);
  assert.deepEqual(await rpc('status'), { ok: true, status: 'cli_unavailable' });
  fs.chmodSync(profile, 0o700);
  await assert.rejects(rpc('login', { cwd: root }), /invocation_invalid/);
  await assert.rejects(rpc('open', { cwd: root, args: acp }), /invocation_invalid/);
  await assert.rejects(rpc('open', { cwd: root, env: {} }), /invocation_invalid/);
  for (const scenario of ['no-input', 'bad-code', 'cancel', 'disconnect']) {
    assert.deepEqual(await rpc('login'), { operationId: 'login' });
    await poll(rpc, (_result, data) => data.includes(challenge));
    await assert.rejects(rpc('login', { operationId: 'second' }), /login_in_progress/);
    await assert.rejects(sessions.handle('antigravity.read', { operationId: 'login' }, { connectionId: 'different' }), /owner_invalid/);
    await assert.rejects(sessions.handle('codex.read', { operationId: 'login' }, owner), /owner_invalid/);
    if (scenario !== 'no-input') await rpc('write', { data: scenario === 'bad-code' ? 'bad-code\n' : code + '\n' });
    if (scenario === 'disconnect') {
      const child = sessions.sessions.get('login').child;
      const closed = once(child, 'close');
      sessions.closeAll();
      await closed;
      await assert.rejects(rpc('read'), /missing/);
    } else {
      await rpc('close', scenario === 'cancel' ? { signal: 'SIGTERM' } : {});
      const result = await poll(rpc, result => result.done);
      assert.equal(result.exitCode, scenario === 'bad-code' ? 1 : 0, scenario);
    }
    assert.equal(fs.existsSync(marker), false, scenario);
    assert.deepEqual(await rpc('status'), { ok: true, status: 'not_configured' });
  }
});

// Real loopback TLS and candidate CLI daemon, but a disposable executable and
// enrollment state; no installed gateway, OAuth account or external traffic.
test('candidate gateway CLI exposes Antigravity only through private TLS RPC', { skip: linuxOnly, timeout: 15_000 }, async t => {
  const { root, stateDir, profile, marker, exe } = fixture(t);
  const key = path.join(root, 'key.pem');
  const cert = path.join(root, 'cert.pem');
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=localhost',
    '-addext', 'subjectAltName=IP:127.0.0.1', '-keyout', key, '-out', cert], { stdio: 'ignore' });
  const secret = 'fixture-gateway-enrollment-secret';
  const listener = new GatewayControllerListener({ gateways: [{ gatewayId: 'test-gateway', controllerId: 'controller', secret }],
    serverOptions: { key: fs.readFileSync(key), cert: fs.readFileSync(cert) } });
  const listening = once(listener, 'listening');
  listener.listen(0, '127.0.0.1');
  let child;
  let logs = '';
  try {
    await listening;
    const { port } = listener.server.address();
    const authenticated = once(listener, 'gatewayAuthenticated', { signal: AbortSignal.timeout(5000) });
    child = spawn(process.execPath, [fileURLToPath(new URL('./cli.mjs', import.meta.url))], {
      env: { PATH: process.env.PATH, LANG: 'C.UTF-8', BURROW_GATEWAY_CONTROLLER_URL: `tls://127.0.0.1:${port}`,
        BURROW_GATEWAY_STATE_DIR: stateDir, BURROW_GATEWAY_ID: 'test-gateway', BURROW_GATEWAY_ENROLLMENT_TOKEN: secret,
        BURROW_GATEWAY_CA_FILE: cert, BURROW_ANTIGRAVITY_EXECUTABLE: exe, GOOGLE_OAUTH_TOKEN: 'fixture-ambient-token' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    child.stdout.on('data', data => { logs += data; }); child.stderr.on('data', data => { logs += data; });
    await authenticated;
    const seen = [];
    for (const event of ['gatewayAccepted', 'gatewayEvent', 'gatewayResponse', 'gatewayProtocolError']) listener.on(event, value => seen.push(value));
    const controller = createProcessController(listener);
    const rpc = (action, params = {}) => controller.codexRpc({ targetId: 'test-gateway', method: `antigravity.${action}`, params: { operationId: 'fixture', ...params } });
    assert.deepEqual(await rpc('status', { operationId: 'unrelated' }), { ok: true, status: 'not_configured' });
    await assert.rejects(rpc('login', { cwd: root }), /antigravity_invocation_invalid/);
    await rpc('login');
    assert.equal((await poll(rpc, (_result, data) => data.includes(challenge))).data, challenge + '\n');
    await rpc('write', { data: code + '\n' });
    assert.equal((await rpc('status')).status, 'not_configured');
    assert.equal((await rpc('close')).closed, false, 'signal-less close sends EOF');
    const complete = await poll(rpc, result => result.done);
    assert.equal(complete.exitCode, 0);
    assert.equal(complete.data, 'authorization accepted\n');
    assert.equal((await rpc('status')).status, 'signed_in');
    assert.equal(fs.statSync(marker).mode & 0o777, 0o600);
    assert.equal(fs.statSync(marker).size, 0);
    assert.equal(fs.statSync(profile).mode & 0o777, 0o700);
    await rpc('open', { cwd: root });
    const { data } = await poll(rpc, (_result, data) => data.endsWith('\n'));
    assert.deepEqual(JSON.parse(data), { cwd: root, home: profile, config: path.join(profile, '.config'),
      data: path.join(profile, '.local', 'share'), cache: path.join(profile, '.cache'), ambient: false });
    const frame = '{"jsonrpc":"2.0","id":1,"method":"initialize"}\n';
    await rpc('write', { data: frame });
    await rpc('close');
    assert.equal((await poll(rpc, result => result.done)).data, frame);
    assert.deepEqual(await rpc('clear-sign-in', { operationId: null }), { ok: true });
    assert.equal((await rpc('status')).status, 'not_configured');
    assert.equal(fs.existsSync(marker), false);
    assert.deepEqual(seen, []);
    assert.deepEqual(listener.snapshotOperationActivity().operations, []);
    assert.equal(fs.existsSync(path.join(stateDir, 'operations.json')), false);
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const closed = once(child, 'close');
      child.kill('SIGTERM');
      await closed;
    }
    await listener.close();
    assert.equal(logs, '');
  }
});
