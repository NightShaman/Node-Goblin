import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const deploy = fileURLToPath(new URL('../deploy/', import.meta.url));
const executable = name => spawnSync('sh', ['-c', 'command -v "$1"', 'sh', name], {
  encoding: 'utf8',
}).stdout.trim();

function fixture(t, initial) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ng-linux-node-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  const root = path.join(dir, 'root');
  fs.mkdirSync(bin);
  fs.mkdirSync(root);
  for (const tool of ['awk', 'cat', 'chmod', 'cp', 'dirname', 'find', 'ln', 'mkdir', 'mktemp', 'mv', 'rm', 'sh', 'tar']) {
    fs.symlinkSync(executable(tool), path.join(bin, tool));
  }
  const double = (name, body) => fs.writeFileSync(path.join(bin, name), `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o755 });
  double('id', 'echo 0');
  double('grep', `
if [ "${'$'}{3:-}" = /etc/os-release ]; then [ "$DISTRO" = ubuntu ]; exit; fi
exec "$REAL_GREP" "$@"
`);
  double('install', `
case "$*" in
  */etc/apt/*)
    printf 'install %s\\n' "$*" >> "$LOG"
    case "$*" in
      */sources.list.d/nodesource.list) cat "$3" >> "$LOG" ;;
    esac ;;
  *) [ "$STAGING" = yes ] && exec "$REAL_INSTALL" "$@"
     echo 'unexpected host asset installation' >> "$LOG"; exit 91 ;;
esac
`);
  double('curl', 'echo "curl $*" >> "$LOG"; [ "$2" = https://deb.nodesource.com/gpgkey/nodesource-repo.gpg.key ]; touch_key=$4; : > "$touch_key"');
  double('gpg', 'echo "gpg $*" >> "$LOG"; : > "$4"');
  double('apt-cache', `
echo "apt-cache $*" >> "$LOG"
echo 'nodejs | 26.0.0 | http://archive.ubuntu.com/ubuntu stable/main amd64 Packages'
echo 'nodejs | 24.99.0 | http://archive.ubuntu.com/ubuntu stable/main amd64 Packages'
echo 'nodejs | 24.12.0-1nodesource1 | https://deb.nodesource.com/node_24.x nodistro/main amd64 Packages'
`);
  double('apt-get', `
echo "apt-get $*" >> "$LOG"
[ "$DEBIAN_FRONTEND" = noninteractive ]
case "$*" in
  'install -y --allow-downgrades nodejs=24.12.0-1nodesource1')
    [ "$PROVISION" != fail ] || exit 33
    [ "$PROVISION" = shadowed ] || cp "$BIN/node24" "$BIN/node" ;;
esac
`);
  double('node24', `
if [ "$1" = -p ]; then echo 24.12.0; exit 0; fi
if [ "$STAGING" = yes ]; then exec "$REAL_NODE" "$@"; fi
# Stop host-mode runs once the runtime check has passed and validation begins.
echo "validated with Node 24" >> "$LOG"
exit 42
`);
  if (initial === 'supported') fs.copyFileSync(path.join(bin, 'node24'), path.join(bin, 'node'));
  else if (initial === 'broken') double('node', 'exit 127');
  else if (initial) double('node', `echo ${initial}`);
  for (const command of ['getent', 'groupadd', 'useradd', 'systemctl', 'npm']) {
    double(command, `echo 'unexpected ${command}' >> "$LOG"; exit 91`);
  }

  const log = path.join(dir, 'calls');
  const run = ({ flags = [], tty, staging = false, distro = 'ubuntu', provision = 'ok', stdin = 'yes\n' } = {}) => {
    const args = [path.join(deploy, 'install.sh'), '--no-systemd',
      ...(staging ? ['--root', root, '--skip-account'] : []), ...flags];
    const options = {
      env: { ...process.env, PATH: bin, BIN: bin, LOG: log, BURROW_GATEWAY_ROOT: '/',
        DISTRO: distro, PROVISION: provision, STAGING: staging ? 'yes' : 'no',
        REAL_GREP: executable('grep'), REAL_INSTALL: executable('install'), REAL_NODE: process.execPath },
      encoding: 'utf8', timeout: 8000,
    };
    // Give the terminal and the installer's stdin independent streams.
    const result = tty === undefined
      ? spawnSync('sh', args, { ...options, input: stdin, detached: true })
      : spawnSync(executable('script'), ['-qec', 'printf "piped installer input\\n" | sh "$INSTALLER" --no-systemd', '/dev/null'], {
        ...options, env: { ...options.env, INSTALLER: args[0] }, input: tty, detached: true,
      });
    assert.ifError(result.error);
    const calls = fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '';
    assert.doesNotMatch(calls, /unexpected/);
    return { ...result, calls, output: result.stdout + result.stderr };
  };
  return { run, root };
}

for (const [scenario, initial] of [['missing', undefined], ['old', '22.1.0'], ['future', '25.0.0'], ['broken', 'broken']]) {
  test(`explicit unattended consent repairs ${scenario} Node before validation`, t => {
    const result = fixture(t, initial).run({ flags: ['--install-node'] });
    assert.equal(result.status, 1, result.output); // Fixture stops at package syntax validation.
    assert.match(result.calls, /signed-by=\/etc\/apt\/keyrings\/nodesource\.gpg/);
    assert.match(result.calls, /apt-get install -y --allow-downgrades nodejs=24\.12\.0-1nodesource1\nvalidated with Node 24/);
  });
}

for (const answer of ['Y', 'y', 'Yes', 'yes']) {
  test(`terminal consent ${answer} works with separate piped stdin`, t => {
    const result = fixture(t).run({ tty: `${answer}\n` });
    assert.match(result.output, /Install or replace Node.js system-wide/);
    assert.match(result.calls, /validated with Node 24/);
  });
}

for (const [scenario, tty] of [['declined', 'No\n'], ['EOF', '\x04'], ['no tty despite yes on stdin', undefined]]) {
  test(`manual guidance after ${scenario}`, t => {
    const result = fixture(t).run({ tty });
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, /Install Node.js 24.x manually/);
    assert.equal(result.calls, '');
    if (tty === undefined) assert.doesNotMatch(result.output, /\[y\/N\]/);
    else assert.match(result.output, /\[y\/N\]/);
  });
}

test('unsupported distributions reject automatic installation', t => {
  const result = fixture(t).run({ flags: ['--install-node'], distro: 'debian' });
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /requires Ubuntu with APT[\s\S]*Install Node.js 24.x manually/);
  assert.equal(result.calls, '');
});

for (const [provision, message] of [['fail', /installation failed/], ['shadowed', /runtime selected on PATH is still/]]) {
  test(`provisioning ${provision} aborts before package validation`, t => {
    const result = fixture(t, '22.1.0').run({ flags: ['--install-node'], provision });
    assert.equal(result.status, 1, result.output);
    assert.match(result.output, message);
    assert.match(result.calls, /apt-get install .*nodejs=/);
    assert.doesNotMatch(result.calls, /validated/);
    assert.doesNotMatch(result.output, /Node Goblin installed/);
  });
}

test('staging never provisions missing Node, even with explicit consent', t => {
  const { run, root } = fixture(t);
  const result = run({ staging: true, flags: ['--install-node'] });
  assert.equal(result.status, 1, result.output);
  assert.match(result.output, /Staging requires Node.js 24.x/);
  assert.equal(result.calls, '');
  assert.deepEqual(fs.readdirSync(root), []);
});

test('existing Node 24 installs Mini under a staging root without provisioning', t => {
  const { run, root } = fixture(t, 'supported');
  const result = run({ staging: true, flags: ['--install-node'] });
  assert.equal(result.status, 0, result.output);
  assert.equal(result.calls, '');
  assert.ok(fs.existsSync(path.join(root, 'opt/burrow-host-gateway/VERSION')));
});

test('existing Node 24 skips the host prompt and provisioning', t => {
  const result = fixture(t, 'supported').run({ tty: '' });
  assert.doesNotMatch(result.output, /\[y\/N\]/);
  assert.equal(result.calls, 'validated with Node 24\n');
});
