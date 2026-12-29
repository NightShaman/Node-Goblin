import { observer } from './telemetry.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { SAFE_CONTROLLER_ERRORS, SAFE_CONTROLLER_REASONS, controllerError } from './controller-errors.mjs';
import { registerDesktopTool } from './desktop-tool.mjs';
import { boundedPending } from '../gateway/lib/pairing.mjs';
import { normalizePrivateTelemetryConfiguration } from '../gateway/lib/telemetry-configuration.mjs';
import { createHash } from 'node:crypto';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { controllerIdentity } from '../gateway/index.mjs';
import { GatewayControllerListener, canonicalize, canonicalProcessRequest, requestDigestFromParams, normalizeTraceContext } from '../gateway/index.mjs';
import { createOperationArchive } from './operation-archive.mjs';

const SETTINGS_NAME = 'targets';
const CONTROLLER_SETTINGS_NAME = 'controller';
const CONTROLLER_GATEWAYS_NAME = 'controllerGateways';
const PENDING_PAIRINGS_NAME = 'pendingNodeGoblinPairings';
const TLS_METADATA_NAME = 'controllerTlsMetadata';
const TARGET_ID = /^[a-z0-9][a-z0-9._-]*$/i;
const OPERATION_ID = /^[a-z0-9][a-z0-9._:-]{0,255}$/i;
function cleanTraceContext(value) {
  try { return normalizeTraceContext(value); } catch { throw problem('trace_context_invalid'); }
}

function problem(message, statusCode = 400) {
  const error = new Error(message);
  error.statusCode = statusCode;
  return error;
}

function cleanId(value) {
  const id = String(value ?? '').trim();
  if (!TARGET_ID.test(id) || id === 'local') throw problem('target_id_invalid');
  return id;
}

function cleanProcessRequest(value = {}) {
  const command = value.command;
  const executable = value.executable;
  const args = value.args;
  if (command != null && (typeof command !== 'string' || !command.trim())) throw problem('command_invalid');
  if (executable != null && (typeof executable !== 'string' || !executable.trim())) throw problem('executable_invalid');
  if (args != null && (!Array.isArray(args) || args.some((argument) => typeof argument !== 'string'))) throw problem('args_invalid');
  if (command != null && executable != null) throw problem('command_and_executable_mutually_exclusive');
  if (command == null && executable == null) throw problem('command_or_executable_required');
  if (command != null && args?.length) throw problem('args_with_command_invalid');
  if (value.commandShell != null && (command == null || !['powershell', 'cmd'].includes(value.commandShell))) throw problem('command_shell_invalid');
  return command != null ? { command: command.trim(), ...(value.commandShell != null ? { commandShell: value.commandShell } : {}) } : { executable: executable.trim(), args: args ? [...args] : [] };
}

function cleanName(value) {
  const name = String(value ?? '').trim();
  if (!name) throw problem('target_name_required');
  return name;
}

function cleanBaseUrl(value) {
  let url;
  try { url = new URL(String(value ?? '').trim()); } catch { throw problem('target_base_url_invalid'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw problem('target_base_url_invalid');
  url.pathname = url.pathname.replace(/\/+$/, '');
  return url.toString().replace(/\/$/, '');
}

function cleanTarget(value = {}) {
  return { id: cleanId(value.id), name: cleanName(value.name), baseUrl: cleanBaseUrl(value.baseUrl), enabled: value.enabled !== false };
}

async function storedTargets(settings) {
  const values = await settings.get(SETTINGS_NAME, []);
  if (!Array.isArray(values)) return [];
  return values.map((value) => { try { return cleanTarget(value); } catch { return null; } }).filter(Boolean);
}

function findTarget(targets, id) {
  const index = targets.findIndex((target) => target.id === id);
  if (index < 0) throw problem('api_target_not_found', 404);
  return index;
}

function cleanControllerConfig(value = {}) {
  const enabled = value.enabled === true;
  const host = String(value.host ?? '127.0.0.1').trim();
  const port = Number(value.port ?? 7443);
  if (!host || host.length > 255) throw problem('controller_host_invalid');
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw problem('controller_port_invalid');
  return { enabled, host, port };
}

async function storedControllerConfig(settings) {
  try { return cleanControllerConfig(await settings.get(CONTROLLER_SETTINGS_NAME, {})); }
  catch { return cleanControllerConfig(); }
}

function cleanGatewayIdentity(value = {}, gatewayId = value.gatewayId) {
  const id = cleanId(gatewayId);
  const controllerId = String(value.controllerId ?? 'controller').trim();
  if (!controllerId || controllerId.length > 255) throw problem('controller_id_invalid');
  return { gatewayId: id, controllerId };
}

async function configuredGatewayIdentities(settings, secrets) {
  const configured = await settings.get(CONTROLLER_GATEWAYS_NAME, []);
  if (!Array.isArray(configured)) return [];
  const interrupted = await settings.get('controllerTrustMutations', []);
  return (await Promise.all(configured.map(async (value) => {
    try {
      const identity = cleanGatewayIdentity(value);
      const hasSharedSecret = Boolean(await (secrets?.has?.(`controller.gateway.${identity.gatewayId}`) ?? secrets?.get?.(`controller.gateway.${identity.gatewayId}`)));
      const hasPublicKey = Boolean(value.publicKey || await (secrets?.has?.(`controller.gateway.publicKey.${identity.gatewayId}`) ?? secrets?.get?.(`controller.gateway.publicKey.${identity.gatewayId}`)));
      const revoked = value?.status === 'revoked' || value?.revoked === true;
      const method = hasPublicKey ? 'ed25519' : (hasSharedSecret ? 'hmac' : (value?.method || null));
      const approved = !revoked && !interrupted.includes(identity.gatewayId) && (hasSharedSecret || hasPublicKey || value?.status === 'approved' || value?.approved === true);
      return { ...identity, status: revoked ? 'revoked' : (approved ? 'approved' : 'untrusted'), approved, revoked, trusted: approved, method };
    } catch { return null; }
  }))).filter(Boolean);
}

async function pendingPairings(settings) { return boundedPending(await settings.get(PENDING_PAIRINGS_NAME, [])); }

async function controllerTlsMetadata(settings) {
  const value = await settings?.get?.(TLS_METADATA_NAME, null);
  return value && typeof value === 'object' ? value : null;
}

// TLS private material is written only to a mode-0700 temporary directory, read
// into encrypted mod secrets, then removed. Neither the key nor certificate is
// an openssl command argument or emitted to logs.
function generateControllerTls(host) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'burrow-controller-tls-'));
  const keyFile = path.join(directory, 'key.pem');
  const certFile = path.join(directory, 'cert.pem');
  const san = /^\d{1,3}(?:\.\d{1,3}){3}$/.test(host) || host.includes(':') ? `IP:${host}` : `DNS:${host}`;
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:3072', '-nodes', '-sha256', '-days', '3650', '-subj', '/CN=Burrow Node Goblin Controller', '-addext', `subjectAltName=${san}`, '-keyout', keyFile, '-out', certFile], { stdio: 'pipe' });
    const key = fs.readFileSync(keyFile, 'utf8');
    const cert = fs.readFileSync(certFile, 'utf8');
    if (!key.includes('PRIVATE KEY') || !cert.includes('CERTIFICATE')) throw new Error('generated_tls_invalid');
    const createdAt = new Date().toISOString();
    return { key, cert, metadata: { source: 'generated', algorithm: 'rsa-3072', host, subjectAltName: san, createdAt, expiresAt: new Date(Date.now() + 3650 * 24 * 60 * 60 * 1000).toISOString(), rotateAfter: new Date(Date.now() + 9 * 365 * 24 * 60 * 60 * 1000).toISOString(), fingerprintSha256: crypto.createHash('sha256').update(new crypto.X509Certificate(cert).raw).digest('hex') } };
  } finally { fs.rmSync(directory, { recursive: true, force: true }); }
}

async function gatewayRecords(settings, secrets) {
  const configured = await settings.get(CONTROLLER_GATEWAYS_NAME, []);
  if (!Array.isArray(configured)) return [];
  const interrupted = await settings.get('controllerTrustMutations', []);
  return (await Promise.all(configured.map(async (value) => {
    if (interrupted.includes(value?.gatewayId)) return null;
    const gatewayId = String(value?.gatewayId ?? '').trim();
    const controllerId = String(value?.controllerId ?? 'controller').trim();
    if (!TARGET_ID.test(gatewayId) || !controllerId) return null;
    const secret = await secrets?.get?.(`controller.gateway.${gatewayId}`);
    const publicKey = await secrets?.get?.(`controller.gateway.publicKey.${gatewayId}`) || value.publicKey;
    return secret ? { gatewayId, controllerId, secret, publicKey, outputEpoch: value.outputEpoch, channelBinding: value.channelBinding === true } : (publicKey ? { gatewayId, controllerId, secret: '', publicKey, outputEpoch: value.outputEpoch, channelBinding: value.channelBinding === true } : null);
  }))).filter(Boolean);
}

// Apply controller-only credentials without sending them to another host.
// Mask bytes rather than expanding a replacement after page offsets are set.
export function maskOutputPage(page, secretValues) {
  const { before, after, text, operationId, stream, status, reason, stopReason,
    stdoutBytes, stderrBytes, offsetBytes, nextOffsetBytes, expiresAt, unknownTail } = page;
  if (status === 'expired' || status === 'unavailable') return { operationId, status, reason: redact(reason, secretValues) };
  const left = Buffer.from(before, 'base64'), right = Buffer.from(after, 'base64');
  const body = Buffer.from(text), size = stream === 'stdout' ? stdoutBytes : stderrBytes;
  if (left.length !== Math.min(offsetBytes, 16384) || right.length !== Math.min(size - offsetBytes - body.length, 16384)) {
    throw new Error('output_unavailable');
  }
  const window = Buffer.concat([left, body, right]);
  for (const secret of secretValues) {
    if (!secret) continue;
    // For credentials longer than the overlap, mask all constituent
    // segments independently. Never split a scalar between segments.
    for (let start = 0; start < secret.length;) {
      let end = secret.length - start > 5460 ? start + 4096 : secret.length;
      if (end < secret.length && /[\uD800-\uDBFF]/.test(secret[end - 1])) end--;
      const needle = Buffer.from(secret.slice(start, end));
      for (let i = window.indexOf(needle); i !== -1; i = window.indexOf(needle, i + 1)) {
        const lo = Math.max(0, i - left.length), hi = Math.min(body.length, i + needle.length - left.length);
        if (lo < hi) body.fill(42, lo, hi);
      }
      start = end;
    }
  }
  return { operationId, stream, status, reason: redact(reason, secretValues), stopReason: redact(stopReason, secretValues),
    stdoutBytes, stderrBytes, offsetBytes, nextOffsetBytes, expiresAt, unknownTail, text: body.toString() };
}

function redact(value, secretValues) {
  if (typeof value === 'string') return secretValues.reduce((result, secret) => secret ? result.split(secret).join('[redacted]') : result, value);
  if (Array.isArray(value)) return value.map((entry) => redact(entry, secretValues));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, redact(entry, secretValues)]));
  return value;
}

// Gateways may inadvertently echo their private request, including inside
// outcomes. Strip the reserved transport field without changing other content.
function safeTelemetryDispatch(value, code) {
  let result;
  try { result = JSON.parse(JSON.stringify(value)); } catch { throw Object.assign(new Error(code), { code }); }
  const pending = [result];
  while (pending.length) {
    const current = pending.pop();
    if (current && typeof current === 'object') {
      for (const key of Object.keys(current)) {
        if (key === 'telemetryConfiguration') { delete current[key]; continue; }
        pending.push(current[key]);
      }
    }
  }
  return result;
}

// Keep documented operational categories while discarding arbitrary exception text.
const SAFE_GATEWAY_DISPATCH_ERRORS = new Set([
  ...SAFE_CONTROLLER_ERRORS,
  'gateway_not_connected', 'gateway_not_ready', 'gateway_disconnected', 'gateway_dispatch_failed',
  'operation_id_conflict', 'operation_in_progress', 'outcome_unknown', 'operation_acceptance_not_persisted', 'protected_redelivery_forbidden', 'protected_delivery_binding_invalid',
]);
function safeTelemetryDispatchError(error) {
  const candidate = error?.code || error?.message;
  const code = SAFE_GATEWAY_DISPATCH_ERRORS.has(candidate) ? candidate : 'gateway_dispatch_failed';
  const safe = controllerError(code, SAFE_CONTROLLER_ERRORS.has(code) ? error?.reason : undefined);
  if (error?.operationState === 'terminal' || error?.operationState === 'not-started') safe.operationState = error.operationState;
  return safe;
}

function serviceError(error) {
  const safe = safeTelemetryDispatchError(error);
  const code = safe.code;
  const statusCode = SAFE_CONTROLLER_ERRORS.has(code) || code === 'gateway_not_connected' || code === 'gateway_not_ready' || code === 'gateway_disconnected' ? 503 : 400;
  return Object.assign(problem(code, statusCode), { code, ...(safe.reason ? { reason: safe.reason } : {}) });
}

function dispatchError(envelope, dispatch, operationId, legacy = false) {
  const detail = envelope?.error || {};
  const code = SAFE_GATEWAY_DISPATCH_ERRORS.has(detail.code) ? detail.code : 'gateway_dispatch_failed';
  // A peer can echo private request data in any property. Only the known code
  // crosses this error boundary; do not attach the peer response to the Error.
  // Only legacy controllers classify correlated remote errors by acceptance alone.
  if (legacy && operationId && detail.operationId === operationId && dispatch?.accepted?.operationId === operationId
      && !['operation_in_progress', 'operation_id_conflict', 'outcome_unknown'].includes(code)) {
    return Object.assign(new Error(code), { code, operationState: 'terminal' });
  }
  const notStarted = !dispatch?.accepted && detail.operationId === operationId && code === 'operation_acceptance_not_persisted';
  return Object.assign(new Error(code), { code, ...(notStarted ? { operationState: 'not-started' } : {}) });
}

const ORIGINAL_FIELDS = ['modId', 'controllerInstanceId', 'requestId', 'operationId', 'targetId', 'kind', 'tool'];
const IPC_ID = /^[a-f0-9-]{36}$/;
function originalMatches(original, expected) {
  return ORIGINAL_FIELDS.every(key => typeof original?.[key] === 'string' && original[key] && original[key] === expected?.[key])
    && IPC_ID.test(original.controllerInstanceId) && IPC_ID.test(original.requestId);
}

const OPERATIONS_NAME = 'controllerOperations';

function requestDigest(value) {
  return createHash('sha256').update(canonicalize(value)).digest('hex');
}

/** Durable controller-owned correlation. The gateway journal remains authoritative for execution replay. */
export function createOperationCorrelationStore(settings, { terminalLimit = 256, telemetry } = {}) {
  const observe = observer(telemetry);
  if (!Number.isInteger(terminalLimit) || terminalLimit < 1) throw new Error('invalid_terminal_limit');
  // Serialize read-modify-write transactions so concurrent operations cannot
  // overwrite one another through the asynchronous host RPC boundary.
  let queue = Promise.resolve();
  const read = async () => {
    const value = await observe('resolve', async () => settings?.get?.(OPERATIONS_NAME, []));
    return Array.isArray(value) ? value : [];
  };
  const transact = (operation) => {
    const pending = queue.then(operation, operation);
    queue = pending.then(() => undefined, () => undefined);
    return pending;
  };
  const writeRecord = async (records, record) => {
    const index = records.findIndex((entry) => entry.operationId === record.operationId);
    if (index >= 0) records.splice(index, 1);
    records.push(record);
    // Only completed correlation is evictable; unresolved work has no expiry.
    const terminal = records.filter((entry) => entry.state === 'terminal')
      .reverse().sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
    const retained = new Set(terminal.slice(0, terminalLimit));
    records = records.filter((entry) => entry.state !== 'terminal' || retained.has(entry));
    await observe('persist', async () => settings?.set?.(OPERATIONS_NAME, records));
    return record;
  };
  return Object.freeze({
    begin(request, kind, payload, originalIdentity) {
      return transact(async () => {
        const semanticPayload = payload && typeof payload === 'object' && !Array.isArray(payload)
          ? canonicalProcessRequest(payload, kind === 'filesystem' ? 'filesystem.execute' : 'process.exec').params : payload;
        const digest = requestDigest(semanticPayload);
        const records = await read();
        const existing = records.find((entry) => entry.operationId === request.operationId);
        if (existing && (existing.requestDigest !== digest || existing.targetId !== request.targetId || existing.kind !== kind)) {
          throw Object.assign(new Error('operation_correlation_conflict'), { code: 'operation_correlation_conflict' });
        }
        const tool = kind === 'process' ? 'shell_exec' : payload?.tool;
        // Local correlation predates method-bound gateway digests. Preserve its
        // conflict semantics, but only use the wire digest for receipt lookup.
        const correlation = originalMatches(originalIdentity, { ...originalIdentity, operationId: request.operationId, targetId: request.targetId, kind, tool })
          ? { gatewayDigest: requestDigestFromParams(payload, kind === 'filesystem' ? 'filesystem.execute' : 'process.exec'),
              originalIdentity: Object.fromEntries(ORIGINAL_FIELDS.map(key => [key, originalIdentity[key]])) } : {};
        // A second admission permanently revokes the first attempt's right
        // to roll back. No pre-existing dispatch is proof of non-execution.
        if (existing) {
          if (!existing.reservation) return existing;
          const shared = { ...existing };
          delete shared.reservation;
          return writeRecord(records, shared);
        }
        return writeRecord(records, { ...correlation,
          ...(kind === 'process' && payload?.outputScope ? { outputBinding: requestDigest(payload.outputScope) } : {}),
          reservation: crypto.randomUUID(), operationId: request.operationId, parentRunId: request.parentRunId, toolCallId: request.toolCallId,
          targetId: request.targetId, kind, requestDigest: digest, state: 'dispatching', terminalReference: null, updatedAt: new Date().toISOString() });
      });
    },
    releaseUnsent(ticket) {
      return transact(async () => {
        if (!ticket?.reservation) return false;
        const records = await read();
        const index = records.findIndex(row => row.operationId === ticket.operationId &&
          row.state === 'dispatching' && row.reservation === ticket.reservation);
        if (index < 0) return false;
        records.splice(index, 1);
        await observe('persist', async () => settings.set(OPERATIONS_NAME, records));
        return true;
      });
    },
    terminal(operationId, dispatch) {
      return transact(async () => {
        const records = await read();
        const existing = records.find((entry) => entry.operationId === operationId);
        if (!existing) throw Object.assign(new Error('operation_correlation_missing'), { code: 'operation_correlation_missing' });
        const result = dispatch?.response?.result || {};
        const completed = { ...existing };
        delete completed.reservation;
        return writeRecord(records, { ...completed, state: 'terminal', terminalReference: {
          operationId: result.operationId || operationId, replay: result.replay === true,
          outcomeDigest: requestDigest(result.outcome ?? null),
        }, updatedAt: new Date().toISOString() });
      });
    },
    get(operationId) { return queue.then(read).then((records) => records.find((entry) => entry.operationId === operationId) || null); },
  });
}

function terminalEvidence(dispatch) {
  const terminal = dispatch?.events?.findLast?.((event) => event?.type === 'process.terminal');
  return terminal?.evidence ?? dispatch?.response?.result?.outcome ?? null;
}

/** Map authenticated gateway evidence to the result shape consumed by shell_exec callers. */
export function shellExecResult(request, dispatch) {
  const response = dispatch?.response;
  if (!response?.ok) throw dispatchError(response, dispatch, request.operationId);
  const evidence = terminalEvidence(dispatch);
  if (!evidence || evidence.type !== 'process.result') throw Object.assign(new Error('gateway_terminal_evidence_missing'), { code: 'gateway_terminal_evidence_missing' });
  const operationId = request.operationId;
  const correlatedIds = [dispatch?.accepted?.operationId, response?.result?.operationId,
    ...(dispatch?.events || []).filter((event) => event?.type === 'process.terminal').map((event) => event.operationId),
  ].filter((value) => value != null);
  if (correlatedIds.some((value) => value !== operationId)) throw Object.assign(new Error('gateway_operation_id_mismatch'), { code: 'gateway_operation_id_mismatch' });
  const stdout = String(evidence.stdout ?? '');
  const stderr = String(evidence.stderr ?? '');
  const cancelled = evidence.cancelled === true;
  const timedOut = evidence.timedOut === true;
  return {
    tool: 'shell_exec',
    ok: evidence.exitCode === 0 && !cancelled && !timedOut,
    command: request.process.command || [request.process.executable, ...(request.process.args || [])].filter(Boolean).join(' '),
    reason: null,
    cwd: evidence.cwd ?? request.process.cwd ?? null,
    exitCode: evidence.exitCode ?? null,
    signal: evidence.signal ?? null,
    timedOut,
    cancelled,
    killed: evidence.killed === true || evidence.signal != null,
    durationMs: evidence.durationMs ?? null,
    stdout,
    stderr,
    ...(evidence.outputReceipt ? { outputReceipt: evidence.outputReceipt } : {}),
    stdoutTruncated: evidence.truncated === true,
    stderrTruncated: evidence.truncated === true,
    stdoutOriginalChars: stdout.length,
    stderrOriginalChars: stderr.length,
    error: null,
    artifacts: null,
    operationId,
    targetId: request.targetId,
  };
}

/** Adapt the backend's correlated remote request to the existing gateway controller service. */
export function createProcessController(service, { logger = console, operationStore = null, telemetry } = {}) {
  const observe = observer(telemetry);
  if (!service || typeof service.dispatchProcessExec !== 'function' || typeof service.dispatchCancel !== 'function') throw new Error('controller_service_invalid');
  async function admissionError(error, ticket, dispatched, terminal) {
    if (terminal) error.operationState = 'terminal';
    else if (!dispatched || error.operationState === 'not-started') {
      if (ticket === undefined || !operationStore?.releaseUnsent) error.operationState = 'not-started';
      else if (ticket && await operationStore.releaseUnsent(ticket).catch(() => false)) error.operationState = 'not-started';
      else delete error.operationState;
    }
    return error;
  }
  const operationLifecycle = typeof service.recoverOperation === 'function';
  function reconcile(targetId, method, params, project, onReconciled) {
    if (!operationLifecycle || typeof onReconciled !== 'function') return;
    // Keep only the canonical request inputs (never protected delivery values).
    // These probes cannot dispatch work, even if the worker has lost its journal.
    void (async () => {
      while (!service.recoveryClosed?.()) {
        await delay(1_000, undefined, { ref: false });
        if (service.recoveryClosed?.()) return;
        let result;
        try {
          const dispatch = safeTelemetryDispatch(await observe('recover', async () => service.recoverOperation(targetId, method, params)), 'gateway_terminal_evidence_missing');
          const receipt = dispatch?.response?.result;
          if (dispatch?.response?.ok !== true || receipt?.operationId !== params.operationId || receipt?.replay !== true) continue;
          result = project(dispatch);
          await operationStore?.terminal(params.operationId, dispatch);
        } catch { continue; }
        onReconciled(result);
        return;
      }
    })().catch(() => {});
  }
  return Object.freeze({
    operationLifecycle,
    ...(typeof service.lookupOperationReceipt === 'function' && typeof operationStore?.get === 'function' ? {
      async lookupRestoredOperation(original) {
        if (typeof original?.operationId !== 'string' || !OPERATION_ID.test(original.operationId)) return null;
        const record = await operationStore.get(original.operationId);
        if (!originalMatches(original, record?.originalIdentity) || record.operationId !== original.operationId
          || record.targetId !== original.targetId || record.kind !== original.kind
          || !['dispatching', 'terminal'].includes(record.state)
          || typeof record.gatewayDigest !== 'string' || !/^[a-f0-9]{64}$/.test(record.gatewayDigest)) return null;
        const dispatch = await observe('recover', async () => service.lookupOperationReceipt(record.targetId, record.operationId, record.gatewayDigest));
        const receipt = dispatch?.response?.result;
        if (dispatch?.response?.ok !== true || receipt?.operationId !== original.operationId || receipt.replay !== true) return null;
        const outcome = receipt.outcome;
        if (original.kind === 'process' ? original.tool !== 'shell_exec' || outcome?.type !== 'process.result'
          || !(Number.isInteger(outcome.exitCode) || outcome.exitCode === null)
          : original.kind !== 'filesystem' || outcome?.tool !== original.tool || typeof outcome.ok !== 'boolean') return null;
        return { ...record.originalIdentity, state: 'terminal' };
      },
    } : {}),
    describeHost: targetId => service.describeHost?.(targetId) ?? null,
    async listHosts() {
      if (typeof service.listHosts !== 'function') throw problem('remote_host_listing_unsupported');
      return service.listHosts();
    },
    async codexRpc({ targetId, method, params, readProtocol, continuousReader }) {
      let dispatch;
      try { dispatch = await observe('dispatch', async () => service.dispatchCodex(targetId, method, params, readProtocol, continuousReader)); }
      catch (error) {
        if (method.endsWith('.read') && params?.readProof
          && ['gateway_not_connected', 'gateway_disconnected', 'gateway_not_ready', 'outcome_unknown'].includes(error?.code))
          throw Object.assign(new Error('native_read_interrupted'), { code: 'native_read_interrupted' });
        throw error;
      }
      if (!dispatch?.response?.ok) throw new Error('codex_transport_failed');
      return dispatch.response.result;
    },
    async readProcessOutput(request) {
      // Do not even send a locator to another caller or replacement pairing.
      // The binding is persisted before dispatch, independent of terminal proof.
      const record = await operationStore?.get(request.operationId);
      const scope = service.processOutputScope?.(request.targetId, request.operationId, request.outputCaller);
      if (!scope || record?.kind !== 'process' || record.targetId !== request.targetId
        || record.outputBinding !== requestDigest(scope)) throw new Error('output_unavailable');
      return service.readProcessOutput(request);
    },
    async executeProcess(request = {}, { abortSignal = null, onReconciled = null, originalIdentity = null } = {}) {
      // Reject malformed protected delivery before opening a durable dispatch ticket.
      if (request.protectedValues && Object.entries(request.protectedValues).some(([key, value]) =>
        !/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || typeof value !== 'string' || !value)) {
        const error = controllerError('protected_delivery_binding_invalid');
        Object.defineProperty(error, 'operationState', { value: 'not-started' });
        throw error;
      }
      let dispatched = false, terminal = false, ticket, recover;
      try {
        const operationId = String(request.operationId ?? '').trim();
        const targetId = String(request.targetId ?? '').trim();
        const gatewayId = targetId;
        if (!OPERATION_ID.test(operationId)) throw new Error('operation_id_invalid');
        if (!targetId) throw new Error('target_id_required');
        let process;
        try { process = cleanProcessRequest(request.process); }
        catch (error) { throw new Error(error.message); }
        const telemetryConfiguration = normalizePrivateTelemetryConfiguration(request.telemetryConfiguration);
        const params = { operationId, ...process, ...(request.traceContext ? { traceContext: cleanTraceContext(request.traceContext) } : {}) };
        const outputScope = service.processOutputScope?.(targetId, operationId, request.outputCaller);
        if (outputScope) params.outputScope = outputScope;
        if (request.process.cwd) params.cwd = String(request.process.cwd);
        if (request.process.env) params.env = { ...request.process.env };
        if (request.process.timeoutMs != null) params.timeoutMs = Number(request.process.timeoutMs);
        const protectedValues = request.protectedValues && typeof request.protectedValues === 'object'
          ? { ...request.protectedValues } : null;
        const protectedBindingMetadata = Array.isArray(request.protectedBindingMetadata)
          ? request.protectedBindingMetadata.map((entry) => ({ ...entry })) : [];
        if (protectedBindingMetadata.length) params.protectedBindingMetadata = protectedBindingMetadata;
        let cancelPromise = null;
        const cancel = () => {
          if (!cancelPromise) cancelPromise = Promise.resolve(observe('dispatch', async () => service.dispatchCancel(gatewayId, operationId))).catch((error) => {
            logger.warn?.('Node Goblin cancellation dispatch failed: cancellation_dispatch_failed');
          });
        };
        abortSignal?.throwIfAborted();
        ticket = null; // An uncertain begin must not claim non-dispatch.
        ticket = await observe('admit', async () => operationStore?.begin({ operationId, targetId, parentRunId: request.parentRunId, toolCallId: request.toolCallId }, 'process', params, originalIdentity));
        abortSignal?.throwIfAborted();
        // Values exist only in this transient dispatch object. The listener binds
        // them to its authenticated connection and generated request id.
        const dispatchParams = { ...params, ...(protectedValues ? { protectedValues } : {}),
          ...(telemetryConfiguration ? { telemetryConfiguration } : {}) };
        const resultRequest = { operationId, targetId, process: { command: process.command, executable: process.executable, args: process.args, cwd: process.cwd } };
        const project = dispatch => {
          if (operationLifecycle && dispatch?.response?.ok === true) {
            if (dispatch.response.result?.operationId !== operationId) throw new Error('gateway_operation_id_mismatch');
            if (dispatch.response.result?.outcome?.type !== 'process.result') throw new Error('gateway_terminal_evidence_missing');
          }
          if (!operationLifecycle && !dispatch?.response?.ok) throw dispatchError(dispatch.response, dispatch, operationId, true);
          return shellExecResult(resultRequest, dispatch);
        };
        recover = () => reconcile(targetId, 'process.exec', params, project, onReconciled);
        let dispatchPromise;
        try { dispatched = true; dispatchPromise = observe('dispatch', async () => service.dispatchProcessExec(gatewayId, dispatchParams, request.outputCaller)); }
        catch (error) { throw safeTelemetryDispatchError(error); }
        if (abortSignal?.aborted) cancel();
        else abortSignal?.addEventListener('abort', cancel, { once: true });
        try {
          let rawDispatch;
          try { rawDispatch = await dispatchPromise; }
          catch (error) { throw safeTelemetryDispatchError(error); }
          const dispatch = safeTelemetryDispatch(rawDispatch, 'gateway_process_result_invalid');
          const result = project(dispatch);
          terminal = true;
          await operationStore?.terminal(operationId, dispatch);
          return result;
        } finally {
          abortSignal?.removeEventListener?.('abort', cancel);
        }
      } catch (error) {
        await admissionError(error, ticket, dispatched, terminal);
        if (dispatched && !terminal && operationLifecycle && error.operationState !== 'not-started') {
          recover?.();
          throw Object.assign(new Error('outcome_unknown'), { code: 'outcome_unknown', retryable: false });
        }
        throw error;
      }
    },
    async executeNativeFilesystem(request = {}, { abortSignal = null, onReconciled = null, originalIdentity = null } = {}) {
      let dispatched = false, terminal = false, ticket, recover;
      try {
        const operationId = String(request.operationId ?? '').trim();
        const targetId = String(request.targetId ?? '').trim();
        const gatewayId = targetId;
        if (!OPERATION_ID.test(operationId)) throw new Error('operation_id_invalid');
        if (!targetId) throw new Error('target_id_required');
        const telemetryConfiguration = normalizePrivateTelemetryConfiguration(request.telemetryConfiguration);
        const params = { operationId, parentRunId: request.parentRunId, toolCallId: request.toolCallId, tool: request.operation?.tool, arguments: { ...(request.operation?.arguments || {}) }, ...(request.traceContext ? { traceContext: cleanTraceContext(request.traceContext) } : {}) };
        let cancelPromise = null;
        const cancel = () => { if (!cancelPromise) cancelPromise = Promise.resolve(observe('dispatch', async () => service.dispatchCancel(gatewayId, operationId))).catch((error) => logger.warn?.('Node Goblin cancellation dispatch failed: cancellation_dispatch_failed')); };
        abortSignal?.throwIfAborted();
        ticket = null; // An uncertain begin must not claim non-dispatch.
        ticket = await observe('admit', async () => operationStore?.begin({ operationId, targetId, parentRunId: request.parentRunId, toolCallId: request.toolCallId }, 'filesystem', params, originalIdentity));
        abortSignal?.throwIfAborted();
        const project = dispatch => {
          if (!dispatch?.response?.ok) throw dispatchError(dispatch?.response, dispatch, operationId, !operationLifecycle);
          const receipt = dispatch.response.result;
          if (receipt?.operationId !== operationId || (dispatch.accepted && dispatch.accepted.operationId !== operationId)) throw new Error('gateway_operation_id_mismatch');
          const outcome = receipt.outcome;
          if (!outcome || typeof outcome !== 'object' || outcome.tool !== request.operation?.tool || typeof outcome.ok !== 'boolean') throw new Error('gateway_terminal_evidence_missing');
          return { ...outcome, operationId, targetId, parentRunId: request.parentRunId, toolCallId: request.toolCallId, execution: { kind: 'remote', targetId } };
        };
        recover = () => reconcile(targetId, 'filesystem.execute', params, project, onReconciled);
        let dispatchPromise;
        try { dispatched = true; dispatchPromise = observe('dispatch', async () => service.dispatchFilesystem(gatewayId, { ...params, ...(telemetryConfiguration ? { telemetryConfiguration } : {}) })); }
        catch (error) { throw safeTelemetryDispatchError(error); }
        if (abortSignal?.aborted) cancel(); else abortSignal?.addEventListener('abort', cancel, { once: true });
        try {
          let rawDispatch;
          try { rawDispatch = await dispatchPromise; }
          catch (error) { throw safeTelemetryDispatchError(error); }
          const dispatch = safeTelemetryDispatch(rawDispatch, 'gateway_filesystem_result_invalid');
          const result = project(dispatch);
          terminal = true;
          await operationStore?.terminal(operationId, dispatch);
          return result;
        } finally { abortSignal?.removeEventListener?.('abort', cancel); }
      } catch (error) {
        await admissionError(error, ticket, dispatched, terminal);
        if (dispatched && !terminal && operationLifecycle && error.operationState !== 'not-started') {
          recover?.();
          throw Object.assign(new Error('outcome_unknown'), { code: 'outcome_unknown', retryable: false });
        }
        throw error;
      }
    },
  });
}

/** Controller listener lifecycle kept separate from HTTP route registration for testability and future host cleanup support. */
export async function createControllerService({ settings, secrets, listenerFactory = (options) => new GatewayControllerListener(options), logger = console, startupTimeoutMs = 10_000 } = {}) {
  const config = await storedControllerConfig(settings);
  const records = await gatewayRecords(settings, secrets);
  let pairingIdentity; const savedPairingIdentity = await secrets?.get?.('controller.pairing.identity');
  try { pairingIdentity = savedPairingIdentity ? JSON.parse(savedPairingIdentity) : null; } catch {}
  if (!pairingIdentity?.publicKey || !pairingIdentity?.privateKey) { pairingIdentity = controllerIdentity(); await secrets?.set?.('controller.pairing.identity', JSON.stringify(pairingIdentity)); }
  const secretValues = new Set(records.map((record) => record.secret).filter(Boolean));
  // Normalize old/oversized durable collections before loading the listener.
  const oldPending = await settings.get(PENDING_PAIRINGS_NAME, []);
  const normalizedPending = boundedPending(oldPending);
  if (JSON.stringify(oldPending) !== JSON.stringify(normalizedPending)) {
    try { await settings.set(PENDING_PAIRINGS_NAME, normalizedPending); }
    catch { logger.error?.('Node Goblin pairing persistence failed: pairing_persistence_failed'); }
  }
  let key = await secrets?.get?.('controller.tls.key');
  let cert = await secrets?.get?.('controller.tls.cert');
  const ca = await secrets?.get?.('controller.tls.ca');
  let tlsMetadata = await controllerTlsMetadata(settings);
  let startError = null;
  if (config.enabled && (!key || !cert)) {
    try {
      const generated = generateControllerTls(config.host);
      key = generated.key; cert = generated.cert;
      await secrets?.set?.('controller.tls.key', key); await secrets?.set?.('controller.tls.cert', cert);
      await settings?.set?.(TLS_METADATA_NAME, generated.metadata); tlsMetadata = generated.metadata;
    } catch (error) {
      startError = 'controller_tls_generation_failed';
      logger.error?.('Node Goblin controller TLS generation failed: controller_tls_generation_failed');
    }
  }
  if (!tlsMetadata && key && cert) { tlsMetadata = { source: 'configured' }; await settings?.set?.(TLS_METADATA_NAME, tlsMetadata); }
  // Repair metadata from older PEM-text hashing; never infer a remote host pin.
  if (cert) {
    try {
      const fingerprintSha256 = crypto.createHash('sha256').update(new crypto.X509Certificate(cert).raw).digest('hex');
      if (tlsMetadata?.fingerprintSha256 !== fingerprintSha256) {
        tlsMetadata = { ...tlsMetadata, fingerprintSha256 };
        await settings.set(TLS_METADATA_NAME, tlsMetadata);
      }
    } catch { /* Invalid configured material is reported by TLS listener startup. */ }
  }
  const tlsConfigured = { key: Boolean(key), cert: Boolean(cert), ca: Boolean(ca) };
  let listener = null;
  let listening = false;
  let closed = false;
  let startReason;
  let settled = false;
  let timer;
  let closePromise;
  const unavailableHandlers = new Set();
  let resolveReady, rejectReady;
  const readiness = new Promise((resolve, reject) => { resolveReady = resolve; rejectReady = reject; });
  // Service creation remains inspectable without awaiting readiness.
  void readiness.catch(() => {});
  const settle = (error) => {
    if (settled) return;
    settled = true;
    clearTimeout(timer);
    if (error) rejectReady(error); else resolveReady();
  };
  const closeListener = () => {
    closed = true;
    listening = false;
    if (!closePromise) closePromise = Promise.resolve().then(() => listener?.close());
    return closePromise;
  };
  const fail = (code, error) => {
    if (closed) return;
    startError = code;
    startReason = SAFE_CONTROLLER_REASONS.has(error?.code) ? error.code : undefined;
    const safe = controllerError(code, startReason);
    logger.error?.(`Node Goblin controller listener failed: ${code}${startReason ? ` reason=${startReason}` : ''}`);
    // Readiness is a one-shot startup promise. Later health loss must also
    // withdraw the registered controller before Core can publish a dead candidate.
    const closing = closeListener();
    for (const handler of unavailableHandlers) { try { handler(safe); } catch {} }
    unavailableHandlers.clear();
    // Reject initial readiness only once cleanup has completed.
    void closing.catch(() => {}).then(() => settle(safe));
  };
  let telemetryConfiguration = { enabled: false, endpoint: '' };
  if (!config.enabled) settle();
  else if (startError) fail(startError);
  else if (!key || !cert) fail('controller_tls_credentials_missing');
  else {
    try {
      listener = listenerFactory({ gateways: records, pairings: await pendingPairings(settings), pairingIdentity, serverOptions: { key, cert, ...(ca ? { ca } : {}) } });
      listener.on?.('listening', () => {
        if (closed) { void Promise.resolve().then(() => listener.close()).catch(() => {}); return; }
        listening = true;
        settle();
      });
      listener.on?.('listenerError', (error) => fail('controller_listener_start_failed', error));
      listener.on?.('close', () => {
        listening = false;
        if (!closed) fail('controller_listener_closed');
      });
      timer = setTimeout(() => fail('controller_listener_start_timeout'), Math.max(1, Number(startupTimeoutMs) || 10_000));
      timer.unref?.();
      listener.listen(config.port, config.host);
    } catch (error) { fail('controller_listener_start_failed', error); }
  }
  const state = () => ({ enabled: config.enabled, host: config.host, port: config.port, running: listening, tls: { configured: tlsConfigured.key && tlsConfigured.cert, ready: listening && tlsConfigured.key && tlsConfigured.cert, keyConfigured: tlsConfigured.key, certConfigured: tlsConfigured.cert, caConfigured: tlsConfigured.ca, ...(tlsMetadata ? { source: tlsMetadata.source || 'configured', createdAt: tlsMetadata.createdAt || null, expiresAt: tlsMetadata.expiresAt || null, rotateAfter: tlsMetadata.rotateAfter || null, host: tlsMetadata.host || null } : {}) }, ...(startError ? { error: startError, ...(startReason ? { reason: startReason } : {}) } : {}) });
  // One owner for every trust read/modify/write, including pending event writes.
  // A durable intent blocks interrupted identities on restart until an explicit
  // new mutation succeeds. Never recover uncertain trust by admitting it.
  let trustQueue = Promise.resolve();
  // A row key selects a snapshot, never grants authority. Rotate on trust
  // writes (including same-ID HMAC replacement) and controller restart.
  const instance = crypto.randomUUID();
  const revisions = new Map();
  const rowKey = (kind, row) => createHash('sha256').update(JSON.stringify([
    instance, kind, kind === 'trusted' ? revisions.get(row.gatewayId) : null, row.gatewayId, row.controllerId,
    row.method, row.status, row.nonce, row.generation, row.publicKey, row.pairingCode,
  ])).digest('hex');
  const pendingRows = () => listener?.listPending?.() ?? pendingPairings(settings);
  const settingsRows = async kind => {
    const rows = kind === 'pending' ? await pendingRows() : await configuredGatewayIdentities(settings, secrets);
    return rows.map(row => ({ ...row, actionKey: rowKey(kind, row) }));
  };
  const stale = () => problem('gateway_action_stale', 409);
  const checkRow = async (kind, id, key) => {
    const rows = await settingsRows(kind);
    const matches = rows.filter(row => row.gatewayId === id || row.actionKey === key);
    if (matches.length !== 1 || matches[0].gatewayId !== id || matches[0].actionKey !== key) throw stale();
  };
  const generations = new Map();
  const generation = (id) => generations.get(id) || 0;
  const invalidate = (id) => generations.set(id, generation(id) + 1);
  const transact = (operation) => {
    const result = trustQueue.then(operation);
    trustQueue = result.catch(() => {});
    return result;
  };
  const intent = async (id, active) => {
    revisions.set(id, crypto.randomUUID());
    const ids = new Set(await settings.get('controllerTrustMutations', []));
    if (active) ids.add(id); else ids.delete(id);
    await settings.set('controllerTrustMutations', [...ids]);
  };

  if (listener?.on) listener.on('gatewayAuthenticated', ({ gatewayId, connection }) => {
    if (!connection || connection.state !== 'ready') return;
    void listener.dispatchTelemetryConfiguration(gatewayId, telemetryConfiguration)
      .catch((error) => {
        const reason = error?.code === 'gateway_configuration_timeout' ? 'gateway_configuration_timeout'
          : error?.code === 'gateway_disconnected' ? 'gateway_disconnected'
          : ['telemetry_configuration_invalid', 'telemetry_endpoint_invalid', 'telemetry_headers_invalid'].includes(error?.code)
            ? error.code : 'gateway_configuration_failed';
        logger.warn?.(`Node Goblin telemetry configuration failed: gateway=${JSON.stringify(gatewayId)} reason=${reason}`);
      });
  });
  if (listener?.on) listener.on('gatewayPairingPending', (pairing) => {
    const token = generation(pairing.gatewayId);
    void transact(async () => {
      if (generation(pairing.gatewayId) !== token) return;
      const values = await pendingPairings(settings);
      const index = values.findIndex((entry) => entry.gatewayId === pairing.gatewayId);
      if (index < 0) values.push(pairing); else values[index] = pairing;
      await settings.set(PENDING_PAIRINGS_NAME, boundedPending(values));
    }).catch(() => logger.error?.('Node Goblin pairing persistence failed: pairing_persistence_failed'));
  });
  return Object.freeze({
    state,
    onUnavailable(handler) {
      if (typeof handler !== 'function') throw new Error('controller_health_handler_invalid');
      if (closed) handler(controllerError(startError || 'controller_listener_closed', startReason));
      else unavailableHandlers.add(handler);
      return () => unavailableHandlers.delete(handler);
    },
    ready: async () => {
      if (!settled) timer?.ref?.();
      await readiness;
      if (closed) {
        await closePromise?.catch(() => {});
        throw controllerError(startError || 'controller_listener_closed', startReason);
      }
    },
    listPendingPairings: pendingRows,
    settingsRows: kind => kind === 'pending' ? settingsRows(kind) : transact(() => settingsRows(kind)),
    approvePairing(gatewayId, key) {
      const token = generation(gatewayId);
      return transact(async () => {
        if (generation(gatewayId) !== token) throw Object.assign(new Error('pairing_commit_failed'), { code: 'pairing_commit_failed' });
        if (key !== undefined) await checkRow('pending', gatewayId, key);
        const pairing = listener?.preparePendingApproval?.(gatewayId);
        if (key !== undefined && (!pairing || rowKey('pending', pairing) !== key)) throw stale();
        if (!pairing) throw Object.assign(new Error('pairing_not_found'), { code: 'pairing_not_found' });
        const publicKeyName = `controller.gateway.publicKey.${gatewayId}`;
        const previousGateways = await settings.get(CONTROLLER_GATEWAYS_NAME, []);
        const previousPairings = await settings.get(PENDING_PAIRINGS_NAME, []);
        const previousPublicKey = await secrets?.get?.(publicKeyName);
        const gateways = Array.isArray(previousGateways) ? previousGateways.map((entry) => ({ ...entry })) : [];
        const index = gateways.findIndex((entry) => entry?.gatewayId === gatewayId);
        const trusted = { gatewayId, controllerId: pairing.controllerId, channelBinding: true, outputEpoch: crypto.randomUUID() };
        if (index < 0) gateways.push(trusted); else gateways[index] = trusted;
        await intent(gatewayId, true);
        try {
          await secrets?.set?.(publicKeyName, pairing.publicKey);
          await settings.set(CONTROLLER_GATEWAYS_NAME, gateways);
          const pairings = Array.isArray(previousPairings) ? previousPairings.filter((entry) => entry?.gatewayId !== gatewayId) : [];
          await settings.set(PENDING_PAIRINGS_NAME, pairings);
          const current = listener?.preparePendingApproval?.(gatewayId);
          if (generation(gatewayId) !== token || !current || current.nonce !== pairing.nonce || current.generation !== pairing.generation) throw new Error('pairing_commit_failed');
          await intent(gatewayId, false);
          if (generation(gatewayId) !== token || !listener?.commitPendingApproval?.(gatewayId, { ...pairing, outputEpoch: trusted.outputEpoch })) throw new Error('pairing_commit_failed');
        } catch {
          try { await intent(gatewayId, true); } catch {}
          // Restore only this serialized transaction's snapshot on failure.
          // Failed rollback remains blocked by the durable intent on restart.
          try {
            if (previousPublicKey == null) await secrets?.clear?.(publicKeyName);
            else await secrets?.set?.(publicKeyName, previousPublicKey);
            await settings.set(CONTROLLER_GATEWAYS_NAME, previousGateways);
            await settings.set(PENDING_PAIRINGS_NAME, previousPairings);
          } catch {}
          listener?.revokeGateway?.(gatewayId);
          throw Object.assign(new Error('pairing_persistence_failed'), { code: 'pairing_persistence_failed' });
        }
        return { gatewayId: pairing.gatewayId, controllerId: pairing.controllerId, pairingCode: pairing.pairingCode, status: 'approved', trusted: true };
      });
    },
    rejectPairing(gatewayId, key) {
      const requested = listener?.pending?.get(gatewayId) || listener?.preparePendingApproval?.(gatewayId);
      if (key !== undefined && requested && rowKey('pending', requested) !== key) throw stale();
      // A matching live rejection must still interrupt an approval in flight.
      if (key === undefined || requested) invalidate(gatewayId);
      return transact(async () => {
        if (key !== undefined) {
          await checkRow('pending', gatewayId, key);
          if (!requested) invalidate(gatewayId);
        }
        const pairing = requested || (await pendingPairings(settings)).find((entry) => entry.gatewayId === gatewayId);
        if (!pairing) throw Object.assign(new Error('pairing_not_found'), { code: 'pairing_not_found' });
        const remaining = (await pendingPairings(settings)).filter(entry => entry.gatewayId !== gatewayId);
        const checkLive = () => {
          if (key === undefined || !listener?.pending) return;
          const current = listener.pending.get(gatewayId);
          if (!current || rowKey('pending', current) !== key) throw stale();
        };
        checkLive();
        await settings.set(PENDING_PAIRINGS_NAME, remaining);
        checkLive();
        return listener?.rejectPending?.(gatewayId) || { ...pairing, status: 'rejected' };
      });
    },
    setGatewayTrust(identity, secret, key) {
      if (key === undefined) invalidate(identity.gatewayId);
      return transact(async () => {
        if (key !== undefined) {
          await checkRow('trusted', identity.gatewayId, key);
          invalidate(identity.gatewayId);
        }
        const id = identity.gatewayId;
        await intent(id, true);
        listener?.revokeGateway?.(id);
        const gateways = await settings.get(CONTROLLER_GATEWAYS_NAME, []);
        const remaining = gateways.filter((entry) => entry.gatewayId !== id);
        remaining.push({ ...identity, outputEpoch: crypto.randomUUID() });
        secretValues.add(secret);
        await secrets.set(`controller.gateway.${id}`, secret);
        await settings.set(CONTROLLER_GATEWAYS_NAME, remaining);
        await intent(id, false);
      });
    },
    describeHost: (gatewayId) => listener?.describeHost?.(gatewayId) ?? null,
    async listHosts() {
      // Discover from the same current trust authority used by Settings. A
      // disconnected approved host remains selectable as unavailable; revoked,
      // untrusted and interrupted approvals must not be advertised as targets.
      return (await configuredGatewayIdentities(settings, secrets))
        .filter(identity => identity.approved)
        .map(({ gatewayId }) => ({ id: gatewayId, name: gatewayId }))
        .sort((a, b) => a.id.localeCompare(b.id));
    },
    listLiveGateways: () => listener ? listener.listLiveGateways() : [],
    listGateways: () => listener
      ? (listener.listGateways?.() ?? listener.listLiveGateways())
      : records.map(({ gatewayId }) => ({ gatewayId, status: 'disconnected', connected: false, connectedAt: null, lastSeenAt: null, activeOperations: [], name: null, version: null, protocolVersion: null })),
    listOperationActivity: (options) => listener?.listOperationActivity?.(options) ?? [],
    snapshotOperationActivity: () => listener?.snapshotOperationActivity?.() ?? { available: false, maxEntries: null, operations: [] },
    async dispatchCodex(gatewayId, method, params, readProtocol, continuousReader) {
      if (!listening) throw Object.assign(controllerError(startError || 'controller_not_running', startReason), { operationState: 'not-started' });
      return listener.dispatchCodex(gatewayId, method, params, readProtocol, continuousReader);
    },
    async dispatchDesktop(gatewayId, params) {
      if (!listening) throw Object.assign(controllerError(startError || 'controller_not_running', startReason), { operationState: 'not-started' });
      return listener.dispatchDesktop(gatewayId, params);
    },
    processOutputScope: (...args) => listener?.processOutputScope?.(...args),
    async readProcessOutput(request) {
      if (!listening) throw new Error('output_unavailable');
      return maskOutputPage(await listener.readProcessOutput(request), [...secretValues]);
    },
    async dispatchProcessExec(gatewayId, params, outputCaller) {
      if (params.outputScope && listener?.processOutputScope?.(gatewayId, params.operationId, outputCaller) !== params.outputScope)
        throw Object.assign(new Error('output_pairing_changed'), { operationState: 'not-started' });
      if (!listening) throw Object.assign(controllerError(startError || 'controller_not_running', startReason), { operationState: 'not-started' });
      return redact(await listener.dispatchWithRecovery(gatewayId, 'process.exec', params), [...secretValues]);
    },
    async dispatchFilesystem(gatewayId, params) {
      if (!listening) throw Object.assign(controllerError(startError || 'controller_not_running', startReason), { operationState: 'not-started' });
      return redact(await listener.dispatchWithRecovery(gatewayId, 'filesystem.execute', params), [...secretValues]);
    },
    recoveryClosed: () => closed,
    async recoverOperation(gatewayId, method, params) {
      if (!listening) throw controllerError('controller_not_running');
      return redact(await listener.recoverOperation(gatewayId, method, params), [...secretValues]);
    },
    async lookupOperationReceipt(gatewayId, operationId, requestDigest) {
      if (!listening) throw controllerError('controller_not_running');
      return redact(await listener.lookupOperationReceipt(gatewayId, operationId, requestDigest), [...secretValues]);
    },
    async dispatchCancel(gatewayId, operationId) {
      if (!listening) throw Object.assign(controllerError(startError || 'controller_not_running', startReason), { operationState: 'not-started' });
      return redact(await listener.dispatchCancel(gatewayId, operationId), [...secretValues]);
    },
    async configureTelemetry(configuration) {
      telemetryConfiguration = { ...configuration };
      if (!listening) return { configured: 0, succeeded: 0, failed: 0, controllerRunning: false };
      return listener.configureTelemetry(telemetryConfiguration);
    },
    revokeGateway(gatewayId, key) {
      if (key === undefined) invalidate(gatewayId);
      return transact(async () => {
        if (key !== undefined) {
          await checkRow('trusted', gatewayId, key);
          invalidate(gatewayId);
        }
        await intent(gatewayId, true);
        const removed = listener?.revokeGateway?.(gatewayId) ?? false;
        await settings.set(CONTROLLER_GATEWAYS_NAME, (await settings.get(CONTROLLER_GATEWAYS_NAME, [])).filter((entry) => entry.gatewayId !== gatewayId));
        await settings.set(PENDING_PAIRINGS_NAME, (await pendingPairings(settings)).filter((entry) => entry.gatewayId !== gatewayId));
        await secrets.clear?.(`controller.gateway.${gatewayId}`);
        await secrets.clear?.(`controller.gateway.publicKey.${gatewayId}`);
        await intent(gatewayId, false);
        return removed;
      });
    },
    close: async () => {
      if (!settled && !startError) startError = 'controller_listener_closed';
      try { await closeListener(); }
      finally { settle(controllerError(startError || 'controller_listener_closed', startReason)); }
    },
  });
}

// Core owns assignments. Gateways, pairing credentials and operation evidence
// are shared, not agent-keyed state. Replay (including historical events) is a no-op.
function acknowledgeDeletedIdentity(event) {
  const { eventId, agentId, ownerModId, deletedAt } = event ?? {};
  if (typeof eventId !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(eventId)
    || typeof agentId !== 'string' || !/^[a-zA-Z0-9._-]{1,96}$/.test(agentId) || ['.', '..'].includes(agentId)
    || (ownerModId !== null && (typeof ownerModId !== 'string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(ownerModId)))
    || typeof deletedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/.test(deletedAt)
    || !Number.isFinite(Date.parse(deletedAt)) || new Date(deletedAt).toISOString() !== deletedAt.replace(/(T..:..:..)Z$/, '$1.000Z')) {
    throw new Error('agent_deletion_event_invalid');
  }
  return { ok: true };
}

export async function activate({ agents, api, settings, secrets, logger, processExecution, controllerService, listenerFactory, tools, telemetry } = {}) {
  const observe = observer(telemetry);
  if (typeof agents?.onDeleted === 'function') agents.onDeleted(acknowledgeDeletedIdentity);
  else logger?.warn?.('Node Goblin: agents.onDeleted unavailable; lifecycle not registered');
  const service = controllerService ?? await observe('connect', async () => createControllerService({ settings, secrets, listenerFactory, logger }));
  try { await observe('connect', async () => service.ready?.()); }
  catch (error) {
    try { await service.close(); } catch {}
    throw safeTelemetryDispatchError(error);
  }
  registerDesktopTool(tools, service);
  const operationStore = createOperationCorrelationStore(settings, { telemetry });
  let unregisterController = processExecution?.registerController ? processExecution.registerController(Object.freeze({
    ...createProcessController(service, { logger, operationStore, telemetry }),
    configureTelemetry: configuration => service.configureTelemetry(configuration),
  })) : null;
  const withdraw = () => { const unregister = unregisterController; unregisterController = null; unregister?.(); };
  const unsubscribe = service.onUnavailable?.(withdraw);
  // Covers failure between the initial readiness await and registration, even
  // when it happened before the health subscription was installed.
  try { await observe('connect', async () => service.ready?.()); }
  catch (error) { unsubscribe?.(); withdraw(); try { await service.close(); } catch {} throw safeTelemetryDispatchError(error); }
  let cleanupPromise;
  api.get('/targets', async () => ({ ok: true, targets: await storedTargets(settings) }));
  api.post('/targets', async ({ body = {} }) => {
    const targets = await storedTargets(settings); const target = cleanTarget(body);
    if (targets.some((value) => value.id === target.id)) throw problem('api_target_exists', 409);
    targets.push(target); await observe('persist', async () => settings.set(SETTINGS_NAME, targets));
    return { status: 201, body: { ok: true, target } };
  });
  api.put('/targets/:id', async ({ params, body = {} }) => {
    const targets = await storedTargets(settings); const index = findTarget(targets, params.id); const target = cleanTarget(body);
    if (target.id !== params.id) throw problem('target_id_immutable');
    targets[index] = target; await observe('persist', async () => settings.set(SETTINGS_NAME, targets)); return { ok: true, target };
  });
  api.delete('/targets/:id', async ({ params }) => { const targets = await storedTargets(settings); targets.splice(findTarget(targets, params.id), 1); await observe('persist', async () => settings.set(SETTINGS_NAME, targets)); return { ok: true }; });

  api.get('/controller', () => ({ ok: true, controller: service.state() }));
  api.put('/controller', async ({ body = {} }) => {
    const controller = cleanControllerConfig(body);
    await observe('persist', async () => settings.set(CONTROLLER_SETTINGS_NAME, controller));
    return { ok: true, controller, restartRequired: true };
  });
  api.put('/controller/tls', async ({ body = {} }) => {
    const key = String(body.key ?? ''); const cert = String(body.cert ?? '');
    if (!key.trim() || !cert.trim()) throw problem('controller_tls_credentials_required');
    await observe('persist', async () => secrets.set('controller.tls.key', key)); await observe('persist', async () => secrets.set('controller.tls.cert', cert)); await observe('persist', async () => settings.set(TLS_METADATA_NAME, { source: 'configured' }));
    if (body.ca == null || body.ca === '') await observe('persist', async () => secrets.clear?.('controller.tls.ca'));
    else await observe('persist', async () => secrets.set('controller.tls.ca', String(body.ca)));
    return { ok: true, restartRequired: true, warning: 'TLS replacement changes certificate pins; existing key-paired hosts may require verified unpair/re-pair. The controller cannot diagnose a remote pin mismatch.' };
  });
  api.delete('/controller/tls', async () => {
    await observe('persist', async () => secrets.clear?.('controller.tls.key')); await observe('persist', async () => secrets.clear?.('controller.tls.cert')); await observe('persist', async () => secrets.clear?.('controller.tls.ca')); await observe('persist', async () => settings.delete?.(TLS_METADATA_NAME));
    return { ok: true, restartRequired: true, warning: 'TLS replacement changes certificate pins; existing key-paired hosts may require verified unpair/re-pair. The controller cannot diagnose a remote pin mismatch.' };
  });
  api.get('/pairings', async ({ query } = {}) => ({ ok: true, pairings: query?.actions === '1' ? await service.settingsRows('pending') : await service.listPendingPairings?.() ?? [] }));
  api.post('/pairings/:gatewayId/approve', async ({ params, query }) => ({ ok: true, pairing: await observe('authorize', async () => service.approvePairing(cleanId(params.gatewayId), query?.actionKey)) }));
  api.post('/pairings/:gatewayId/reject', async ({ params, query }) => ({ ok: true, pairing: await observe('authorize', async () => service.rejectPairing(cleanId(params.gatewayId), query?.actionKey)) }));
  api.get('/gateway-trust', async ({ query } = {}) => ({ ok: true, gateways: query?.actions === '1' ? await service.settingsRows('trusted') : await configuredGatewayIdentities(settings, secrets) }));
  api.put('/gateway-trust/:gatewayId', async ({ params, query, body = {} }) => {
    const identity = cleanGatewayIdentity(body, params.gatewayId);
    const effective = (await configuredGatewayIdentities(settings, secrets)).find((entry) => entry.gatewayId === identity.gatewayId);
    if (effective?.method === 'ed25519' || await secrets?.get?.(`controller.gateway.publicKey.${identity.gatewayId}`)) {
      throw problem('gateway_credential_method_ed25519', 409);
    }
    const secret = String(body.secret ?? '');
    if (!secret.trim()) throw problem('gateway_secret_required');
    await observe('authorize', async () => service.setGatewayTrust(identity, secret, query?.actionKey));
    return { ok: true, gateway: { ...identity, status: 'approved', approved: true, revoked: false, trusted: true, method: 'hmac' }, restartRequired: true };
  });
  api.delete('/gateway-trust/:gatewayId', async ({ params, query }) => {
    const gatewayId = cleanId(params.gatewayId);
    const current = await configuredGatewayIdentities(settings, secrets);
    const existing = current.find((entry) => entry.gatewayId === gatewayId);
    await observe('authorize', async () => service.revokeGateway(gatewayId, query?.actionKey));
    return { ok: true, gateway: { gatewayId, controllerId: existing?.controllerId || 'controller', status: 'revoked', approved: false, revoked: true, trusted: false, method: existing?.method || null }, restartRequired: true };
  });
  api.get('/gateways', () => ({ ok: true, gateways: service.listGateways?.() ?? service.listLiveGateways() }));
  api.get('/operations', ({ query = {} } = {}) => {
    const requested = Number(query.limit ?? 50);
    const limit = Number.isInteger(requested) ? Math.max(1, Math.min(256, requested)) : 50;
    const gatewayId = query.gatewayId == null || query.gatewayId === '' ? null : cleanId(query.gatewayId);
    return { ok: true, operations: service.listOperationActivity?.({ gatewayId, limit }) ?? [], limit };
  });
  api.get('/operations/archive', createOperationArchive(service, cleanId));
  api.post('/gateways/:gatewayId/processes', async ({ params, body = {} }) => {
    const operationId = String(body.operationId ?? '').trim();
    if (!OPERATION_ID.test(operationId)) throw problem('operation_id_invalid');
    const process = cleanProcessRequest(body);
    const traceContext = cleanTraceContext(body.traceContext);
    // This public route cannot select a Core run's private exporter.
    const { telemetryConfiguration: ignoredTelemetryConfiguration, ...publicBody } = body;
    const dispatchBody = { ...publicBody, ...process, operationId, ...(traceContext ? { traceContext } : {}) };
    try { return { ok: true, operationId, dispatch: await observe('dispatch', async () => service.dispatchProcessExec(params.gatewayId, dispatchBody)) }; }
    catch (error) { throw serviceError(error); }
  });
  api.post('/gateways/:gatewayId/operations/:operationId/cancel', async ({ params }) => {
    if (!OPERATION_ID.test(params.operationId)) throw problem('operation_id_invalid');
    try { return { ok: true, operationId: params.operationId, dispatch: await observe('dispatch', async () => service.dispatchCancel(params.gatewayId, params.operationId)) }; }
    catch (error) { throw serviceError(error); }
  });
  return Object.freeze({
    close() {
      if (!cleanupPromise) {
        unsubscribe?.();
        withdraw();
        cleanupPromise = (async () => { await service.close(); })();
      }
      return cleanupPromise;
    },
  });
}
