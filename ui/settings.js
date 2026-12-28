export function formatGatewayTimestamp(value) {
  if (!value) return '—';
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? String(value) : date.toLocaleString();
}

export const settingsSections = Object.freeze([
  { id: 'controller', label: 'Controller & TLS' },
  { id: 'pairings', label: 'Pending pairings' },
  { id: 'gateways', label: 'Gateways' },
  { id: 'assignments', label: 'Agent assignments' },
]);

// Node Goblin owns settings data and actions; the host owns their presentation.
export const settingsContribution = Object.freeze({
  sections: Object.freeze([
    {
      id: 'controller',
      label: 'Controller & TLS',
      description: 'Configure the Host Gateway controller and its TLS listener.',
      layout: 'form',
      fields: Object.freeze([
        { id: 'enabled', label: 'Enabled', control: 'boolean', value: 'false' },
        { id: 'bind-host', label: 'Bind host', control: 'text', value: '127.0.0.1' },
        { id: 'bind-port', label: 'Bind port', control: 'number', value: '7443' },
      ]),
      actions: Object.freeze([
        { id: 'save-controller', label: 'Save controller', tone: 'primary', confirm: 'Save the Host Gateway controller configuration?' },
      ]),
    },
    {
      id: 'pairings',
      label: 'Pending pairings',
      description: 'Review pairing requests before allowing a Node Goblin to execute operations.',
      layout: 'list-detail',
      items: Object.freeze([]),
    },
    {
      id: 'gateways',
      label: 'Gateways',
      description: 'Enroll or replace credentials for legacy HMAC gateways using the form. Ed25519 gateway identities are key-paired and cannot use shared-secret replacement. Find saved gateways and revoke actions in the inventory. Trust changes require a Burrow restart.',
      layout: 'form-inventory',
      items: Object.freeze([]),
    },
    {
      id: 'assignments',
      label: 'Agent assignments',
      description: 'Ordinary work uses the default. Other hosts can be selected per operation. Changes apply to future turns.',
      layout: 'form-inventory',
      items: Object.freeze([]),
    },
  ]),
});

export async function createSettingsContribution(context) {
  const [controllerResult, pairingResult, trustResult, gatewayResult] = await Promise.all([
    context.api('/controller'),
    context.api('/pairings?limit=50&actions=1'),
    context.api('/gateway-trust?actions=1'),
    context.api('/gateways'),
  ]);
  const pairings = Array.isArray(pairingResult?.pairings) ? pairingResult.pairings : [];
  const items = pairings.map((pairing, index) => {
    const key = pairing.actionKey;
    const gateway = pairing.gateway || {};
    const id = String(pairing.gatewayId || pairing.id || gateway.id || 'pending-node');
    const name = String(gateway.name || pairing.gatewayId || pairing.controllerId || id);
    const code = String(pairing.pairingCode || pairing.code || 'Unavailable');
    return {
      id: `pending-${index}-${key}`,
      label: name,
      description: 'Pending Node Goblin pairing request.',
      meta: `Code: ${code}`,
      detail: `Requested ${pairing.requestedAt ? new Date(pairing.requestedAt).toLocaleString() : '—'} · Expires ${pairing.expiresAt ? new Date(pairing.expiresAt).toLocaleString() : '—'}`,
      actions: [
        { id: `approve-pairing:${key}`, label: 'Approve', tone: 'primary', confirm: 'Approve this Node Goblin? Approval enables host execution.' },
        { id: `reject-pairing:${key}`, label: 'Reject', tone: 'danger', confirm: 'Reject this Node Goblin pairing?' },
      ],
    };
  });
  const trusted = Array.isArray(trustResult?.gateways) ? trustResult.gateways : [];
  const live = Array.isArray(gatewayResult?.gateways) ? gatewayResult.gateways : [];
  const gatewayOptions = [{ value: '', label: 'Select a gateway' }, ...trusted
    .filter((item) => {
      const connection = live.find((candidate) => candidate.gatewayId === item.gatewayId);
      return !item.revoked || Boolean(connection?.connected);
    })
    .filter((item, index, entries) => entries.findIndex((candidate) => candidate.gatewayId === item.gatewayId) === index)
    .map((item) => ({ value: String(item.gatewayId), label: String(item.gatewayId) }))];
  const assignmentItems = (Array.isArray(context.agents) ? context.agents : [])
    .filter((agent) => !agent.modAgent)
    .map((agent) => assignmentItem(agent, gatewayOptions, trusted, live));
  const controller = controllerResult?.controller || {};
  const tls = controller.tls || {};
  const controllerSection = {
    id: 'controller', label: 'Controller & TLS', layout: 'form-inventory',
    description: `The active listener is ${controller.running ? 'running' : 'not running'} at ${controller.host || '—'}:${controller.port || '—'}${controller.error ? ` · ${controller.error}` : ''}. Changes require a Burrow restart when the listener reports it.`,
    // Each successful action accepts only its own fields, including password clearing.
    items: [{ id: 'controller', label: 'Controller & TLS', formGroups: [
      {
        id: 'listener', label: 'Listener',
        fields: [
          { id: 'enabled', label: 'Enabled', control: 'boolean', value: controller.enabled === true ? 'true' : 'false' },
          { id: 'bind-host', label: 'Bind host', control: 'text', value: String(controller.host || '127.0.0.1') },
          { id: 'bind-port', label: 'Bind port', control: 'number', value: String(controller.port || 7443) },
        ],
        actions: [
          { id: 'save-controller', label: 'Save controller', tone: 'primary', confirm: 'Save the Host Gateway controller configuration?' },
        ],
      },
      {
        id: 'tls', label: 'TLS credentials',
        fields: [
          { id: 'tls-key', label: 'TLS private key', control: 'password', description: `${tls.keyConfigured ? 'Configured' : 'Not configured'}; secret is never returned.` },
          { id: 'tls-cert', label: 'TLS certificate', control: 'password', description: `${tls.certConfigured ? 'Configured' : 'Not configured'}; secret is never returned.` },
          { id: 'tls-ca', label: 'TLS CA certificate (optional)', control: 'password', description: `${tls.caConfigured ? 'Configured' : 'Not configured'}; secret is never returned.` },
        ],
        actions: [
          { id: 'save-tls', label: 'Save TLS', tone: 'primary', confirm: 'Replace TLS credentials? Certificate pins change; key-paired hosts may need verified unpair/re-pair. Credentials will not be shown again.' },
          { id: 'clear-tls', label: 'Clear TLS', tone: 'danger', fieldEffect: 'preserve', confirm: 'Clear TLS credentials? Restart regenerates the certificate; key-paired hosts may need verified unpair/re-pair. The controller cannot diagnose remote pin mismatches.' },
        ],
      },
    ] }],
  };
  const gatewayItems = trusted.map((item, index) => {
    const key = item.actionKey;
    const connection = live.find((candidate) => candidate.gatewayId === item.gatewayId);
    const connected = Boolean(connection?.connected);
    const revoked = Boolean(item.revoked) && !connected;
    const approved = Boolean(item.approved || item.trusted || connected);
    const method = String(item.method || 'hmac').toLowerCase();
    const usesEd25519 = method === 'ed25519';
    return {
      id: `trusted-${index}-${key}`,
      label: String(item.gatewayId),
      description: usesEd25519
        ? 'Ed25519 key-paired gateway. Shared-secret replacement does not apply.'
        : approved ? 'Approved gateway using legacy HMAC credentials.' : 'Legacy HMAC gateway; approval status unavailable.',
      meta: `${revoked ? 'Revoked' : approved ? 'Approved' : 'Pending'} · ${connected ? 'Connected' : 'Disconnected'} · ${usesEd25519 ? 'Ed25519' : 'Legacy HMAC'}`,
      metadata: [
        { label: 'Credential method', value: usesEd25519 ? 'Ed25519' : 'Legacy HMAC' },
        { label: 'Implementation', value: String(connection?.name || 'Gateway daemon') },
        { label: 'Version', value: String(connection?.version || '—') },
        { label: 'Protocol', value: String(connection?.protocolVersion || '—') },
        { label: 'Connected', value: formatGatewayTimestamp(connection?.connectedAt) },
        { label: 'Last seen', value: formatGatewayTimestamp(connection?.lastSeenAt) },
      ],
      ...(usesEd25519 ? {} : {
        editLabel: 'Replace legacy HMAC credentials',
        fields: [
          { id: `rotate-controller:${key}`, label: 'Controller ID', value: String(item.controllerId || 'controller') },
          { id: `rotate-secret:${key}`, label: 'New legacy HMAC secret', control: 'password', description: 'Update the legacy HMAC gateway to match and restart Burrow after saving.' },
        ],
      }),
      actions: [
        ...(usesEd25519 ? [] : [
          { id: `rotate-gateway:${key}`, label: 'Save legacy HMAC secret', tone: 'primary', confirm: `Replace legacy HMAC credentials for ${item.gatewayId}? Update the gateway to match and restart Burrow.` },
        ]),
        ...(revoked ? [] : [
          { id: `revoke-gateway:${key}`, label: 'Revoke', tone: 'danger', fieldEffect: 'preserve', confirm: `Revoke ${item.gatewayId}? It will no longer be allowed to execute after Burrow restarts.` },
        ]),
      ],
    };
  });
  return {
    ...settingsContribution,
    sections: settingsContribution.sections.map((section) => section.id === 'controller' ? controllerSection : section.id === 'pairings' ? { ...section, items } : section.id === 'gateways' ? { ...section, fields: [
      { id: 'enroll-gateway-id', label: 'Gateway ID', control: 'text', description: 'For a legacy HMAC gateway. Ed25519 gateways use key pairing instead.' },
      { id: 'enroll-controller-id', label: 'Controller ID', control: 'text', value: 'controller' },
      { id: 'enroll-secret', label: 'Legacy HMAC enrollment secret', control: 'password', description: 'Legacy HMAC only; one-time input that is never displayed after submission.' },
    ], actions: [{ id: 'enroll-gateway', label: 'Enroll legacy HMAC gateway', tone: 'primary', fieldEffect: 'reset', confirm: 'Enroll this legacy HMAC gateway? Update the gateway to match and restart Burrow.' }], items: gatewayItems } : section.id === 'assignments' ? { ...section, items: assignmentItems } : section),
  };
}

async function settingsActionError(response, fallback) {
  const body = await response.text();
  let code = '';
  try {
    const parsed = JSON.parse(body);
    code = String(parsed?.error?.code || parsed?.code || parsed?.error || '');
  } catch {}
  if (response.status === 409 && (code === 'gateway_credential_method_ed25519' || body.includes('gateway_credential_method_ed25519'))) {
    return new Error('This gateway uses Ed25519 key pairing. Legacy HMAC shared-secret replacement is not available.');
  }
  return new Error(body || `${fallback} (${response.status}).`);
}

// Match Core's isAbsoluteRemotePath without normalizing for the browser's OS.
function isAbsoluteRemoteWorkspacePath(value) {
  if (value.includes('\0')) return false;
  if (/^[a-z]:[\\/]/i.test(value)) return true;
  if (/^[\\/]{2}/.test(value)) {
    const [server, share, ...components] = value.slice(2).split(/[\\/]/);
    const invalidName = /[<>:"|?*\x00-\x1f]/;
    if ([server, share].some(name => !name || invalidName.test(name) || /[. ]$/.test(name))) return false;
    return !components.some((name, index) =>
      invalidName.test(name) || (!name && index !== components.length - 1));
  }
  return value.startsWith('/');
}

const nodeProvider = 'node-goblin';
const localLabel = 'Local controller';
const wordKey = (id) => Array.from(new TextEncoder().encode(id), (byte) => byte.toString(16).padStart(2, '0')).join('');
const fromWordKey = (key) => new TextDecoder('utf-8', { fatal: true }).decode(
  Uint8Array.from(key.match(/.{2}/g) || [], (byte) => Number.parseInt(byte, 16)),
);
const hostLabel = (target) => target.kind === 'local' ? localLabel : target.targetId;
const ownsTarget = (target) => target.kind === 'local' || target.providerId === nodeProvider;

function assignmentItem(agent, gatewayOptions, trusted, live) {
  const item = { id: String(agent.id), label: String(agent.name || agent.id), editLabel: 'Execution hosts' };
  const compatibility = agent.executionEnvironment;
  if (!Array.isArray(agent.executionTargets)) {
    // Older Core supports only the compatibility view. Do not rewrite another provider's assignment.
    if (compatibility?.kind === 'remote' && !ownsTarget(compatibility)) {
      return { ...item, meta: `Default: ${hostLabel(compatibility)} (${compatibility.providerId})` };
    }
    const kind = compatibility && compatibility.kind !== 'local' ? 'remote' : 'local';
    const gateway = compatibility?.providerId === nodeProvider ? compatibility.targetId : '';
    return {
      ...item,
      meta: compatibility?.kind === 'unresolved' ? 'Unresolved legacy assignment' : `Default: ${gateway || localLabel}`,
      fields: [
        { id: `assignment-kind:${agent.id}`, label: 'Runs on', control: 'select', value: kind, options: [{ value: 'local', label: localLabel }, { value: 'remote', label: 'Configured gateway' }] },
        { id: `assignment-gateway:${agent.id}`, label: 'Gateway', control: 'select', value: gateway, options: gateway && !gatewayOptions.some(option => option.value === gateway) ? [...gatewayOptions, { value: gateway, label: `${gateway} (unavailable)` }] : gatewayOptions },
        { id: `assignment-workspace:${agent.id}`, label: 'Workspace root', control: 'text', value: compatibility?.workspaceRoot || '', description: 'Use an absolute path on the selected host.' },
      ],
      actions: [{ id: `save-assignment:${agent.id}`, label: 'Save assignment', tone: 'primary' }],
    };
  }
  const targets = agent.executionTargets;
  const defaultTarget = targets.find((target) => target.id === agent.defaultExecutionTargetId);
  const unresolved = compatibility?.kind === 'unresolved';
  const agentKey = wordKey(agent.id);
  const locallyAssigned = targets.some(target => target.kind === 'local');
  const available = [
    ...(!locallyAssigned ? [{ value: 'local', label: localLabel }] : []),
    ...gatewayOptions.slice(1).filter((option) => (
      trusted.some((gateway) => gateway.gatewayId === option.value && !gateway.revoked) &&
      !targets.some((target) => target.kind === 'remote' && target.providerId === nodeProvider && target.targetId === option.value)
    )).map((option) => ({ value: `gateway:${option.value}`, label: option.label })),
  ];
  const formGroups = targets.map((target) => {
    const key = `${agentKey}:${wordKey(target.id)}`;
    const isDefault = target === defaultTarget;
    const owned = ownsTarget(target);
    const status = !owned ? target.providerId : target.kind === 'remote'
      ? trusted.some((entry) => entry.gatewayId === target.targetId && !entry.revoked)
        ? live.some((entry) => entry.gatewayId === target.targetId && entry.connected) ? '' : 'Disconnected'
        : 'Unavailable'
      : '';
    const name = hostLabel(target);
    return {
      id: target.id,
      label: name,
      meta: [isDefault ? 'Default' : '', status].filter(Boolean).join(' · '),
      ...(owned ? {
        fields: [{ id: `execution-workspace:${key}`, label: 'Workspace root', control: 'text', value: target.workspaceRoot }],
      } : { description: target.workspaceRoot }),
      actions: [
        ...(owned ? [{ id: `execution-save:${key}`, label: 'Save workspace', tone: 'primary' }] : []),
        ...(!isDefault ? [{ id: `execution-default:${key}`, label: 'Make default', fieldEffect: 'preserve' }] : []),
        ...(owned && (!isDefault || targets.length === 1) ? [{
          id: `execution-remove:${key}`, label: 'Remove host', tone: 'danger', fieldEffect: 'preserve',
          confirm: isDefault
            ? `Remove ${name} from ${item.label}? Future turns will use the controller’s standard agent workspace.`
            : `Remove ${name} from ${item.label}’s assigned hosts?`,
        }] : []),
      ],
    };
  });
  if (!targets.length) formGroups.push({
    id: 'implicit:execution',
    label: unresolved ? 'Unresolved legacy assignment' : localLabel,
    meta: unresolved ? '' : 'Default',
    description: unresolved ? `Replace the unresolved assignment for ${compatibility.targetId} with a configured host.` : 'Uses the standard agent workspace. The first saved host becomes the default.',
  });
  if (available.length) formGroups.push({
    id: 'add:execution', label: 'Add host',
    fields: [
      { id: `execution-new-host:${agentKey}`, label: 'Host', control: 'select', options: [{ value: '', label: 'Select a host' }, ...available] },
      { id: `execution-new-root:${agentKey}`, label: 'Workspace root', control: 'text' },
    ],
    actions: [{ id: `execution-add:${agentKey}`, label: 'Add host', tone: 'primary', fieldEffect: 'reset',
      ...(unresolved ? { confirm: 'Replace the unresolved assignment with this host?' } : {}),
    }],
  });
  return {
    ...item,
    meta: unresolved ? 'Unresolved legacy assignment' : `Default: ${defaultTarget ? hostLabel(defaultTarget) : localLabel}${targets.length > 1 ? ` · ${targets.length} hosts` : ''}`,
    formGroups,
  };
}

function validatedWorkspace(kind, input) {
  const value = String(input ?? '');
  if (kind === 'remote') {
    if (!isAbsoluteRemoteWorkspacePath(value)) {
      throw new Error(String.raw`Enter an absolute workspace path, such as /workspace, C:\workspace, or \\server\share.`);
    }
    return value;
  }
  const root = value.trim();
  if (!root.startsWith('/') || root.includes('\0')) {
    throw new Error('Enter an absolute workspace path starting with /.');
  }
  return root;
}

async function patchAgent(agentId, configuration, context) {
  if (context?.saveAgentExecutionConfiguration) return context.saveAgentExecutionConfiguration(agentId, configuration);
  const response = await fetch(`/api/agents/${encodeURIComponent(agentId)}`, {
    method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(configuration),
  });
  if (!response.ok) throw await settingsActionError(response, 'Assignment save failed');
}

async function handleExecutionAction(actionId, values, context) {
  const match = /^(execution-(?:add|save|default|remove)):((?:[0-9a-f]{2})+)(?::((?:[0-9a-f]{2})+))?$/.exec(actionId);
  if (!match || (match[1] === 'execution-add') === Boolean(match[3])) throw new Error('Unknown execution host action.');
  const [, action, agentKey, targetKey] = match;
  const agentId = fromWordKey(agentKey);
  const targetId = targetKey ? fromWordKey(targetKey) : null;
  // Rebase the action onto the current registry state, not the rendered card snapshot.
  if (!context?.readAgents || !context?.saveAgentExecutionConfiguration) {
    throw new Error('This Burrow UI version does not support editing multiple execution hosts.');
  }
  const save = (configuration) => patchAgent(agentId, configuration, context);
  const agent = (await context.readAgents()).find((candidate) => candidate.id === agentId);
  if (!agent || agent.modAgent) throw new Error('This agent is not available for execution assignment.');
  const { executionTargets, defaultExecutionTargetId } = agent;
  if (!Array.isArray(executionTargets)) throw new Error('This Burrow version does not support multiple execution hosts.');
  if (action === 'execution-add') {
    const host = String(values[`execution-new-host:${agentKey}`] || '');
    const isLocal = host === 'local';
    if (!isLocal && (!host.startsWith('gateway:') || !host.slice(8).trim())) throw new Error('Select a host.');
    const kind = isLocal ? 'local' : 'remote';
    const workspaceRoot = validatedWorkspace(kind, values[`execution-new-root:${agentKey}`]);
    const gateway = host.slice(8).trim();
    if (executionTargets.some((target) => isLocal ? target.kind === 'local' : target.kind === 'remote' && target.providerId === nodeProvider && target.targetId === gateway)) {
      throw new Error('This host is already assigned.');
    }
    const prefix = isLocal ? 'local' : gateway.replace(/[^a-z0-9._-]/gi, '-').slice(0, 64);
    const random = crypto.getRandomValues(new Uint8Array(10));
    const id = `${prefix}-${Array.from(random, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
    return save({
      executionTargets: [...executionTargets, { id, kind, workspaceRoot, ...(!isLocal ? { providerId: nodeProvider, targetId: gateway } : {}) }],
      defaultExecutionTargetId: executionTargets.length ? defaultExecutionTargetId : id,
    });
  }
  const target = executionTargets.find((entry) => entry.id === targetId);
  if (!target) throw new Error('This host is no longer assigned. Reopen Settings to refresh.');
  if (action === 'execution-default') return save({ defaultExecutionTargetId: target.id });
  if (!ownsTarget(target)) throw new Error('This host is managed by another provider.');
  if (action === 'execution-remove') {
    if (defaultExecutionTargetId === target.id && executionTargets.length > 1) {
      throw new Error('Make another host the default before removing this host.');
    }
    const remaining = executionTargets.filter((entry) => entry.id !== target.id);
    return save({ executionTargets: remaining, defaultExecutionTargetId: remaining.length ? defaultExecutionTargetId : 'default' });
  }
  const workspaceRoot = validatedWorkspace(target.kind, values[`execution-workspace:${agentKey}:${targetKey}`]);
  return save({ executionTargets: executionTargets.map((entry) => entry === target ? { ...target, workspaceRoot } : entry), defaultExecutionTargetId });
}

// Resolve against a fresh inventory, not a positional index or module cache.
// The server rechecks this same key inside its serialized trust mutation.
async function currentGateway(key, pending = false) {
  const stale = new Error('Gateway changed or ambiguous. Refresh Settings.');
  if (!/^[a-f0-9]{64}$/.test(key)) throw stale;
  const path = pending ? 'pairings' : 'gateway-trust';
  const response = await fetch(`/api/mods/node-goblin/${path}?actions=1`, { cache: 'no-store' });
  if (!response.ok) throw stale;
  const rows = (await response.json())[pending ? 'pairings' : 'gateways'];
  const matches = rows?.filter(row => row.actionKey === key);
  const id = matches?.[0]?.gatewayId;
  if (!id || matches.length !== 1 || rows.filter(row => row.gatewayId === id).length !== 1) throw stale;
  return id;
}

export async function handleSettingsAction(actionId, values, context) {
  if (actionId.startsWith('revoke-gateway:')) {
    const key = actionId.slice('revoke-gateway:'.length);
    const gatewayId = await currentGateway(key);
    await fetch(`/api/mods/node-goblin/gateway-trust/${encodeURIComponent(gatewayId)}?actionKey=${key}`, { method: 'DELETE' }).then(async (response) => {
      if (!response.ok) throw new Error((await response.text()) || `Gateway revoke failed (${response.status}).`);
    });
    return;
  }
  if (actionId.startsWith('approve-pairing:') || actionId.startsWith('reject-pairing:')) {
    const operation = actionId.slice(0, actionId.indexOf(':'));
    const key = actionId.slice(operation.length + 1);
    const gatewayId = await currentGateway(key, true);
    await fetch(`/api/mods/node-goblin/pairings/${encodeURIComponent(gatewayId)}/${operation === 'approve-pairing' ? 'approve' : 'reject'}?actionKey=${key}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' }).then(async (response) => {
      if (!response.ok) throw new Error((await response.text()) || `Pairing action failed (${response.status}).`);
    });
    return;
  }
  if (actionId.startsWith('execution-')) return handleExecutionAction(actionId, values, context);
  if (actionId.startsWith('save-assignment:')) {
    const agentId = actionId.slice('save-assignment:'.length);
    const kind = String(values[`assignment-kind:${agentId}`] || 'local');
    const targetId = String(values[`assignment-gateway:${agentId}`] || '').trim();
    if (kind === 'remote' && !targetId) throw new Error('Select a gateway.');
    const workspaceRoot = validatedWorkspace(kind, values[`assignment-workspace:${agentId}`]);
    await patchAgent(agentId, {
      executionEnvironment: { kind, workspaceRoot, ...(kind === 'remote' ? { providerId: nodeProvider, targetId } : {}) },
    }, context);
    return;
  }
  if (actionId === 'enroll-gateway' || actionId.startsWith('rotate-gateway:')) {
    const rotating = actionId.startsWith('rotate-gateway:');
    const key = actionId.slice('rotate-gateway:'.length);
    const id = rotating ? await currentGateway(key) : String(values['enroll-gateway-id'] || '').trim();
    const controllerId = String(values[rotating ? `rotate-controller:${key}` : 'enroll-controller-id'] || 'controller').trim() || 'controller';
    const secret = String(values[rotating ? `rotate-secret:${key}` : 'enroll-secret'] || '');
    if (!id || !secret) throw new Error('Gateway ID and enrollment secret are required.');
    await fetch(`/api/mods/node-goblin/gateway-trust/${encodeURIComponent(id)}${rotating ? `?actionKey=${key}` : ''}`, { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ controllerId, secret }) }).then(async (response) => { if (!response.ok) throw await settingsActionError(response, 'Gateway enrollment failed'); });
    return;
  }
  if (actionId === 'clear-tls') {
    await fetch('/api/mods/node-goblin/controller/tls', { method: 'DELETE' }).then(async (response) => { if (!response.ok) throw new Error((await response.text()) || `TLS clear failed (${response.status}).`); });
    return;
  }
  if (actionId === 'save-tls') {
    const key = String(values['tls-key'] || '').trim(); const cert = String(values['tls-cert'] || '').trim(); const ca = String(values['tls-ca'] || '').trim();
    if (!key || !cert) throw new Error('TLS private key and certificate are required.');
    await fetch('/api/mods/node-goblin/controller/tls', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key, cert, ...(ca ? { ca } : {}) }) }).then(async (response) => { if (!response.ok) throw new Error((await response.text()) || `TLS save failed (${response.status}).`); });
    return;
  }
  if (actionId !== 'save-controller') throw new Error(`Unsupported Node Goblin settings action: ${actionId}`);
  const enabled = values.enabled === true;
  const host = String(values['bind-host'] || '127.0.0.1').trim();
  const port = Number(values['bind-port']);
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('A valid bind host and port are required.');
  await fetch('/api/mods/node-goblin/controller', {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ enabled, host, port }),
  }).then(async (response) => {
    if (!response.ok) throw new Error((await response.text()) || `Controller save failed (${response.status}).`);
  });
}
