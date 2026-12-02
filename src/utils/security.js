import crypto from 'node:crypto';

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);

/**
 * Constant-time token comparison to prevent timing side-channels.
 */
export function verifyCsrfToken(expectedToken, providedToken) {
  if (
    typeof expectedToken !== 'string' ||
    !expectedToken ||
    typeof providedToken !== 'string' ||
    !providedToken
  ) {
    return false;
  }
  const a = Buffer.from(expectedToken, 'utf8');
  const b = Buffer.from(providedToken, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Verify a bind hostname is strictly local loopback ('127.0.0.1', '::1', 'localhost').
 */
export function isLoopbackHost(host) {
  if (typeof host !== 'string') return false;
  const normalized = host.trim().toLowerCase();
  return LOOPBACK_HOSTS.has(normalized);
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
 * When expectedHost (e.g. req.headers.host) is supplied, Origin must also exactly match
 * `http://${expectedHost}` (preventing localhost vs 127.0.0.1 mismatches).
 */
export function isAllowedLocalOrigin(originHeader, port = 3456, expectedHost = null) {
  if (!originHeader) return true;
  if (typeof originHeader !== 'string') return false;
  const normalized = originHeader.trim().toLowerCase();
  const isLocal =
    normalized === `http://127.0.0.1:${port}` ||
    normalized === `http://localhost:${port}` ||
    normalized === `http://[::1]:${port}`;
  if (!isLocal) return false;

  if (expectedHost !== null && expectedHost !== undefined && expectedHost !== '') {
    if (typeof expectedHost !== 'string') return false;
    const hostNorm = expectedHost.trim().toLowerCase();
    if (!isAllowedLocalHost(hostNorm, port)) return false;
    return normalized === `http://${hostNorm}`;
  }
  return true;
}

/**
 * Parse a single named cookie value from an HTTP Cookie header.
 */
export function parseCookie(cookieHeader, name) {
  if (typeof cookieHeader !== 'string' || !cookieHeader || typeof name !== 'string' || !name) {
    return null;
  }
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    if (key !== name) continue;
    let rawVal = part.slice(eq + 1).trim();
    if (rawVal.length >= 2 && rawVal.startsWith('"') && rawVal.endsWith('"')) {
      rawVal = rawVal.slice(1, -1);
    }
    try {
      return decodeURIComponent(rawVal);
    } catch {
      return rawVal;
    }
  }
  return null;
}
