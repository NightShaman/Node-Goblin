import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { CodexProcesses } from './lib/codex-process.mjs';

const skip = process.platform === 'linux' ? false : 'Antigravity gateway profiles are Linux-only';
const token = refresh => JSON.stringify({ token: { access_token: 'fixture-access', refresh_token: refresh, token_type: 'Bearer', expiry: '2030-01-01T00:00:00Z', expires_in: 3600, vendor_field: true }, auth_method: 'fixture', vendor_top: 42 });
const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

test('Antigravity stages authenticated token privately and cleans it on close', { skip }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-agy-'));
  const stateDir = path.join(root, 'state'); fs.mkdirSync(stateDir, { mode: 0o700 });
  const profileKey = 'a'.repeat(64), profile = path.join(stateDir, 'antigravity', profileKey);
  const tokenPath = path.join(profile, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  const exe = path.join(root, 'fixture-agy');
  fs.writeFileSync(exe, `#!${process.execPath}\nconst fs=require('fs'),p=require('path');\nconst f=p.join(process.env.HOME,'.gemini/antigravity-cli/antigravity-oauth-token');\nconst st=fs.statSync(f); if((st.mode&0o777)!==0o600)process.exit(91);\nconst body=JSON.parse(fs.readFileSync(f,'utf8'));\nprocess.stdout.write(JSON.stringify({args:process.argv.slice(2),cwd:process.cwd(),home:process.env.HOME,body,ambient:!!process.env.GOOGLE_OAUTH_TOKEN})+'\\n');\nprocess.stdin.pipe(process.stdout);\n`, { mode: 0o700 });
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const old = process.env.BURROW_ANTIGRAVITY_EXECUTABLE;
  process.env.BURROW_ANTIGRAVITY_EXECUTABLE = exe;
  t.after(() => old === undefined ? delete process.env.BURROW_ANTIGRAVITY_EXECUTABLE : process.env.BURROW_ANTIGRAVITY_EXECUTABLE = old);
  const sessions = new CodexProcesses({ stateDir }); t.after(() => sessions.closeAll());
  const owner = { connectionId: 'private-connection' }, operationId = 'agy1';
  const rpc = (method, extra = {}) => sessions.handle(`antigravity.${method}`, { operationId, ...extra }, owner);
  const params = { cwd: root, profileKey, credential: token('fixture-refresh') };
  await assert.rejects(rpc('open', { ...params, env: {} }), /invocation_invalid/);
  await assert.rejects(rpc('open', { ...params, profileKey: 'not-a-hash' }), /invocation_invalid/);
  await assert.rejects(rpc('open', { ...params, credential: token('') }), /auth_required/);
  assert.equal(fs.existsSync(tokenPath), false);
  assert.deepEqual(await rpc('open', params), { operationId });
  assert.equal(fs.statSync(profile).mode & 0o777, 0o700);
  assert.equal(fs.statSync(tokenPath).mode & 0o777, 0o600);
  await assert.rejects(sessions.handle('antigravity.open', { operationId: 'agy2', ...params }, { connectionId: 'other' }), /profile_in_use/);
  let data = '';
  for (let i = 0; i < 100 && !data.includes('\n'); i++) { data += (await rpc('read')).data; await delay(10); }
  const opened = JSON.parse(data);
  assert.deepEqual(opened.args, ['acp', '--stdio', '--dangerously-skip-permissions']);
  assert.equal(opened.cwd, root); assert.equal(opened.home, profile); assert.equal(opened.ambient, false);
  assert.deepEqual(opened.body, JSON.parse(params.credential));
  const child = sessions.sessions.get(operationId).child;
  const closed = once(child, 'close');
  await rpc('close', { signal: 'SIGTERM' });
  assert.equal(fs.existsSync(tokenPath), false);
  await closed;
  await rpc('read');
  assert.equal(sessions.sessions.has(operationId), false);
});

test('Antigravity overwrites crash residue and fails closed on unsafe token path', { skip }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gateway-agy-safe-'));
  const stateDir = path.join(root, 'state'); fs.mkdirSync(stateDir, { mode: 0o700 });
  const profileKey = 'b'.repeat(64), profile = path.join(stateDir, 'antigravity', profileKey);
  const tokenPath = path.join(profile, '.gemini', 'antigravity-cli', 'antigravity-oauth-token');
  fs.mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
  fs.writeFileSync(tokenPath, 'crash residue', { mode: 0o600 });
  const exe = path.join(root, 'fake'); fs.writeFileSync(exe, `#!${process.execPath}\nsetTimeout(()=>{},10000)\n`, { mode: 0o700 });
  const old = process.env.BURROW_ANTIGRAVITY_EXECUTABLE; process.env.BURROW_ANTIGRAVITY_EXECUTABLE = exe;
  t.after(() => { fs.rmSync(root, { recursive: true, force: true }); old === undefined ? delete process.env.BURROW_ANTIGRAVITY_EXECUTABLE : process.env.BURROW_ANTIGRAVITY_EXECUTABLE = old; });
  const sessions = new CodexProcesses({ stateDir }); t.after(() => sessions.closeAll());
  const owner = { connectionId: 'owner' }, args = { operationId: 'crash', cwd: root, profileKey, credential: token('refresh') };
  const rpc = (name, extra = {}) => sessions.handle(`antigravity.${name}`, { ...args, ...extra }, owner);
  await rpc('open');
  assert.equal(fs.readFileSync(tokenPath, 'utf8'), args.credential);
  const closed = once(sessions.sessions.get(args.operationId).child, 'close');
  sessions.closeAll();
  await closed;
  assert.equal(fs.existsSync(tokenPath), false);
  const outside = path.join(root, 'outside-token'); fs.writeFileSync(outside, 'keep');
  fs.symlinkSync(outside, tokenPath);
  await assert.rejects(rpc('open', { operationId: 'symlink' }), /profile_unavailable/);
  assert.equal(fs.readFileSync(outside, 'utf8'), 'keep');
});

test('retired Antigravity enrollment methods are not private process RPCs', async () => {
  const sessions = new CodexProcesses({ stateDir: '/tmp/unused' });
  for (const method of ['antigravity.login', 'antigravity.status', 'antigravity.clear-sign-in'])
    await assert.rejects(sessions.handle(method, {}, { connectionId: 'owner' }), /codex_method_invalid/);
});
