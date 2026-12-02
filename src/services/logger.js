import { EventEmitter } from 'node:events';
import os from 'node:os';

const MAX_BUFFER = 300;
const MAX_META_DEPTH = 10;

const SENSITIVE_KEY_REGEX =
  /^(?:password|passphrase|shared_?secret|identity_?secret|revocation_?code|refresh_?token|access_?token|secret_?1|cookie|set-cookie|authorization|x-csrf-token|x-vault-stepup-token|sas_csrf|sas_session|steamloginsecure|sessionid|steammachineauth.*|dek|kek|wrappeddek)$/i;

const QUOTED_KV_REGEX =
  /(["']?)(sessionid|steamLoginSecure|steamMachineAuth[0-9]*|refresh_?token|shared_?secret|identity_?secret|password|passphrase|revocation_?code|access_?token|secret_?1|x-csrf-token|x-vault-stepup-token|sas_csrf|sas_session)\1(\s*[:=]\s*)(["'])(?:\\.|(?!\4)[^\\])*\4/gi;

const UNQUOTED_KV_REGEX =
  /(["']?)(sessionid|steamLoginSecure|steamMachineAuth[0-9]*|refresh_?token|shared_?secret|identity_?secret|password|passphrase|revocation_?code|access_?token|secret_?1|x-csrf-token|x-vault-stepup-token|sas_csrf|sas_session)\1(\s*[:=]\s*)[^\s,;}"']+/gi;

const QUOTED_HEADER_REGEX =
  /(["']?)(authorization|cookie|set-cookie)\1(\s*[:=]\s*)(["'])(?:\\.|(?!\4)[^\\])*\4/gi;

const UNQUOTED_HEADER_REGEX =
  /\b(authorization|cookie|set-cookie)(\s*:\s*)[^\r\n"'}]+/gi;

const JWT_REGEX = /eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}/g;

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

class Logger extends EventEmitter {
  constructor() {
    super();
    this.entries = [];
    // Additive set: rotated/deleted secrets stay redacted until process exit.
    this.redactedSecrets = new Set();
    this._sortedSecrets = [];
    try {
      const user = os.userInfo().username;
      if (user && user.length >= 2) {
        this.localUserPattern = new RegExp(
          `([A-Za-z]:(?:\\\\\\\\|\\\\|\\/)Users(?:\\\\\\\\|\\\\|\\/)|\\/Users\\/|\\/home\\/)${escapeRegex(user)}`,
          'gi'
        );
      }
    } catch {
      this.localUserPattern = null;
    }
  }

  _rebuildSortedSecrets() {
    this._sortedSecrets = Array.from(this.redactedSecrets).sort((a, b) => b.length - a.length);
  }

  _addSecretVariant(val) {
    if (typeof val !== 'string') return false;
    if (val.length < 4) return false;
    let added = false;
    if (!this.redactedSecrets.has(val)) {
      this.redactedSecrets.add(val);
      added = true;
    }
    return added;
  }

  /**
   * Register sensitive values (passwords, secrets, tokens, revocation codes) so they
   * can never appear in logs or SSE. Values are retained until process exit even after rotation.
   */
  addRedactedValues(values = []) {
    if (!Array.isArray(values)) return;
    let changed = false;
    for (const raw of values) {
      if (typeof raw !== 'string') continue;
      const candidates = new Set();
      if (raw.length >= 4) candidates.add(raw);
      const trimmed = raw.trim();
      if (trimmed.length >= 4) candidates.add(trimmed);

      for (const c of Array.from(candidates)) {
        try {
          const urlEncoded = encodeURIComponent(c);
          if (urlEncoded !== c && urlEncoded.length >= 4) {
            candidates.add(urlEncoded);
          }
        } catch {
          // Ignore malformed surrogate pairs
        }
        try {
          const jsonEscaped = JSON.stringify(c).slice(1, -1);
          if (jsonEscaped !== c && jsonEscaped.length >= 4) {
            candidates.add(jsonEscaped);
          }
        } catch {
          // Ignore
        }
      }

      for (const variant of candidates) {
        if (this._addSecretVariant(variant)) changed = true;
      }
    }
    if (changed) {
      this._rebuildSortedSecrets();
    }
  }

  /**
   * Backward-compatible alias; retains previously registered secrets until process exit.
   */
  setRedactedValues(values = []) {
    this.addRedactedValues(values);
  }

  redactText(input) {
    if (typeof input !== 'string') return input;
    let out = input;

    for (const secret of this._sortedSecrets) {
      if (out.includes(secret)) {
        out = out.split(secret).join('[REDACTED]');
      }
    }

    if (this.localUserPattern) {
      out = out.replace(this.localUserPattern, '$1<user>');
    }

    // Strip common secret / token / cookie / header patterns defensively (JSON & plain text)
    out = out
      .replace(QUOTED_HEADER_REGEX, '$1$2$1$3$4[REDACTED]$4')
      .replace(UNQUOTED_HEADER_REGEX, '$1$2[REDACTED]')
      .replace(QUOTED_KV_REGEX, '$1$2$1$3$4[REDACTED]$4')
      .replace(UNQUOTED_KV_REGEX, '$1$2$1$3[REDACTED]')
      .replace(JWT_REGEX, '[REDACTED_JWT]');

    return out;
  }

  _redactMetaValue(value, seen = new WeakSet(), depth = 0) {
    if (value === null || value === undefined) return value;
    const t = typeof value;
    if (t === 'string') return this.redactText(value);
    if (t === 'number' || t === 'boolean') return value;
    if (t === 'bigint') return String(value);
    if (t !== 'object') return undefined;

    if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
      return '[REDACTED_BUFFER]';
    }
    if (value instanceof Date) {
      return Number.isNaN(value.getTime()) ? null : value.toISOString();
    }
    if (value instanceof Error) {
      return {
        name: this.redactText(String(value.name || 'Error')),
        message: this.redactText(String(value.message || '')),
      };
    }
    if (depth >= MAX_META_DEPTH) return '[MaxDepth]';
    if (seen.has(value)) return '[Circular]';
    seen.add(value);

    if (Array.isArray(value)) {
      return value.map((item) => this._redactMetaValue(item, seen, depth + 1));
    }

    const out = {};
    for (const key of Object.keys(value)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (SENSITIVE_KEY_REGEX.test(key)) {
        out[key] = '[REDACTED]';
      } else {
        const safeVal = this._redactMetaValue(value[key], seen, depth + 1);
        if (safeVal !== undefined) {
          out[key] = safeVal;
        }
      }
    }
    return out;
  }

  log(level, category, message, meta = null) {
    const safeMessage = this.redactText(String(message ?? ''));
    let safeMeta = null;
    if (meta !== null && meta !== undefined) {
      try {
        safeMeta = this._redactMetaValue(meta);
      } catch {
        safeMeta = null;
      }
    }

    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      level,
      category,
      message: safeMessage,
      meta: safeMeta,
    };

    this.entries.push(entry);
    if (this.entries.length > MAX_BUFFER) {
      this.entries.shift();
    }

    const prefix = `[${entry.timestamp.slice(11, 19)}] [${level.toUpperCase()}] [${category}]`;
    if (level === 'error') {
      console.error(prefix, safeMessage, safeMeta || '');
    } else if (level === 'warn') {
      console.warn(prefix, safeMessage, safeMeta || '');
    } else {
      console.log(prefix, safeMessage, safeMeta ? JSON.stringify(safeMeta) : '');
    }

    this.emit('log', entry);
    return entry;
  }

  info(category, message, meta) {
    return this.log('info', category, message, meta);
  }

  success(category, message, meta) {
    return this.log('success', category, message, meta);
  }

  warn(category, message, meta) {
    return this.log('warn', category, message, meta);
  }

  error(category, message, meta) {
    return this.log('error', category, message, meta);
  }

  getRecent(limit = 100) {
    return this.entries.slice(-limit);
  }
}

export const logger = new Logger();
