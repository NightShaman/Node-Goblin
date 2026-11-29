// Only fixed operational codes cross controller error boundaries.
export const SAFE_CONTROLLER_ERRORS = new Set([
  'controller_not_running', 'controller_listener_start_failed', 'controller_listener_start_timeout',
  'controller_listener_closed', 'controller_tls_generation_failed', 'controller_tls_credentials_missing',
]);
export const SAFE_CONTROLLER_REASONS = new Set(['EADDRINUSE', 'EACCES', 'EPERM', 'EADDRNOTAVAIL', 'ENOTFOUND', 'EAI_AGAIN', 'EINVAL', 'EMFILE', 'ENFILE', 'ENOBUFS', 'ENOMEM']);
export function controllerError(code, reason) {
  return Object.assign(new Error(code), { code, ...(SAFE_CONTROLLER_REASONS.has(reason) ? { reason } : {}) });
}
