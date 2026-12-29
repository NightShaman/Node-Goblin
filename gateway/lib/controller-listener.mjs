import { requestDigestFromParams } from './protocol.mjs';
import { isPrivateProcessMethod } from './codex-process.mjs';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import tls from 'node:tls';
import { boundedHostDescription, normalizeHostMetadata } from './host-metadata.mjs';
import { controllerIdentity, pairingCode, verifyPairing, validPairingIdentity, validPending, boundedPending, MAX_PENDING_PAIRINGS } from './pairing.mjs';

const AUTH_CONTEXT = 'burrow-host-gateway-auth-v1';
import { MAX_FRAME_BYTES } from './output-frame.mjs';
const DEFAULT_ACTIVITY_LIMIT = 256;
const DEFAULT_CONFIGURATION_TIMEOUT_MS = 5_000;
const SAFE_CONFIGURATION_REASONS = new Set([
  'gateway_not_connected', 'gateway_not_ready', 'gateway_disconnected',
  'gateway_configuration_timeout', 'telemetry_configuration_invalid',
  'telemetry_endpoint_invalid', 'telemetry_headers_invalid',
]);
function configurationReason(error) {
  return SAFE_CONFIGURATION_REASONS.has(error?.code) ? error.code : 'gateway_configuration_failed';
}

function optionalText(value, max = 255) {
  return typeof value === 'string' && value.trim() ? value.trim().slice(0, max) : null;
}

function safeGatewayMetadata(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return { name: null, version: null, protocolVersion: null };
  return { ...(value.processOutput === 1 ? { processOutput: 1 } : {}), name: optionalText(value.name), version: optionalText(value.version), protocolVersion: optionalText(value.protocolVersion) };
}

function operationOutcome(message, method) {
  const outcome = message?.result?.outcome;
  if (message?.ok === false) return { terminalOutcome: optionalText(message?.error?.code, 128) || 'failed', durationMs: null };
  if (method === 'process.exec' && (!outcome || typeof outcome !== 'object' || Array.isArray(outcome))) return { terminalOutcome: 'failed', durationMs: null };
  if (!outcome || typeof outcome !== 'object') return { terminalOutcome: message?.result?.cancelling ? 'cancelling' : 'completed', durationMs: null };
  let terminalOutcome = 'completed';
  if (outcome.timedOut === true) terminalOutcome = 'timed_out';
  else if (outcome.cancelled === true) terminalOutcome = 'cancelled';
  else if (method === 'process.exec' && (message.ok !== true || outcome.type !== 'process.result' || outcome.exitCode !== 0 || outcome.signal != null)) terminalOutcome = 'failed';
  else if (typeof outcome.exitCode === 'number' && outcome.exitCode !== 0) terminalOutcome = 'failed';
  else if (outcome.ok === false) terminalOutcome = 'failed';
  return { terminalOutcome, durationMs: Number.isFinite(outcome.durationMs) ? outcome.durationMs : null };
}

function requireText(value, name) {
  if (typeof value !== 'string' || !value.trim()) throw new Error(`missing_${name}`);
  return value.trim();
}

function toGatewayRecords(gateways = []) {
  return new Map(gateways.map((gateway) => [
    requireText(gateway.gatewayId, 'gateway_id'),
    {
      outputEpoch: gateway.outputEpoch || null,
      channelBinding: gateway.channelBinding === true,
      controllerId: requireText(gateway.controllerId ?? 'controller', 'controller_id'),
      ...(gateway.publicKey ? { publicKey: requireText(gateway.publicKey, 'public_key'), secret: gateway.secret || null } : { secret: requireText(gateway.secret, 'secret') }),
    },
  ]));
}

export function challengeNonce(bytes = 24) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function safeEqualHex(left, right) {
  if (!/^[0-9a-f]+$/i.test(String(left)) || !/^[0-9a-f]+$/i.test(String(right))) return false;
  const a = Buffer.from(left, 'hex');
  const b = Buffer.from(right, 'hex');
  if (a.length === 0 || b.length === 0 || a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

export function controllerAuthenticationProof(secret, gatewayId, nonce) {
  return crypto.createHmac('sha256', secret)
    .update(`${AUTH_CONTEXT}\0${gatewayId}\0${nonce}`)
    .digest('hex');
}

function disconnectError(gatewayId) {
  const error = new Error(`gateway ${gatewayId} disconnected before terminal response; outcome unknown; use operation.recover after reconnect`);
  error.code = 'gateway_disconnected';
  error.gatewayId = gatewayId;
  error.retryable = false;
  error.action = 'lookup_operation_after_reconnect';
  return error;
}

class GatewayConnection extends EventEmitter {
  constructor(listener, socket, nonce = challengeNonce()) {
    super();
    this.listener = listener;
    this.socket = socket;
    this.connectionId = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    this.state = 'authenticating';
    this.buffer = '';
    this.gatewayId = null;
    this.controllerId = null;
    this.gatewayMetadata = { name: null, version: null, protocolVersion: null };
    this.connectedAt = new Date().toISOString();
    this.lastSeenAt = this.connectedAt;
    this.nonce = nonce;
    this.pendingRequests = new Map();
    this.activeOperationRequests = new Map();
    this.health = { status: 'authenticating', activeOperations: [] };
    this.authTimer = setTimeout(() => this.fail('authentication_timeout'), listener.handshakeTimeoutMs);
    this.authTimer.unref?.();
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => this.onData(chunk));
    socket.on('error', (error) => this.listener.emit('gatewaySocketError', { connection: this, error }));
    socket.on('close', () => this.onClose());
    const raw = socket.getCertificate?.()?.raw;
    this.tlsFingerprint = raw ? crypto.createHash('sha256').update(raw).digest('hex') : null;
    this.send({ channelBinding: 'tls-cert-sha256', type: 'auth.challenge', nonce: this.nonce, controllerPublicKey: listener.pairingIdentity.publicKey });
  }

  send(message) {
    if (this.socket.destroyed || !this.socket.writable) return false;
    return this.socket.write(`${JSON.stringify(message)}\n`);
  }

  fail(code) {
    this.send({ type: 'transport.error', ok: false, error: { code } });
    this.socket.destroy();
  }

  onData(chunk) {
    this.buffer += chunk;
    let newline;
    while ((newline = this.buffer.indexOf('\n')) !== -1) {
      if (Buffer.byteLength(this.buffer.slice(0, newline + 1), 'utf8') > MAX_FRAME_BYTES) return this.fail('frame_too_large');
      const line = this.buffer.slice(0, newline).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newline + 1);
      if (line.trim()) this.onLine(line);
      if (this.socket.destroyed) return;
    }
    if (Buffer.byteLength(this.buffer, 'utf8') >= MAX_FRAME_BYTES) return this.fail('frame_too_large');
  }

  onLine(line) {
    this.lastSeenAt = new Date().toISOString();
    let message;
    try { message = JSON.parse(line); } catch {
      return this.state === 'ready'
        ? this.send({ type: 'error', requestId: null, ok: false, error: { code: 'invalid_json' } })
        : this.fail('invalid_json');
    }
    return this.state === 'ready' ? this.onGatewayMessage(message) : this.onAuthMessage(message);
  }

  onAuthMessage(message) {
    if (message?.type !== 'auth.response') return this.fail('unauthenticated');
    let gatewayId;
    let controllerId;
    try {
      gatewayId = requireText(message.gatewayId, 'gateway_id');
      controllerId = requireText(message.controllerId, 'controller_id');
    } catch {
      return this.fail('invalid_auth_message');
    }
    const record = this.listener.gatewayRecords.get(gatewayId);
    if (!record && (!validPairingIdentity(gatewayId) || !validPairingIdentity(controllerId))) return this.fail('invalid_auth_message');
    const bound = message.channelBinding === 'tls-cert-sha256';
    if ((!record || record.channelBinding) && !bound) return this.fail('channel_binding_required');
    if (bound && !this.tlsFingerprint) return this.fail('channel_binding_unavailable');
    const tlsFingerprint = bound ? this.tlsFingerprint : undefined;
    if (!record) {
      if (!validPending({ status: 'pending', gatewayId, controllerId, publicKey: message.nodePublicKey }) || !verifyPairing({ tlsFingerprint, nonce: this.nonce, gatewayId, gatewayPublicKey: message.nodePublicKey, controllerPublicKey: this.listener.pairingIdentity.publicKey, signature: message.pairingSignature })) return this.fail('unknown_node');
      const registration = this.listener.registerPending({ gatewayId, controllerId, publicKey: message.nodePublicKey, channelBinding: true, metadata: safeGatewayMetadata(message.gateway), nonce: this.nonce, pairingCode: pairingCode({ tlsFingerprint, nonce: this.nonce, gatewayId, gatewayPublicKey: message.nodePublicKey, controllerPublicKey: this.listener.pairingIdentity.publicKey }) }, this);
      if (!registration) return;
      this.gatewayId = gatewayId; this.controllerId = controllerId; this.gatewayMetadata = safeGatewayMetadata(message.gateway); this.state = 'pending';
      this.send({ type: 'pairing.pending', pairingCode: registration.pairingCode }); return;
    }
    if (controllerId !== record.controllerId) return this.fail('controller_identity_mismatch');
    if (record.publicKey) {
      if (message.nodePublicKey !== record.publicKey || !verifyPairing({ tlsFingerprint, nonce: this.nonce, gatewayId, gatewayPublicKey: record.publicKey, controllerPublicKey: this.listener.pairingIdentity.publicKey, signature: message.pairingSignature })) return this.fail('identity_mismatch');
    } else { const expected = controllerAuthenticationProof(record.secret, gatewayId, this.nonce); if (!safeEqualHex(expected, message.proof)) return this.fail('auth_failed'); }
    if (!this.listener.bindGatewayIdentity(gatewayId, this)) return this.fail('gateway_already_connected');
    this.gatewayId = gatewayId;
    this.controllerId = controllerId;
    this.gatewayMetadata = safeGatewayMetadata(message.gateway);
    clearTimeout(this.authTimer);
    this.state = 'ready';
    this.health = { status: 'ok', activeOperations: [] };
    this.send({ type: 'auth.ok', connectionId: this.connectionId, nativePairingId: this.listener.nativePairingId(gatewayId) });
    this.listener.emit('gatewayAuthenticated', { gatewayId, connection: this });
  }

  onGatewayMessage(message) {
    if (!message || typeof message !== 'object') return;
    if (message.type === 'accepted' && message.ok === true && message.requestId != null && typeof message.operationId === 'string') {
      const pending = this.pendingRequests.get(message.requestId);
      if (pending && ['process.exec', 'filesystem.execute'].includes(pending.method)
        && pending.operationId === message.operationId
        && !this.activeOperationRequests.has(message.operationId)) {
        pending.accepted = message;
        this.activeOperationRequests.set(message.operationId, pending.requestId);
      }
      this.health.activeOperations = [...this.activeOperationRequests.keys()];
      if (pending?.accepted === message) this.listener.recordAccepted(this.gatewayId, pending, message);
      this.listener.emit('gatewayAccepted', { gatewayId: this.gatewayId, message });
      return;
    }
    if (message.type === 'response' && message.requestId != null) {
      const pending = this.pendingRequests.get(message.requestId);
      const privateResponse = isPrivateProcessMethod(pending?.method) || ['desktop.execute', 'operation.recover', 'process.output'].includes(pending?.method);
      if (pending) {
        this.pendingRequests.delete(message.requestId);
        const operationId = pending.operationId;
        if (operationId && this.activeOperationRequests.get(operationId) === pending.requestId) this.activeOperationRequests.delete(operationId);
        this.health.activeOperations = [...this.activeOperationRequests.keys()];
        this.listener.recordResponse(this.gatewayId, pending, message);
        pending.resolve({ accepted: pending.accepted ?? null, response: message, events: [...pending.events] });
      }
      if (message?.result?.activeOperations) this.health = message.result;
      if (!privateResponse && pending) this.listener.emit('gatewayResponse', { gatewayId: this.gatewayId, message });
      return;
    }
    if (message.type === 'error' && message.requestId != null) {
      const pending = this.pendingRequests.get(message.requestId);
      const privateResponse = isPrivateProcessMethod(pending?.method) || ['desktop.execute', 'operation.recover', 'process.output'].includes(pending?.method);
      if (pending) {
        this.pendingRequests.delete(message.requestId);
        this.listener.recordResponse(this.gatewayId, pending, message);
        const code = message?.error?.code || 'gateway_error';
        const notStarted = ['process.exec', 'filesystem.execute'].includes(pending.method) && !pending.accepted
          && code === 'operation_acceptance_not_persisted' && pending.operationId === message.error.operationId;
        pending.reject(Object.assign(new Error(code), { code, envelope: message, ...(notStarted ? { operationState: 'not-started' } : {}) }));
      }
      if (!privateResponse && pending) this.listener.emit('gatewayProtocolError', { gatewayId: this.gatewayId, message });
      return;
    }
    if (typeof message.operationId === 'string') {
      const requestId = this.activeOperationRequests.get(message.operationId);
      if (requestId) {
        const pending = this.pendingRequests.get(requestId);
        if (pending) pending.events.push(message);
      }
      this.listener.emit('gatewayEvent', { gatewayId: this.gatewayId, message });
    }
  }

  dispatch(method, params = {}, timeoutMs = 0, readProtocol, continuousReader) {
    if (this.state !== 'ready') return Promise.reject(Object.assign(new Error('gateway_not_ready'), { code: 'gateway_not_ready', operationState: 'not-started' }));
    const requestId = crypto.randomUUID();
    const entry = { requestId, method, operationId: optionalText(params.operationId, 256), startedAt: new Date().toISOString(), accepted: null, events: [], resolve: null, reject: null };
    let timer;
    const promise = new Promise((resolve, reject) => {
      entry.resolve = value => { clearTimeout(timer); resolve(value); };
      entry.reject = error => { clearTimeout(timer); reject(error); };
      if (timeoutMs > 0) timer = setTimeout(() => {
        this.pendingRequests.delete(requestId);
        this.listener.recordDisconnected(this.gatewayId, entry);
        if (this.activeOperationRequests.get(entry.operationId) === requestId) this.activeOperationRequests.delete(entry.operationId);
        this.health.activeOperations = [...this.activeOperationRequests.keys()];
        entry.reject(Object.assign(new Error('outcome_unknown'), { code: 'outcome_unknown', retryable: false }));
      }, timeoutMs);
    });
    this.pendingRequests.set(requestId, entry);
    this.listener.recordDispatch(this.gatewayId, entry);
    const hasProtectedValues = params.protectedValues && Object.keys(params.protectedValues).length > 0;
    const boundParams = hasProtectedValues ? {
      ...params,
      protectedDelivery: {
        gatewayId: this.gatewayId,
        operationId: String(params.operationId || ''),
        requestId,
        connectionId: this.connectionId,
      },
    } : params;
    this.send({ id: requestId, method, params: boundParams, ...(readProtocol === 1 ? { readProtocol } : {}),
      ...(readProtocol === 1 && continuousReader === true && method.endsWith('.open') ? { continuousReader: true } : {}) });
    return promise;
  }

  onClose() {
    if (this.state === 'closed') return;
    clearTimeout(this.authTimer);
    this.listener.unbindGatewayIdentity(this);
    this.state = 'closed';
    this.health = { status: 'disconnected', activeOperations: [] };
    const error = disconnectError(this.gatewayId ?? 'unknown');
    for (const pending of this.pendingRequests.values()) {
      this.listener.recordDisconnected(this.gatewayId, pending);
      pending.reject(error);
    }
    this.pendingRequests.clear();
    this.activeOperationRequests.clear();
    this.listener.emit('gatewayDisconnected', { gatewayId: this.gatewayId, connection: this });
  }
}

export class GatewayControllerListener extends EventEmitter {
  constructor({ gateways = [], pairings = [], pairingIdentity = controllerIdentity(), serverOptions = {}, tlsServer = tls.createServer, nonceFactory = challengeNonce, activityLimit = DEFAULT_ACTIVITY_LIMIT, handshakeTimeoutMs = 60_000 } = {}) {
    super();
    this.gatewayRecords = toGatewayRecords(gateways);
    for (const entry of gateways) if (entry.publicKey && this.gatewayRecords.has(entry.gatewayId)) this.gatewayRecords.get(entry.gatewayId).publicKey = entry.publicKey;
    this.pairingIdentity = pairingIdentity; this.pending = new Map(boundedPending(pairings).map((entry) => [entry.gatewayId, entry]));
    this.connections = new Map();
    this.sockets = new Set();
    this.closing = false;
    this.handshakeTimeoutMs = Math.max(1, Number(handshakeTimeoutMs) || 60_000);
    this.gatewayHealth = new Map([...this.gatewayRecords.keys()].map((gatewayId) => [gatewayId, { gatewayId, status: 'disconnected', connected: false, connectedAt: null, lastSeenAt: null, activeOperations: [], name: null, version: null, protocolVersion: null }]));
    this.activityLimit = Math.max(1, Math.min(1000, Number(activityLimit) || DEFAULT_ACTIVITY_LIMIT));
    this.activity = [];
    this.nonceFactory = nonceFactory;
    this.server = tlsServer({ handshakeTimeout: this.handshakeTimeoutMs, ...serverOptions }, (socket) => this.onSocket(socket));
    this.server.on('connection', (socket) => this.trackSocket(socket));
    this.server.on('tlsClientError', (error, socket) => this.emit('tlsClientError', { error, socket }));
    this.server.on('listening', () => {
      // DNS/bind completion can arrive after close during startup.
      if (this.closing) { this.server.close(() => {}); return; }
      this.emit('listening');
    });
    this.server.on('close', () => this.emit('close'));
    this.server.on('error', (error) => this.emit('listenerError', error));
  }

  trackSocket(socket) {
    if (!this.sockets.has(socket)) {
      this.sockets.add(socket);
      socket.once('close', () => this.sockets.delete(socket));
    }
    if (this.closing) socket.destroy();
  }

  onSocket(socket) {
    this.trackSocket(socket);
    if (this.closing) return null;
    this.emit('gatewaySocketAccepted', { socket });
    return new GatewayConnection(this, socket, this.nonceFactory());
  }

  registerPending(registration, connection) {
    if (!this.pending.has(registration.gatewayId) && this.pending.size >= MAX_PENDING_PAIRINGS) { connection.fail('pending_pairings_full'); return null; }
    const existing = this.pending.get(registration.gatewayId);
    const active = this.connections.get(registration.gatewayId); if (active && active !== connection && active.state !== 'closed') { connection.fail('gateway_already_connected'); return null; }
    if (existing && existing.publicKey !== registration.publicKey) { connection.fail('gateway_identity_conflict'); return null; }
    this.connections.set(registration.gatewayId, connection);
    const value = { ...registration, generation: crypto.randomUUID(), status: 'pending', requestedAt: existing?.requestedAt || new Date().toISOString() }; this.pending.set(registration.gatewayId, value); this.emit('gatewayPairingPending', value); return value;
  }
  listPending() { return [...this.pending.values()].filter((entry) => entry.status === 'pending').map((entry) => ({ ...entry })); }
  preparePendingApproval(gatewayId) {
    const entry = this.pending.get(gatewayId);
    const connection = this.connections.get(gatewayId);
    // Persisted pairing requests are informational after restart. Approval must
    // bind the exact live challenge that produced this request.
    if (!entry || entry.status !== 'pending' || !connection || connection.state !== 'pending'
      || connection.nonce !== entry.nonce || connection.gatewayId !== gatewayId) return null;
    return { ...entry };
  }

  commitPendingApproval(gatewayId, expected = {}) {
    const entry = this.preparePendingApproval(gatewayId);
    const connection = this.connections.get(gatewayId);
    if (!entry || entry.nonce !== expected.nonce || entry.publicKey !== expected.publicKey || entry.generation !== expected.generation) return null;
    this.gatewayRecords.set(gatewayId, { outputEpoch: expected.outputEpoch || crypto.randomUUID(), controllerId: entry.controllerId, publicKey: entry.publicKey, channelBinding: true, secret: null });
    this.pending.delete(gatewayId);
    clearTimeout(connection.authTimer);
    connection.state = 'ready';
    connection.health = { status: 'ok', activeOperations: [] };
    connection.send({ type: 'auth.ok', connectionId: connection.connectionId, nativePairingId: this.nativePairingId(gatewayId) });
    const approved = { ...entry, status: 'approved' };
    this.emit('gatewayPairingApproved', approved);
    this.emit('gatewayAuthenticated', { gatewayId, connection });
    return approved;
  }
  rejectPending(gatewayId) { const entry = this.pending.get(gatewayId); if (!entry) return null; this.pending.delete(gatewayId); const rejected = { ...entry, status: 'rejected' }; for (const connection of this.connections.values()) if (connection.gatewayId === gatewayId && connection.state === 'pending') connection.fail('pairing_rejected'); this.emit('gatewayPairingRejected', rejected); return rejected; }

  revokeGateway(gatewayId) {
    const id = String(gatewayId ?? '').trim();
    const connection = this.connections.get(id);
    const removed = Boolean(connection || this.gatewayRecords.has(id) || this.pending.has(id) || this.gatewayHealth.has(id)
      || this.activity.some((entry) => entry.gatewayId === id));
    // Delete controller-owned identity state before destroying the socket. The
    // close callback therefore cannot recreate a disconnected health record.
    this.connections.delete(id);
    this.gatewayRecords.delete(id);
    this.pending.delete(id);
    this.gatewayHealth.delete(id);
    this.activity = this.activity.filter((entry) => entry.gatewayId !== id);
    if (connection) connection.socket.destroy();
    return removed;
  }

  bindGatewayIdentity(gatewayId, connection) {
    const existing = this.connections.get(gatewayId);
    if (existing && existing !== connection && existing.state !== 'closed') return false;
    this.connections.set(gatewayId, connection);
    return true;
  }

  unbindGatewayIdentity(connection) {
    if (connection.gatewayId && this.connections.get(connection.gatewayId) === connection) {
      this.connections.delete(connection.gatewayId);
      if (!this.gatewayRecords.has(connection.gatewayId)) { this.gatewayHealth.delete(connection.gatewayId); return; }
      const previous = this.gatewayHealth.get(connection.gatewayId) || {};
      this.gatewayHealth.set(connection.gatewayId, { ...previous, gatewayId: connection.gatewayId, status: 'disconnected', connected: false, connectedAt: null, lastSeenAt: connection.lastSeenAt, activeOperations: [] });
    }
  }

  listen(...args) {
    this.closing = false;
    this.closePromise = null;
    this.server.listen(...args);
    return this;
  }

  close(callback) {
    if (!this.closePromise) {
      this.closing = true;
      const drained = [...this.sockets].map((socket) => new Promise((resolve) => {
        socket.once('close', resolve);
        socket.destroy();
      }));
      const stopped = new Promise((resolve, reject) => {
        this.server.close((error) => error && error.code !== 'ERR_SERVER_NOT_RUNNING' ? reject(error) : resolve());
      });
      this.closePromise = Promise.all([...drained, stopped]).then(() => undefined);
    }
    if (callback) this.closePromise.then(() => callback(), callback);
    return this.closePromise;
  }

  liveGateway(gatewayId) {
    return this.connections.get(gatewayId) ?? null;
  }

  gatewaySnapshot(gatewayId, connection) {
    const snapshot = {
      gatewayId, status: connection.health.status, connected: true,
      connectedAt: connection.connectedAt, lastSeenAt: connection.lastSeenAt,
      activeOperations: [...connection.health.activeOperations], ...connection.gatewayMetadata,
    };
    this.gatewayHealth.set(gatewayId, snapshot);
    return { ...snapshot, activeOperations: [...snapshot.activeOperations] };
  }

  listLiveGateways() {
    return [...this.connections.entries()].map(([gatewayId, connection]) => ({
      gatewayId, status: connection.health.status, activeOperations: [...connection.health.activeOperations],
    }));
  }

  listGateways() {
    for (const [gatewayId, connection] of this.connections) this.gatewaySnapshot(gatewayId, connection);
    return [...this.gatewayHealth.values()].map((entry) => ({ ...entry, activeOperations: [...entry.activeOperations] }));
  }

  putActivity(entry) {
    const index = this.activity.findIndex((value) => value.gatewayId === entry.gatewayId && value.operationId === entry.operationId);
    if (index >= 0) this.activity.splice(index, 1);
    this.activity.push(Object.freeze({ ...entry }));
    while (this.activity.length > this.activityLimit) this.activity.shift();
  }

  recordDispatch(gatewayId, pending) {
    if (isPrivateProcessMethod(pending.method) || !pending.operationId || ['cancel', 'operation.recover', 'process.output'].includes(pending.method) || this.liveGateway(gatewayId)?.activeOperationRequests.has(pending.operationId)) return;
    this.putActivity({ gatewayId, operationId: pending.operationId, kind: pending.method === 'filesystem.execute' ? 'filesystem' : 'process', state: 'dispatching', replay: false, reconnectRequired: false, terminalOutcome: null, startedAt: pending.startedAt, endedAt: null, durationMs: null });
  }

  recordAccepted(gatewayId, pending, message) {
    if (!pending?.operationId) return;
    this.putActivity({ ...(this.activity.find((entry) => entry.gatewayId === gatewayId && entry.operationId === pending.operationId) || {}), gatewayId, operationId: pending.operationId, kind: pending.method === 'filesystem.execute' ? 'filesystem' : 'process', state: 'running', replay: false, reconnectRequired: false, terminalOutcome: null, startedAt: pending.startedAt, acceptedAt: new Date().toISOString(), endedAt: null, durationMs: null });
  }

  recordResponse(gatewayId, pending, message) {
    if (isPrivateProcessMethod(pending?.method) || !pending?.operationId || ['cancel', 'operation.recover', 'process.output'].includes(pending.method)
      || (this.liveGateway(gatewayId)?.activeOperationRequests.has(pending.operationId) && this.liveGateway(gatewayId)?.activeOperationRequests.get(pending.operationId) !== pending.requestId)) return;
    const endedAt = new Date().toISOString();
    const outcome = operationOutcome(message, pending.method);
    this.putActivity({ ...(this.activity.find((entry) => entry.gatewayId === gatewayId && entry.operationId === pending.operationId) || {}), gatewayId, operationId: pending.operationId, kind: pending.method === 'filesystem.execute' ? 'filesystem' : 'process', state: 'terminal', replay: message?.result?.replay === true, reconnectRequired: false, terminalOutcome: outcome.terminalOutcome, startedAt: pending.startedAt, endedAt, durationMs: outcome.durationMs ?? Math.max(0, Date.parse(endedAt) - Date.parse(pending.startedAt)) });
  }

  recordDisconnected(gatewayId, pending) {
    if (isPrivateProcessMethod(pending?.method) || !pending?.operationId || ['cancel', 'operation.recover', 'process.output'].includes(pending.method)
      || (this.liveGateway(gatewayId)?.activeOperationRequests.has(pending.operationId) && this.liveGateway(gatewayId)?.activeOperationRequests.get(pending.operationId) !== pending.requestId)) return;
    this.putActivity({ ...(this.activity.find((entry) => entry.gatewayId === gatewayId && entry.operationId === pending.operationId) || {}), gatewayId, operationId: pending.operationId, kind: pending.method === 'filesystem.execute' ? 'filesystem' : 'process', state: 'interrupted', replay: false, reconnectRequired: true, terminalOutcome: null, startedAt: pending.startedAt, endedAt: null, durationMs: null });
  }

  listOperationActivity({ gatewayId = null, limit = 50 } = {}) {
    const bounded = Math.max(1, Math.min(this.activityLimit, Number(limit) || 50));
    return this.activity.filter((entry) => !gatewayId || entry.gatewayId === gatewayId).slice(-bounded).reverse().map((entry) => ({ ...entry }));
  }

  // Internal snapshot of the entire retained buffer; the legacy list remains
  // bounded and keeps its existing order/default. This does not persist history.
  snapshotOperationActivity() {
    return { available: true, maxEntries: Math.floor(this.activityLimit), operations: this.activity.map((entry) => ({ ...entry })) };
  }

  // Identity by record instance, not a reusable gateway name. Never send a
  // session proof to a replacement pairing (even with the same public key).
  nativePairings = new WeakMap();
  nativePairingId(gatewayId) {
    const record = this.gatewayRecords.get(gatewayId);
    if (!record) throw new Error('codex_pairing_missing');
    if (!this.nativePairings.has(record)) this.nativePairings.set(record, crypto.randomUUID());
    return this.nativePairings.get(record);
  }

  // Bind the Core-derived caller to this durable trust generation. A new
  // approval gets a fresh epoch, even when it reuses the same public key.
  processOutputScope(gatewayId, operationId, caller) {
    const record = this.gatewayRecords.get(gatewayId);
    const connection = this.liveGateway(gatewayId);
    if (!record || connection?.gatewayMetadata?.processOutput !== 1 || !/^shell-[a-f0-9]{24}$/.test(operationId)
      || typeof caller !== 'string' || !/^[a-f0-9]{64}$/.test(caller)) return null;
    return crypto.createHmac('sha256', this.pairingIdentity.privateKey).update(JSON.stringify([
      'process-output-v1', gatewayId, record.controllerId, record.publicKey || record.secret,
      record.outputEpoch || null, operationId, caller,
    ])).digest('hex');
  }

  async readProcessOutput({ targetId, operationId, outputCaller, stream, offsetBytes, maxBytes }) {
    const outputScope = this.processOutputScope(targetId, operationId, outputCaller);
    if (!outputScope) throw new Error('output_unavailable');
    const connection = this.liveGateway(targetId);
    const { response } = await connection.dispatch('process.output', { operationId, outputScope, stream, offsetBytes, maxBytes }, 5000);
    if (connection !== this.liveGateway(targetId) || this.processOutputScope(targetId, operationId, outputCaller) !== outputScope
      || !response?.ok || response.result?.operationId !== operationId) throw new Error('output_unavailable');
    return response.result;
  }

  dispatchCodex(gatewayId, method, params = {}, readProtocol, continuousReader) {
    if (!isPrivateProcessMethod(method)) throw new Error('codex_method_invalid');
    const connection = this.liveGateway(gatewayId);
    if (!connection) throw Object.assign(new Error('gateway_not_connected'), { code: 'gateway_not_connected' });
    if (params.readProof != null && (typeof params.readProof !== 'string' || !method.endsWith('.read')
      || !params.readProof.startsWith(`${this.nativePairingId(gatewayId)}.`))) throw new Error('codex_pairing_invalid');
    return connection.dispatch(method, params, params.readProof ? 3000 : 0, readProtocol, continuousReader);
  }

  async dispatchDesktop(gatewayId, params) {
    const connection = this.liveGateway(gatewayId);
    if (!connection) throw Object.assign(new Error('gateway_not_connected'), { code: 'gateway_not_connected' });
    const pending = connection.dispatch('desktop.execute', params);
    const requestId = [...connection.pendingRequests.keys()].at(-1);
    let timer;
    try {
      timer = setTimeout(() => {
        const request = connection.pendingRequests.get(requestId);
        if (!request || request.method !== 'desktop.execute') return;
        connection.pendingRequests.delete(requestId);
        request.reject(Object.assign(new Error('desktop_timeout'), { code: 'desktop_timeout' }));
      }, 7000);
      timer.unref?.();
      return await pending;
    } finally { clearTimeout(timer); }
  }

  dispatchProcessExec(gatewayId, params = {}) {
    const connection = this.liveGateway(gatewayId);
    if (!connection) return Promise.reject(Object.assign(new Error('gateway_not_connected'), { code: 'gateway_not_connected', operationState: 'not-started' }));
    return connection.dispatch('process.exec', params);
  }

  dispatchFilesystem(gatewayId, params = {}) {
    const connection = this.liveGateway(gatewayId);
    if (!connection) return Promise.reject(Object.assign(new Error('gateway_not_connected'), { code: 'gateway_not_connected', operationState: 'not-started' }));
    return connection.dispatch('filesystem.execute', params);
  }

  async dispatchWithRecovery(gatewayId, method, params, timeoutMs = 7_000) {
    const connection = this.liveGateway(gatewayId);
    if (!connection) throw Object.assign(new Error('gateway_not_connected'), { code: 'gateway_not_connected', operationState: 'not-started' });
    const executionBudget = method === 'process.exec' ? (Number(params.timeoutMs) || 30_000) : 30_000;
    try { return await connection.dispatch(method, params, Math.min(2_147_483_647, Math.max(0, executionBudget) + timeoutMs)); }
    catch (error) {
      if (error?.code !== 'gateway_disconnected' || !params.operationId) throw error;
    }

    const unknown = () => Object.assign(new Error('outcome_unknown'), { code: 'outcome_unknown', retryable: false });
    const deadline = Date.now() + timeoutMs;
    if (!this.liveGateway(gatewayId) && !this.closing) {
      await new Promise((resolve) => {
        const complete = () => {
          clearTimeout(timer);
          this.off('gatewayAuthenticated', connected);
          this.off('close', complete);
          resolve();
        };
        const connected = (event) => { if (event.gatewayId === gatewayId) complete(); };
        const timer = setTimeout(complete, timeoutMs);
        this.on('gatewayAuthenticated', connected);
        this.once('close', complete);
      });
    }
    const active = this.liveGateway(gatewayId);
    const remaining = deadline - Date.now();
    if (!active || this.closing || remaining <= 0) throw unknown();
    try {
      const result = await this.recoverOperation(gatewayId, method, params, remaining);
      if (result?.response?.ok !== true || result.response.result?.operationId !== params.operationId || result.response.result?.replay !== true) throw unknown();
      return result;
    } catch { throw unknown(); }
  }

  recoverOperation(gatewayId, method, params = {}, timeoutMs = 7_000) {
    if (!['process.exec', 'filesystem.execute'].includes(method) || typeof params.operationId !== 'string' || !params.operationId) {
      return Promise.reject(Object.assign(new Error('invalid_operation_recovery'), { code: 'invalid_operation_recovery' }));
    }
    return this.lookupOperationReceipt(gatewayId, params.operationId, requestDigestFromParams(params, method), timeoutMs);
  }

  lookupOperationReceipt(gatewayId, operationId, requestDigest, timeoutMs = 7_000) {
    if (typeof operationId !== 'string' || !operationId || typeof requestDigest !== 'string' || !/^[a-f0-9]{64}$/.test(requestDigest)) {
      return Promise.reject(Object.assign(new Error('invalid_operation_recovery'), { code: 'invalid_operation_recovery' }));
    }
    const connection = this.liveGateway(gatewayId);
    if (!connection) return Promise.reject(Object.assign(new Error('gateway_not_connected'), { code: 'gateway_not_connected' }));
    return connection.dispatch('operation.recover', { operationId, requestDigest }, timeoutMs);
  }

  dispatchCancel(gatewayId, operationId) {
    const connection = this.liveGateway(gatewayId);
    if (!connection) return Promise.reject(Object.assign(new Error('gateway_not_connected'), { code: 'gateway_not_connected' }));
    return connection.dispatch('cancel', { operationId });
  }

  // Read fresh interface state over the selected authenticated connection. Never
  // infer the host's advertised addresses from a controller-side socket/NAT IP.
  async describeHost(gatewayId, timeoutMs = 800) {
    const connection = this.liveGateway(gatewayId);
    if (!connection || connection.state !== 'ready') return null;
    let timer;
    try {
      const dispatched = connection.dispatch('hello');
      const requestId = [...connection.pendingRequests.keys()].at(-1);
      const result = await Promise.race([
        dispatched,
        new Promise((resolve) => { timer = setTimeout(() => {
          const pending = connection.pendingRequests.get(requestId);
          if (pending) { connection.pendingRequests.delete(requestId); pending.resolve(null); }
          resolve(null);
        }, timeoutMs); timer.unref?.(); }),
      ]);
      // Disconnection/replacement during the request invalidates its snapshot.
      if (this.liveGateway(gatewayId) !== connection || connection.state !== 'ready'
        || result?.response?.ok !== true) return null;
      const host = normalizeHostMetadata(result.response.result?.host);
      return host ? boundedHostDescription(host, new Date().toISOString()) : null;
    } catch { return null; }
    finally { clearTimeout(timer); }
  }

  async dispatchTelemetryConfiguration(gatewayId, configuration, timeoutMs = DEFAULT_CONFIGURATION_TIMEOUT_MS) {
    const connection = this.liveGateway(gatewayId);
    if (!connection) throw Object.assign(new Error('gateway_not_connected'), { code: 'gateway_not_connected' });
    let timer;
    try {
      const dispatched = connection.dispatch('telemetry.configure', configuration);
      const requestId = [...connection.pendingRequests.keys()].at(-1);
      const result = await Promise.race([
        dispatched,
        new Promise((_, reject) => { timer = setTimeout(() => {
          const pending = connection.pendingRequests.get(requestId);
          if (pending) { connection.pendingRequests.delete(requestId); pending.reject(Object.assign(new Error('gateway_configuration_timeout'), { code: 'gateway_configuration_timeout' })); }
          reject(Object.assign(new Error('gateway_configuration_timeout'), { code: 'gateway_configuration_timeout' }));
        }, timeoutMs); timer.unref?.(); }),
      ]);
      if (result?.response?.ok !== true) {
        const code = configurationReason(result?.response?.error);
        throw Object.assign(new Error(code), { code });
      }
      return result;
    } finally { clearTimeout(timer); }
  }

  async configureTelemetry(configuration) {
    const connected = [...this.connections.entries()].filter(([, connection]) => connection.state === 'ready');
    const results = await Promise.allSettled(connected.map(([gatewayId]) => this.dispatchTelemetryConfiguration(gatewayId, configuration)));
    return {
      configured: connected.length,
      succeeded: results.filter((entry) => entry.status === 'fulfilled').length,
      failed: results.filter((entry) => entry.status === 'rejected').length,
      failures: results.flatMap((entry, index) => entry.status === 'rejected'
        ? [{ gatewayId: connected[index][0], reason: configurationReason(entry.reason) }] : []),
    };
  }
}
