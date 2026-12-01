import crypto from 'node:crypto';

/**
 * Constant-time token comparison to prevent timing side-channels.
 */
export function verifyCsrfToken(expectedToken, providedToken) {
  if (!expectedToken || !providedToken || typeof providedToken !== 'string') return false;
  const a = Buffer.from(expectedToken, 'utf8');
  const b = Buffer.from(providedToken, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Validate Host header strictly against local loopback addresses to block DNS rebinding.
 */
export function isAllowedLocalHost(hostHeader, port = 3456) {
  if (!hostHeader || typeof hostHeader !== 'string') return false;
  const normalized = hostHeader.trim().toLowerCase();
  return (
    normalized === `127.0.0.1:${port}` ||
    normalized === `localhost:${port}` ||
    normalized === `[::1]:${port}`
  );
}

/**
 * Validate Origin header (when sent by browser) to block cross-site requests.
 */
export function isAllowedLocalOrigin(originHeader, port = 3456) {
  if (!originHeader) return true;
  const normalized = String(originHeader).trim().toLowerCase();
  return (
    normalized === `http://127.0.0.1:${port}` ||
    normalized === `http://localhost:${port}` ||
    normalized === `http://[::1]:${port}`
  );
}
