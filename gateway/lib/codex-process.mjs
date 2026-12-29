import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { statSync, accessSync, mkdirSync, writeFileSync, readFileSync, readdirSync, lstatSync, rmSync, renameSync, constants } from 'node:fs';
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
]);
export const isPrivateProcessMethod = method => privateProcessMethods.has(method);

// Static error codes can cross the private RPC boundary; filesystem and spawn
// errors must not disclose paths, environment, or raw CLI output.
export class AntigravityError extends Error {}
const agyEnvKeys = ['PATH','LANG','LC_ALL','LC_CTYPE','TZ','TERM','TMPDIR','SSL_CERT_FILE','SSL_CERT_DIR','HTTPS_PROXY','HTTP_PROXY','NO_PROXY','https_proxy','http_proxy','no_proxy'];
function antigravityProfile(stateDir, profileKey) {
  if (process.platform !== 'linux') throw new AntigravityError('antigravity_platform_unsupported');
  if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir) || !/^[a-f0-9]{64}$/.test(profileKey)) throw new AntigravityError('antigravity_profile_unavailable');
  const root = path.join(stateDir, 'antigravity');
  const cwd = path.join(root, profileKey);
  for (const dir of [root, cwd]) {
    try {
      try { mkdirSync(dir, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw error; }
      const stat = lstatSync(dir);
      if (!stat.isDirectory() || (stat.mode & 0o077) !== 0 || stat.uid !== process.getuid()) throw new Error();
    } catch { throw new AntigravityError('antigravity_profile_unavailable'); }
  }
  const childEnv = Object.fromEntries(agyEnvKeys.filter(key => typeof process.env[key] === 'string').map(key => [key, process.env[key]]));
  // Match Core's CLI-owned Linux HOME and XDG layout, without inheriting
  // ambient auth, desktop, or gateway/controller credentials.
  return { cwd, credentialPath: path.join(cwd, '.gemini', 'antigravity-cli', 'antigravity-oauth-token'), env: { ...childEnv, HOME: cwd, XDG_CONFIG_HOME: path.join(cwd, '.config'),
    XDG_DATA_HOME: path.join(cwd, '.local', 'share'), XDG_CACHE_HOME: path.join(cwd, '.cache') } };
}

function stageAntigravityCredential(profile, credential) {
  if (typeof credential !== 'string' || Buffer.byteLength(credential) > 64 * 1024) throw new AntigravityError('antigravity_credential_invalid');
  let parsed;
  try { parsed = JSON.parse(credential); } catch { throw new AntigravityError('antigravity_credential_invalid'); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !parsed.token || typeof parsed.token !== 'object' || Array.isArray(parsed.token)
    || typeof parsed.token.access_token !== 'string' || !parsed.token.access_token || typeof parsed.token.token_type !== 'string'
    || !Object.hasOwn(parsed.token, 'expiry') || !Object.hasOwn(parsed.token, 'expires_in')) throw new AntigravityError('antigravity_credential_invalid');
  if (typeof parsed.token.refresh_token !== 'string' || !parsed.token.refresh_token) throw new AntigravityError('antigravity_auth_required');
  const dir = path.dirname(profile.credentialPath);
  for (const part of [path.join(profile.cwd, '.gemini'), dir]) {
    try { mkdirSync(part, { mode: 0o700 }); } catch (error) { if (error.code !== 'EEXIST') throw new AntigravityError('antigravity_profile_unavailable'); }
    const st = lstatSync(part);
    if (!st.isDirectory() || st.isSymbolicLink() || (st.mode & 0o077) || st.uid !== process.getuid()) throw new AntigravityError('antigravity_profile_unavailable');
  }
  const staged = path.join(dir, `.agy-credential-${randomUUID()}`);
  try {
    const old = lstatSync(profile.credentialPath, { throwIfNoEntry: false });
    if (old && (!old.isFile() || old.uid !== process.getuid() || old.nlink !== 1)) throw new Error();
    writeFileSync(staged, credential, { flag: 'wx', mode: 0o600 });
    renameSync(staged, profile.credentialPath);
  } catch { throw new AntigravityError('antigravity_profile_unavailable'); }
  finally { rmSync(staged, { force: true }); }
}
function removeAntigravityCredential(profile) { try { rmSync(profile.credentialPath, { force: true }); } catch {} }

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
const READ_LEASE_MS = 60_000;
// Allow the default Core open RPC timeout, or a full preceding ACK retry
// window, before charging the next read's own retry budget.
const OPEN_READER_MS = 300_000 + READ_LEASE_MS;
const NEXT_READER_MS = READ_LEASE_MS + READ_LEASE_MS;
const MAX_FINAL_ACKS = 256;

export class CodexProcesses {
  // Payload-free receipts let a consumer retry a lost final ACK response.
  finalAcks = new Map();
  constructor({ executable = () => codexExecutable(), claudeExecutable: resolveClaude = () => claudeExecutable(), geminiExecutable: resolveGemini = () => geminiExecutable(), stateDir, spawnProcess = spawn } = {}) {
    this.executable = executable; this.claudeExecutable = resolveClaude; this.geminiExecutable = resolveGemini; this.spawnProcess = spawnProcess; this.stateDir = stateDir; this.sessions = new Map(); this.activeAntigravityProfiles = new Set();
  }
  async handle(method, params, owner, readProtocol, continuousReader) {
    if (!owner?.connectionId) throw new Error('codex_authenticated_transport_required');
    if (!isPrivateProcessMethod(method)) throw new Error('codex_method_invalid');
    const [runtime, action] = method.split('.');
    const stateDir = this.stateDir ?? process.env.BURROW_GATEWAY_STATE_DIR;
    const id = params.operationId;
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,128}$/.test(id)) throw new Error('codex_operation_invalid');
    let entry = this.sessions.get(id);
    const recoverable = readProtocol === 1 && owner.nativePairingId && owner.gatewayId && owner.nativeTransport;
    const matchingRead = session => session?.proof && action === 'read' && session.runtime === runtime
      && session.gatewayId === owner.gatewayId && session.pairing === owner.nativePairingId
      && session.proof === params.readProof && session.transport === owner.nativeTransport;
    if (action === 'read' && params.ack === true) {
      const receipt = this.finalAcks.get(params.readProof);
      if (matchingRead(receipt) && receipt.result.operationId === id && receipt.result.sequence === params.sequence
          && Date.now() < receipt.expires) return receipt.result;
    }
    if (entry) {
      const originalConnection = !entry.detached && entry.owner === owner.connectionId;
      const allowed = entry.proof && action === 'read'
        ? matchingRead(entry) && (originalConnection || entry.detached)
        : originalConnection && entry.runtime === runtime;
      if (!allowed) throw new Error('codex_owner_invalid');
    }
    if (entry?.expires && Date.now() >= entry.expires) { this.destroy(id); entry = null; }
    if (action === 'read' && !entry?.proof && ('readProof' in params || 'sequence' in params || 'ack' in params))
      throw new Error('codex_read_invalid');
    if (action === 'open') {
      if (entry || this.sessions.size >= 8) throw new Error('codex_session_limit_or_conflict');
      const agy = runtime === 'antigravity';
      if (agy && (Object.keys(params).sort().join(',') !== 'credential,cwd,operationId,profileKey' || typeof params.profileKey !== 'string' || !/^[a-f0-9]{64}$/.test(params.profileKey))) throw new AntigravityError('antigravity_invocation_invalid');
      if (typeof params.cwd !== 'string' || params.cwd.length > 4096 || !path.isAbsolute(params.cwd)
        || !statSync(params.cwd, { throwIfNoEntry: false })?.isDirectory()) throw new Error('codex_cwd_invalid');
      const profile = agy ? antigravityProfile(stateDir, params.profileKey) : null;
      if (agy && this.activeAntigravityProfiles.has(params.profileKey)) throw new AntigravityError('antigravity_profile_in_use');
      const args = agy ? ['acp', '--stdio', '--dangerously-skip-permissions']
        : runtime === 'claude' ? validateClaudeInvocation(params) : runtime === 'gemini' ? validateGeminiInvocation(params) : ['app-server', '--listen', 'stdio://'];
      const executable = agy ? antigravityExecutable() : runtime === 'claude' ? this.claudeExecutable() : runtime === 'gemini' ? this.geminiExecutable() : this.executable();
      if (!executable) {
        if (agy) throw new AntigravityError('antigravity_executable_unavailable');
        throw new Error('codex_unavailable');
      }
      const codexHome = process.env.CODEX_HOME || (process.env.BURROW_GATEWAY_STATE_DIR ? path.join(process.env.BURROW_GATEWAY_STATE_DIR, 'codex') : null);
      if (runtime === 'codex' && codexHome) mkdirSync(codexHome, { recursive: true, mode: 0o700 });
      let env;
      if (agy) {
        stageAntigravityCredential(profile, params.credential);
        this.activeAntigravityProfiles.add(params.profileKey);
        env = profile.env;
      }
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
      let child;
      try { child = this.spawnProcess(executable, args, {
        cwd: params.cwd, ...(env ? { env } : {}), stdio: ['pipe', 'pipe', 'pipe'], shell: false, detached: process.platform !== 'win32',
      }); } catch (error) { if (!agy) throw error; removeAntigravityCredential(profile); this.activeAntigravityProfiles.delete(params.profileKey); throw new AntigravityError('antigravity_cli_spawn_failed'); }
      entry = { child, identity: process.platform === 'linux' ? linuxProcess(child.pid)?.start : null, runtime, owner: owner.connectionId, profile, profileKey: params.profileKey, data: '', unread: 0, paused: false, done: false };
      if (recoverable) Object.assign(entry, { proof: `${owner.nativePairingId}.${randomUUID()}`,
        pairing: owner.nativePairingId, transport: owner.nativeTransport, gatewayId: owner.gatewayId, continuousReader: continuousReader === true, sequence: 1 });
      this.sessions.set(id, entry);
      if (entry.continuousReader) this.arm(id, entry, OPEN_READER_MS);
      const destroy = () => { if (this.sessions.get(id) === entry) this.destroy(id); };
      const stdoutDecoder = new StringDecoder('utf8');
      const append = data => {
        if (this.sessions.get(id) !== entry) return;
        const size = Buffer.byteLength(data);
        if (entry.unread + size > 8 * 1024 * 1024) return destroy();
        entry.data += data;
        entry.unread += size;
        // Leave headroom for an in-flight pipe chunk. Keep cancellation and
        // stderr independent from stdout, and bound a stalled reader's lease.
        if (!entry.paused && entry.unread >= 6 * 1024 * 1024 && child.stdout.pause) {
          entry.paused = true;
          child.stdout.pause();
          this.arm(id, entry);
        }
      };
      child.stdout.on('data', chunk => append(stdoutDecoder.write(chunk)));
      // Assemble complete lines before redacting so chunk-split keys cannot leak.
      // Drop oversized/structured tool lines rather than forwarding raw payloads.
      let diagnosticLine = '', droppingDiagnostic = false;
      const diagnosticDecoder = new StringDecoder('utf8');
      const sanitize = value => String(value || '').split(params.apiKey || '\0').join('[redacted]')
        .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '').replace(/[\x00-\x1f\x7f]/g, ' ').slice(0, 2000);
      const retainLine = () => {
        if (!droppingDiagnostic && !/[{}]|^\s*[\[]|tool[_ -]?(use|result|payload)|parameters\s*[:=]/i.test(diagnosticLine)) {
          const available = 8000 - (entry.pending?.stderr?.length || 0);
          if (available > 0) entry.stderr = ((entry.stderr || '') + sanitize(diagnosticLine) + '\n').slice(-available);
        }
        diagnosticLine = ''; droppingDiagnostic = false;
      };
      child.stderr.on('data', chunk => {
        // Antigravity diagnostics are intentionally not returned over RPC.
        if (agy) return;
        if (runtime !== 'gemini') return;
        for (const part of diagnosticDecoder.write(chunk).split(/(?<=\n)/)) {
          if (!droppingDiagnostic) diagnosticLine += part;
          if (diagnosticLine.length > 32768) { diagnosticLine = ''; droppingDiagnostic = true; }
          if (part.endsWith('\n')) retainLine();
        }
      });
      for (const stream of [child.stdin, child.stdout, child.stderr]) stream.on('error', () => {
        if (!entry.detached) destroy();
      });
      child.on('error', error => {
        if (runtime === 'gemini') entry.processError = sanitize(error?.message);
        else if (!entry.detached) destroy();
      });
      child.on('close', (code, signal) => {
        append(stdoutDecoder.end());
        if (runtime === 'gemini') { diagnosticLine += diagnosticDecoder.end(); retainLine(); }
        if (agy) { removeAntigravityCredential(profile); this.activeAntigravityProfiles.delete(entry.profileKey); }
        if (this.sessions.get(id) !== entry) return;
        entry.done = true; entry.exitCode = code; entry.signal = signal;
        this.arm(id, entry);
      });
      return { operationId: id, ...(entry.proof ? { readProtocol: 1, readProof: entry.proof } : {}),
        ...(entry.continuousReader ? { continuousReader: true } : {}) };
    }
    if (!entry) {
      if (action === 'close') return { operationId: id, closed: true };
      throw new Error('codex_session_missing');
    }
    if (action === 'write') {
      if (entry.done || typeof params.data !== 'string' || Buffer.byteLength(params.data) > 128 * 1024) throw new Error('codex_write_invalid');
      await new Promise((resolve, reject) => entry.child.stdin.write(params.data, error => {
        if (error) {
          if (!entry.detached && entry.runtime === 'antigravity' && this.sessions.get(id) === entry) this.destroy(id);
          reject(new Error('codex_write_failed'));
        } else {
          resolve();
        }
      }));
      return { operationId: id, written: true };
    }
    if (action === 'read') {
      if (entry.proof) {
        if (!Number.isSafeInteger(params.sequence) || params.sequence < 1 || ('ack' in params && params.ack !== true))
          throw new Error('codex_read_invalid');
        if (params.ack && params.sequence === entry.sequence - 1) return entry.lastAck;
        if (params.sequence !== entry.sequence) throw new Error('codex_read_sequence');
        if (params.ack) {
          if (!entry.pending) throw new Error('codex_read_missing');
          const { data, done } = entry.pending;
          entry.pending = null;
          const result = Object.freeze({ operationId: id, sequence: entry.sequence++, acknowledged: true, done });
          entry.lastAck = result;
          if (done) {
            this.sessions.delete(id);
            clearTimeout(entry.timer);
            this.rememberFinalAck(entry, result);
          }
          this.release(entry, data);
          if (entry.continuousReader && !done && !entry.timer) this.arm(id, entry, NEXT_READER_MS);
          return result;
        }
        if (entry.pending) return entry.pending;
        // Only a fresh page can replace a next-read deadline. Never move
        // an existing pressure, detach or exit deadline later.
        const fresh = entry.continuousReader && !entry.paused && !entry.detached && !entry.done;
        this.arm(id, entry, READ_LEASE_MS, fresh);
      }
      // Character bound is below frame byte bound even for four-byte UTF-8.
      let end = Math.min(entry.data.length, 32 * 1024);
      if (end < entry.data.length && /[\uD800-\uDBFF]/.test(entry.data[end - 1])) end--;
      const data = entry.data.slice(0, end); entry.data = entry.data.slice(data.length);
      const stderr = runtime === 'gemini' ? entry.stderr || '' : '';
      entry.stderr = '';
      const done = entry.done && !entry.data;
      const result = { operationId: id, data, done, ...(runtime === 'gemini' ? { stderr, ...(entry.processError ? { processError: entry.processError } : {}) } : {}), ...(done ? { exitCode: entry.exitCode, signal: entry.signal } : {}) };
      if (entry.proof) {
        if (entry.processError) entry.processError = null;
        entry.pending = Object.freeze({ ...result, sequence: entry.sequence });
        return entry.pending;
      }
      this.release(entry, data);
      if (done) { clearTimeout(entry.timer); this.sessions.delete(id); }
      return result;
    }
    if (action === 'close') {
      if (params.signal != null && !['SIGTERM', 'SIGKILL'].includes(params.signal)) throw new Error('codex_signal_invalid');
      if (entry.done) return { operationId: id, closed: !entry.proof };
      if (params.signal) {
        if (entry.profile) removeAntigravityCredential(entry.profile);
        terminateTree(entry, params.signal);
      } else entry.child.stdin.end();
      return { operationId: id, closed: entry.done && !entry.proof };
    }
    throw new Error('codex_method_invalid');
  }
  arm(id, entry, duration = READ_LEASE_MS, replace = false) {
    // Pressure, an unaccepted read, exit and detachment share the earliest lease.
    const expires = Date.now() + duration;
    if (!replace && entry.timer && entry.expires <= expires) return;
    clearTimeout(entry.timer);
    entry.expires = expires;
    entry.timer = setTimeout(() => { if (this.sessions.get(id) === entry) this.destroy(id); }, duration);
    entry.timer.unref?.();
  }
  release(entry, data) {
    entry.unread -= Buffer.byteLength(data);
    if (entry.done) return;
    if (entry.paused && entry.unread > 3 * 1024 * 1024) return;
    if (!entry.detached) {
      clearTimeout(entry.timer);
      entry.timer = entry.expires = null;
    }
    if (entry.paused) {
      entry.paused = false;
      entry.child.stdout.resume();
    }
  }
  disconnect(connectionId) {
    for (const [id, entry] of this.sessions) {
      if (entry.owner !== connectionId || entry.detached) continue;
      if (!entry.proof) { this.destroy(id); continue; }
      entry.detached = true;
      this.arm(id, entry);
      if (!entry.done) {
        if (entry.profile) removeAntigravityCredential(entry.profile);
        terminateTree(entry);
      }
    }
  }
  rememberFinalAck({ proof, pairing, gatewayId, transport, runtime, expires }, result) {
    // Never capture the entry, its child or any output in the receipt timer.
    if (this.finalAcks.size >= MAX_FINAL_ACKS) this.forget(this.finalAcks.keys().next().value);
    const timer = setTimeout(() => this.forget(proof), Math.max(0, expires - Date.now()));
    timer.unref?.();
    this.finalAcks.set(proof, { proof, pairing, gatewayId, transport, runtime, result, expires, timer });
  }
  forget(proof) {
    clearTimeout(this.finalAcks.get(proof)?.timer);
    this.finalAcks.delete(proof);
  }
  destroy(id) {
    const entry = this.sessions.get(id); if (!entry) return;
    this.sessions.delete(id); clearTimeout(entry.timer); entry.data = ''; entry.pending = null; entry.stderr = '';
    if (!entry.done && entry.profile) removeAntigravityCredential(entry.profile);
    if (!entry.done) {
      terminateTree(entry);
      if (entry.paused) entry.child.stdout.destroy?.();
    }
    entry.done = true;
  }
  closeAll() {
    for (const id of this.sessions.keys()) this.destroy(id);
    for (const proof of this.finalAcks.keys()) this.forget(proof);
  }
}
