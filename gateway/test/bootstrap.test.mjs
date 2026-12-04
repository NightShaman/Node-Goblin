import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';

const script = path.resolve('..', 'install.sh');
const authority = fs.readFileSync(script, 'utf8').match(/^REPOSITORY=\$\{NODE_GOBLIN_REPOSITORY:-([^}]+)\}$/m)?.[1];

test('Mini Node Goblin bootstrap uses this repository release authority', () => {
  const text = fs.readFileSync(script, 'utf8');
  assert.ok(['NightShaman/Node-Goblin', 'GoblinKing-Burrow/Node-Goblin'].includes(authority));
  assert.match(text, /releases\/download\/v\$VERSION/);
  assert.match(text, /sha256sum -c/);
  assert.match(text, /releases\/latest/);
  assert.match(text, /YYYY\.MM\.DD\[\.N\]/);
  assert.match(text, /--controller and --node-id must be supplied together/);
  assert.doesNotMatch(text, /GoblinKing-Burrow\/Burrow|ENROLLMENT_TOKEN|PRIVATE_KEY|PASSWORD/);
  const syntax = spawnSync('sh', ['-n', script], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
});

test('Mini Node Goblin bootstrap help is usable without network access', () => {
  const result = spawnSync('sh', [script, '--help'], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /--version YYYY\.MM\.DD\[\.N\]/);
  assert.match(result.stderr, /sudo node-goblin configure/);
});

test('selected revisioned release is verified and passed to its package installer', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'node-goblin-bootstrap-'));
  try {
    const bin = path.join(tmp, 'bin'); fs.mkdirSync(bin);
    const name = 'node-goblin-2026.10.18.2';
    const root = path.join(tmp, name); fs.mkdirSync(path.join(root, 'deploy'), { recursive: true });
    fs.writeFileSync(path.join(root, 'deploy/install.sh'), '#!/bin/sh\nset -eu\n[ "$1" = --source ]\n[ "$2" = "$(dirname "$(dirname "$0")")" ]\nprintf "source-verified\\n" >> "$RECEIPT"\nprintf "%s\\n" "$@" > "$ARGS_LOG"\n', { mode: 0o755 });
    fs.writeFileSync(path.join(root, 'deploy/update.sh'), '#!/bin/sh\nset -eu\n[ "$1" = --source ]\nprintf "update-and-restart\\n" >> "$RECEIPT"\nprintf "%s\\n" "$@" > "$ARGS_LOG"\n', { mode: 0o755 });
    const archive = path.join(tmp, `${name}.tar.gz`);
    assert.equal(spawnSync('tar', ['-czf', archive, '-C', tmp, name]).status, 0);
    const digest = spawnSync('sha256sum', [archive], { encoding: 'utf8' }).stdout.split(' ')[0];
    fs.writeFileSync(`${archive}.sha256`, `${digest}  ${name}.tar.gz\n`);
    fs.writeFileSync(path.join(bin, 'id'), '#!/bin/sh\necho 0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/sh
set -eu
printf '%s\\n' "$*" >> "$URL_LOG"
case "$2" in
 https://github.com/$EXPECTED_REPOSITORY/releases/download/v2026.10.18.2/${name}.tar.gz) cp "$FIXTURE" "$4" ;;
 https://github.com/$EXPECTED_REPOSITORY/releases/download/v2026.10.18.2/${name}.tar.gz.sha256) cp "$FIXTURE.sha256" "$4" ;;
 *) echo 'unexpected release authority' >&2; exit 42 ;;
esac
`, { mode: 0o755 });
    const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, NODE_GOBLIN_VERSION: '2026.10.18.2', FIXTURE: archive, URL_LOG: path.join(tmp, 'urls'), RECEIPT: path.join(tmp, 'receipt'), ARGS_LOG: path.join(tmp, 'args'), EXPECTED_REPOSITORY: authority };
    const run = (args = [], extra = {}) => spawnSync('sh', ['-s', '--', ...args], {
      env: { ...env, ...extra }, encoding: 'utf8', input: fs.readFileSync(script),
    });
    const incomplete = run(['--controller', 'host:123']);
    assert.equal(incomplete.status, 2); assert.equal(fs.existsSync(env.URL_LOG), false);
    const invalid = run(['--version', '2026.10.18.0']);
    assert.equal(invalid.status, 2); assert.equal(fs.existsSync(env.URL_LOG), false);
    const wrong = run([], { NODE_GOBLIN_REPOSITORY: 'NightShaman/Burrow' });
    assert.equal(wrong.status, 42); assert.equal(fs.existsSync(env.RECEIPT), false);
    const conflicting = run(['--update', '--controller', 'host:123', '--node-id', 'node']);
    assert.equal(conflicting.status, 2);
    assert.equal(fs.existsSync(env.RECEIPT), false);
    const good = run(['--with-codex', '--install-node', '--with-claude', '--with-antigravity']); assert.equal(good.status, 0, good.stderr);
    assert.equal(fs.readFileSync(env.RECEIPT, 'utf8'), 'source-verified\n');
    assert.deepEqual(fs.readFileSync(env.ARGS_LOG, 'utf8').trim().split('\n').slice(2), ['--install-node', '--with-codex', '--with-claude', '--with-antigravity']);
    const updated = run(['--update', '--with-claude', '--install-node', '--with-codex', '--with-antigravity']);
    assert.equal(updated.status, 0, updated.stderr);
    assert.deepEqual(fs.readFileSync(env.ARGS_LOG, 'utf8').trim().split('\n').slice(2), ['--install-node', '--with-codex', '--with-claude', '--with-antigravity']);
    assert.equal(fs.readFileSync(env.RECEIPT, 'utf8'), 'source-verified\nupdate-and-restart\n');
    assert.doesNotMatch(updated.stdout, /Next:.*configure/);
    for (const repository of ['NightShaman/Node-Goblin', 'GoblinKing-Burrow/Node-Goblin']) {
      const selected = run(['--update'], { NODE_GOBLIN_REPOSITORY: repository, EXPECTED_REPOSITORY: repository });
      assert.equal(selected.status, 0, selected.stderr);
    }
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

const installUrl = repository => `https://raw.githubusercontent.com/${repository}/main/install.sh`;
function documentedCommands(file) {
  return [...fs.readFileSync(path.resolve('..', file), 'utf8').matchAll(/```bash\n([\s\S]*?)```/g)]
    .map(match => match[1].trim())
    .filter(command => command.includes('curl -fsSL https://raw.githubusercontent.com/'));
}

test('documented installers keep sudo before the pipeline and release authorities separate', () => {
  const commands = documentedCommands('README.md');
  assert.equal(commands.length, 3);
  for (const [command, repository, update] of [
    [commands[0], 'GoblinKing-Burrow/Node-Goblin', false],
    [commands[1], 'GoblinKing-Burrow/Node-Goblin', true],
    [commands[2], 'NightShaman/Node-Goblin', true],
    [documentedCommands('docs/installation.md')[0], 'GoblinKing-Burrow/Node-Goblin', false],
  ]) {
    assert.ok(command.startsWith(`sudo env NODE_GOBLIN_REPOSITORY=${repository} sh -c '`), command);
    assert.ok(command.includes(`curl -fsSL ${installUrl(repository)} | sh -s --`), command);
    assert.equal(command.includes('--update'), update, command);
    assert.doesNotMatch(command, /\|\s*sudo\b/);
    assert.equal(spawnSync('sh', ['-n'], { input: command }).status, 0, command);
  }
});

function replyAfterPrompt(command, answer) {
  return new Promise((resolve, reject) => {
    const child = spawn('script', ['-qec', command, '/dev/null'], { detached: true });
    let output = '';
    let replied = false;
    let timedOut = false;
    let replyTimer;
    const timeout = setTimeout(() => {
      timedOut = true;
      // script closes its PTY and terminates the command on SIGTERM.
      child.kill('SIGTERM');
    }, 6000);
    const receive = chunk => {
      output += chunk.toString();
      if (!replied && output.includes('[y/N]')) {
        replied = true;
        replyTimer = setTimeout(() => child.stdin.write(answer), 50);
      }
    };
    child.stdout.on('data', receive);
    child.stderr.on('data', receive);
    child.stdin.on('error', () => {}); // The PTY can close immediately after its reply.
    child.once('error', error => { clearTimeout(timeout); clearTimeout(replyTimer); reject(error); });
    child.once('close', status => {
      clearTimeout(timeout);
      clearTimeout(replyTimer);
      resolve({ status, output, replied, timedOut });
    });
  });
}

test('documented bootstrap commands receive delayed terminal answers through real sudo', async t => {
  if (process.platform !== 'linux' || spawnSync('sudo', ['-n', 'true']).status !== 0 ||
      spawnSync('script', ['--version']).status !== 0) {
    t.skip('requires Linux, util-linux script, and passwordless sudo; prompt-only, never installs host packages');
    return;
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'node-goblin-sudo-prompt-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const payload = path.join(tmp, 'prompt.sh');
  fs.writeFileSync(payload, `. ${JSON.stringify(path.resolve('deploy/package-common.sh'))}
echo "release-repository=$NODE_GOBLIN_REPOSITORY"
if confirm_package_node_install; then echo CONSENT_ACCEPTED; else echo CONSENT_DECLINED; fi
`);
  const commands = [...documentedCommands('README.md'), ...documentedCommands('docs/installation.md')];
  for (const [index, original] of commands.entries()) {
    const repository = original.includes(installUrl('NightShaman/Node-Goblin'))
      ? 'NightShaman/Node-Goblin' : 'GoblinKing-Burrow/Node-Goblin';
    // Replace only the network fetch with a harmless prompt-only payload. Keep
    // the documented sudo/pipeline topology; no APT, install, or service changes.
    const command = original.replace('sudo ', 'sudo -n ')
      .replace(`curl -fsSL ${installUrl(repository)}`, `cat ${JSON.stringify(payload)}`);
    for (const answer of ['Y\n', 'No\n']) {
      await t.test(`command ${index + 1}: ${answer.trim()}`, async () => {
        const result = await replyAfterPrompt(command, answer);
        assert.equal(result.timedOut, false, result.output);
        assert.equal(result.status, 0, result.output);
        assert.equal(result.replied, true, result.output);
        assert.ok(result.output.includes(`release-repository=${repository}`), result.output);
        assert.match(result.output, answer === 'Y\n' ? /CONSENT_ACCEPTED/ : /CONSENT_DECLINED/);
      });
    }
  }
});
