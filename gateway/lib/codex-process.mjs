import { spawn } from 'node:child_process';
import { statSync, accessSync, mkdirSync, writeFileSync, readFileSync, readdirSync, lstatSync, rmSync, constants } from 'node:fs';
import path from 'node:path';
import { StringDecoder } from 'node:string_decoder';

function findExecutable(env, override, name) {
  const candidates = override ? [override] :
    [...String(env.PATH || '').split(path.delimiter).filter(path.isAbsolute), '/usr/local/bin', '/usr/bin', '/bin'].map(dir => path.join(dir, name));
  for (const file of candidates) {
    try { if (path.isAbsolute(file) && statSync(file).isFile()) { accessSync(file, constants.X_OK); return file; } } catch {}
  }
  return null;
}

export function codexExecutable(env = process.env) { return findExecutable(env, env.BURROW_CODEX_EXECUTABLE, 'codex'); }
export function claudeExecutable(env = process.env) { return findExecutable(env, env.BURROW_CLAUDE_EXECUTABLE, 'claude'); }
export function geminiExecutable(env = process.env) { return findExecutable(env, env.BURROW_GEMINI_EXECUTABLE, 'gemini'); }

const privateProcessMethods = new Set([
  ...['codex', 'claude', 'gemini', 'antigravity'].flatMap(runtime => ['open', 'write', 'read', 'close'].map(action => `${runtime}.${action}`)),
  'antigravity.login', 'antigravity.status', 'antigravity.clear-sign-in',
]);
export const isPrivateProcessMethod = method => privateProcessMethods.has(method);

// Static error codes can cross the private RPC boundary; filesystem and spawn
// errors must not disclose paths, environment, or raw CLI output.
export class AntigravityError extends Error {}
const agyMarker = cwd => path.join(cwd, '.burrow-oauth-enrolled');
const agyEnvKeys = ['PATH','LANG','LC_ALL','LC_CTYPE','TZ','TERM','TMPDIR','SSL_CERT_FILE','SSL_CERT_DIR','HTTPS_PROXY','HTTP_PROXY','NO_PROXY','https_proxy','http_proxy','no_proxy'];
function antigravityProfile(stateDir, create = true) {
  if (process.platform !== 'linux') throw new AntigravityError('antigravity_platform_unsupported');
  if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir)) throw new AntigravityError('antigravity_profile_unavailable');
  const root = path.join(stateDir, 'antigravity');
  const cwd = path.join(root, 'default');
  for (const dir of [root, cwd]) {
    try {
      if (create) {
        try { mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      }
      const stat = lstatSync(dir);
      if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid()) throw new Error();
    } catch (error) {
      if (!create && error.code === 'ENOENT') return null;
      throw new AntigravityError('antigravity_profile_unavailable');
    }
  }
  const childEnv = Object.fromEntries(agyEnvKeys.filter(key => typeof process.env[key] === 'string').map(key => [key, process.env[key]]));
  // Match Core's CLI-owned Linux HOME and XDG layout, without inheriting
  // ambient auth, desktop, or gateway/controller credentials.
  return { cwd, env: { ...childEnv, HOME: cwd, XDG_CONFIG_HOME: path.join(cwd, '.config'),
    XDG_DATA_HOME: path.join(cwd, '.local', 'share'), XDG_CACHE_HOME: path.join(cwd, '.cache') } };
}

export function antigravityExecutable(env = process.env) {
  return process.platform === 'linux' ? findExecutable(env, env.BURROW_ANTIGRAVITY_EXECUTABLE, 'agy') : null;
}

// Accept only the headless JSONL contract, never arbitrary CLI flags or env.
export function validateClaudeInvocation({ args, token } = {}) {
  const prefix = ['-p', '--output-format', 'stream-json', '--input-format', 'stream-json', '--verbose', '--allowedTools', 'Bash,Edit,Write,Read,Glob,Grep,NotebookEdit', '--permission-prompts', 'none', '--model'];
  if (!Array.isArray(args) || ![12, 14].includes(args.length)
    || prefix.some((arg, i) => args[i] !== arg)
    || typeof args[11] !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,239}$/.test(args[11])
    || (args.length === 14 && (args[12] !== '--resume' || typeof args[13] !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(args[13])))
    || typeof token !== 'string' || !token.length || token.length > 16384 || /[\x00-\x20\x7f]/.test(token)) {
    throw new Error('claude_invocation_invalid');
  }
  return [...args];
}

// Only the headless stream-json contract; credentials never become CLI flags.
export function validateGeminiInvocation({ args, apiKey } = {}) {
  const trust = args?.[8] === '--skip-trust' ? 1 : 0;
  if (!Array.isArray(args) || ![8 + trust, 10 + trust].includes(args.length)
    || args[0] !== '-p' || args[2] !== '--output-format' || args[3] !== 'stream-json'
    || args[4] !== '--model' || args[6] !== '--approval-mode' || args[7] !== 'yolo'
    || typeof args[5] !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,239}$/.test(args[5])
    || typeof args[1] !== 'string' || !args[1].length || Buffer.byteLength(args[1]) > 96 * 1024 || args[1].includes('\0')
    || (args.length === 10 + trust && (args[8 + trust] !== '--resume' || typeof args[9 + trust] !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(args[9 + trust])))
    || typeof apiKey !== 'string' || !apiKey.length || apiKey.length > 16384 || /[\x00-\x20\x7f]/.test(apiKey)) {
    throw new Error('gemini_invocation_invalid');
  }
  return [...args];
}

// Linux /proc identities let cancellation follow detached descendants without
// signalling a PID that has since been reused. Never inspect/kill a tree on
// successful completion: CLIs may intentionally leave background work running.
function linuxProcess(pid) {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    return { pid: Number(pid), parent: Number(fields[1]), start: fields[19] };
  } catch { return null; }
}

function trackDescendants(tracked) {
  const processes = new Map();
  try {
    for (const pid of readdirSync('/proc')) {
      if (!/^\d+$/.test(pid)) continue;
      const info = linuxProcess(pid);
      if (info) processes.set(info.pid, info);
    }
  } catch { return; }
  const parents = new Set();
  for (const [pid, start] of tracked) if (processes.get(pid)?.start === start) parents.add(pid);
  // Include every generation, irrespective of session or process group.
  let changed;
  do {
    changed = false;
    for (const info of processes.values()) {
      if (!parents.has(info.pid) && parents.has(info.parent)) {
        parents.add(info.pid); tracked.set(info.pid, info.start); changed = true;
      }
    }
  } while (changed);
}

function terminateTree(entry, signal = 'SIGTERM') {
  if (entry.cancelling) return;
  entry.cancelling = true;
  const child = entry.child;
  const tracked = new Map();
  if (entry.identity) tracked.set(child.pid, entry.identity);
  if (process.platform === 'linux') trackDescendants(tracked);
  const send = sig => {
    // Preserve the process-group fallback on other POSIX platforms. On Linux
    // only use it while the original group leader still has its identity.
    const rootAlive = process.platform !== 'linux' || (entry.identity && linuxProcess(child.pid)?.start === entry.identity);
    if (rootAlive) {
      try {
        if (child.pid && process.platform !== 'win32') process.kill(-child.pid, sig);
        else child.kill(sig);
      } catch {}
    }
    for (const [pid, start] of tracked) {
      if (linuxProcess(pid)?.start === start) { try { process.kill(pid, sig); } catch {} }
    }
  };
  send(signal);
  if (signal === 'SIGKILL') return;
  // Not entry.timer: close/read/destroy may consume the session before this
  // grace period expires, but detached TERM-resistant children still need KILL.
  const cleanup = setTimeout(() => {
    if (process.platform === 'linux') trackDescendants(tracked);
    send('SIGKILL');
  }, 500);
  cleanup.unref?.();
}

// Memory-only, connection-owned interactive IPC. No journal, output events,
// telemetry or raw diagnostics. Gemini returns bounded redacted diagnostic text
// only through this private authenticated RPC, never public evidence.
export class CodexProcesses {
  constructor({ executable = () => codexExecutable(), claudeExecutable: resolveClaude = () => claudeExecutable(), geminiExecutable: resolveGemini = () => geminiExecutable(), stateDir, spawnProcess = spawn } = {}) {
    this.executable = executable; this.claudeExecutable = resolveClaude; this.geminiExecutable = resolveGemini; this.spawnProcess = spawnProcess; this.stateDir = stateDir; this.sessions = new Map();
  }
  async handle(method, params, owner) {
    if (!owner?.connectionId) throw new Error('codex_authenticated_transport_required');
    if (!isPrivateProcessMethod(method)) throw new Error('codex_method_invalid');
    const [runtime, action] = method.split('.');
    const stateDir = this.stateDir ?? process.env.BURROW_GATEWAY_STATE_DIR;
    if (runtime === 'antigravity' && action === 'status') {
      let status = 'not_configured';
      try {
        if (!antigravityExecutable()) throw new Error();
        const { cwd } = antigravityProfile(stateDir);
        if (lstatSync(agyMarker(cwd), { throwIfNoEntry: false })?.isFile()) status = 'signed_in';
      } catch { status = 'cli_unavailable'; }
      return { ok: true, status };
    }
    if (runtime === 'antigravity' && action === 'clear-sign-in') {
      const profile = antigravityProfile(stateDir, false);
      try { if (profile) rmSync(agyMarker(profile.cwd), { force: true }); }
      catch { throw new AntigravityError('antigravity_status_clear_failed'); }
      return { ok: true };
    }
    const id = params.operationId;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error('codex_operation_invalid');
    let entry = this.sessions.get(id);
    if (entry && (entry.owner !== owner.connectionId || entry.runtime !== runtime)) throw new Error('codex_owner_invalid');
    if (action === 'open' || action === 'login') {
      if (entry || this.sessions.size >= 8) throw new Error('codex_session_limit_or_conflict');
      const agy = runtime === 'antigravity';
      const login = action === 'login';
      if (agy && Object.keys(params).some(key => key !== 'operationId' && (login || key !== 'cwd'))) throw new AntigravityError('antigravity_invocation_invalid');
      if (login && this.activeLogin) throw new AntigravityError('antigravity_login_in_progress');
      if (!login && (typeof params.cwd !== 'string' || params.cwd.length > 4096 || !path.isAbsolute(params.cwd)
        || !statSync(params.cwd, { throwIfNoEntry: false })?.isDirectory())) throw new Error('codex_cwd_invalid');
      const profile = agy ? antigravityProfile(stateDir) : null;
      const args = agy ? (login ? ['acp', '--login'] : ['acp', '--stdio', '--dangerously-skip-permissions'])
        : runtime === 'claude' ? validateClaudeInvocation(params) : runtime === 'gemini' ? validateGeminiInvocation(params) : ['app-server', '--listen', 'stdio://'];
      const executable = agy ? antigravityExecutable() : runtime === 'claude' ? this.claudeExecutable() : runtime === 'gemini' ? this.geminiExecutable() : this.executable();
      if (!executable) {
        if (agy) throw new AntigravityError('antigravity_executable_unavailable');
        throw new Error('codex_unavailable');
      }
      const codexHome = process.env.CODEX_HOME || (process.env.BURROW_GATEWAY_STATE_DIR ? path.join(process.env.BURROW_GATEWAY_STATE_DIR, 'codex') : null);
      if (runtime === 'codex' && codexHome) mkdirSync(codexHome, { recursive: true, mode: 0o700 });
      let env;
      if (agy) env = profile.env;
      else if (runtime === 'claude') {
        env = { ...process.env };
        for (const key of Object.keys(env)) if (/^(ANTHROPIC_|CLAUDE_CODE_|CLAUDECODE$)/.test(key)) delete env[key];
        // Service accounts may have /nonexistent as their login home. Keep CLI
        // config/cache writable without borrowing root's interactive profile.
        if (process.env.BURROW_GATEWAY_STATE_DIR) {
          env.HOME = path.join(process.env.BURROW_GATEWAY_STATE_DIR, 'claude');
          env.CLAUDE_CONFIG_DIR = path.join(env.HOME, '.claude');
          mkdirSync(env.CLAUDE_CONFIG_DIR, { recursive: true, mode: 0o700 });
        }
        env.CLAUDE_CODE_OAUTH_TOKEN = params.token;
      } else if (runtime === 'gemini') {
        env = { ...process.env };
        // Do not let ambient OAuth, Vertex or service-account auth override the
        // selected API key. This environment is private to this child only.
        for (const key of Object.keys(env)) if (/^(GEMINI_|GOOGLE_|GCLOUD_|CLOUDSDK_)/.test(key)) delete env[key];
        if (process.env.BURROW_GATEWAY_STATE_DIR) {
          env.HOME = path.join(process.env.BURROW_GATEWAY_STATE_DIR, 'gemini');
          mkdirSync(path.join(env.HOME, '.gemini'), { recursive: true, mode: 0o700 });
        }
        env.GEMINI_API_KEY = params.apiKey;
        // System scope wins over workspace and existing interactive auth settings.
        if (env.HOME) {
          const settingsPath = path.join(env.HOME, '.gemini', 'burrow-system-settings.json');
          mkdirSync(path.dirname(settingsPath), { recursive: true, mode: 0o700 });
          writeFileSync(settingsPath, JSON.stringify({ security: { auth: { selectedType: 'gemini-api-key', enforcedType: 'gemini-api-key', useExternal: false } } }), { mode: 0o600 });
          env.GEMINI_CLI_SYSTEM_SETTINGS_PATH = settingsPath;
        }
      } else if (codexHome) env = { ...process.env, CODEX_HOME: codexHome };
      const child = this.spawnProcess(executable, args, {
        cwd: login ? profile.cwd : params.cwd, ...(env ? { env } : {}), stdio: ['pipe', 'pipe', 'pipe'], shell: false, detached: process.platform !== 'win32',
      });
      entry = { child, identity: process.platform === 'linux' ? linuxProcess(child.pid)?.start : null, runtime, owner: owner.connectionId, login, submitted: false, data: '', done: false };
      this.sessions.set(id, entry);
      if (login) this.activeLogin = entry;
      const destroy = () => { if (this.sessions.get(id) === entry) this.destroy(id); };
      const stdoutDecoder = new StringDecoder('utf8');
      const append = data => {
        if (this.sessions.get(id) !== entry) return;
        entry.data += data;
        if (Buffer.byteLength(entry.data) > 8 * 1024 * 1024) destroy();
      };
      child.stdout.on('data', chunk => append(stdoutDecoder.write(chunk)));
      if (login) { entry.timer = setTimeout(destroy, 10 * 60_000); entry.timer.unref?.(); }
      // Assemble complete lines before redacting so chunk-split keys cannot leak.
      // Drop oversized/structured tool lines rather than forwarding raw payloads.
      let diagnosticLine = '', droppingDiagnostic = false;
      const diagnosticDecoder = new StringDecoder('utf8');
      const sanitize = value => String(value || '').split(params.apiKey || '\0').join('[redacted]')
        .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 2000);
      const retainLine = () => {
        if (!droppingDiagnostic && !/[{}]|^\s*[\[]|tool[_ -]?(use|result|payload)|parameters\s*[:=]/i.test(diagnosticLine)) {
          entry.stderr = ((entry.stderr || '') + sanitize(diagnosticLine) + '\n').slice(-8000);
        }
        diagnosticLine = ''; droppingDiagnostic = false;
      };
      child.stderr.on('data', chunk => {
        // Login challenges may be printed to either stream. Never mix ACP
        // diagnostics into the executor's protocol stream.
        if (login) { append(diagnosticDecoder.write(chunk)); return; }
        if (runtime !== 'gemini') return;
        for (const part of diagnosticDecoder.write(chunk).split(/(?<=\n)/)) {
          if (!droppingDiagnostic) diagnosticLine += part;
          if (diagnosticLine.length > 32768) { diagnosticLine = ''; droppingDiagnostic = true; }
          if (part.endsWith('\n')) retainLine();
        }
      });
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', destroy);
      child.on('error', error => {
        if (runtime === 'gemini') entry.processError = sanitize(error?.message);
        else destroy();
      });
      child.on('close', (code, signal) => {
        if (this.activeLogin === entry) this.activeLogin = null;
        append(stdoutDecoder.end());
        if (login) append(diagnosticDecoder.end());
        if (runtime === 'gemini') { diagnosticLine += diagnosticDecoder.end(); retainLine(); }
        if (this.sessions.get(id) !== entry) return;
        if (login && code === 0 && !signal && !entry.cancelling && entry.submitted) {
          try { writeFileSync(agyMarker(profile.cwd), '', { flag: 'wx', mode: 0o600 }); }
          catch (error) { if (error.code !== 'EEXIST') code = 1; }
        }
        entry.done = true; entry.exitCode = code; entry.signal = signal;
        clearTimeout(entry.timer);
        entry.timer = setTimeout(destroy, 60_000); entry.timer.unref?.();
      });
      return { operationId: id };
    }
    if (!entry) {
      if (action === 'close') return { operationId: id, closed: true };
      throw new Error('codex_session_missing');
    }
    if (action === 'write') {
      if (entry.done || (entry.login && entry.cancelling) || typeof params.data !== 'string' || Buffer.byteLength(params.data) > 128 * 1024) throw new Error('codex_write_invalid');
      await new Promise((resolve, reject) => entry.child.stdin.write(params.data, error => {
        if (error) {
          if (entry.login && this.sessions.get(id) === entry) this.destroy(id);
          reject(new Error('codex_write_failed'));
        } else {
          if (entry.login && params.data.trim()) entry.submitted = true;
          resolve();
        }
      }));
      return { operationId: id, written: true };
    }
    if (action === 'read') {
      // Character bound is below frame byte bound even for four-byte UTF-8.
      let end = Math.min(entry.data.length, 32 * 1024);
      if (end < entry.data.length && /[\uD800-\uDBFF]/.test(entry.data[end - 1])) end--;
      const data = entry.data.slice(0, end); entry.data = entry.data.slice(data.length);
      const stderr = runtime === 'gemini' ? entry.stderr || '' : '';
      entry.stderr = '';
      const done = entry.done && !entry.data;
      if (done) { clearTimeout(entry.timer); this.sessions.delete(id); }
      return { operationId: id, data, done, ...(runtime === 'gemini' ? { stderr, ...(entry.processError ? { processError: entry.processError } : {}) } : {}), ...(done ? { exitCode: entry.exitCode, signal: entry.signal } : {}) };
    }
    if (action === 'close') {
      if (params.signal != null && !['SIGTERM', 'SIGKILL'].includes(params.signal)) throw new Error('codex_signal_invalid');
      if (params.signal) {
        terminateTree(entry, params.signal);
      } else entry.child.stdin.end();
      return { operationId: id, closed: entry.done };
    }
    throw new Error('codex_method_invalid');
  }
  destroy(id) {
    const entry = this.sessions.get(id); if (!entry) return;
    this.sessions.delete(id); clearTimeout(entry.timer); entry.data = '';
    if (!entry.done) terminateTree(entry);
    entry.done = true;
  }
  closeAll() { for (const id of this.sessions.keys()) this.destroy(id); }
}
