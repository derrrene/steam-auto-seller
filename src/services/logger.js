import { EventEmitter } from 'node:events';
import os from 'node:os';

const MAX_BUFFER = 300;

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

class Logger extends EventEmitter {
  constructor() {
    super();
    this.entries = [];
    this.redactedSecrets = new Set();
    try {
      const user = os.userInfo().username;
      if (user && user.length >= 2) {
        this.localUserPattern = new RegExp(
          `([A-Za-z]:\\\\Users\\\\|\\/Users\\/|\\/home\\/)${escapeRegex(user)}`,
          'gi'
        );
      }
    } catch {
      this.localUserPattern = null;
    }
  }

  /**
   * Register sensitive values (password, secrets, tokens) so they can never appear in logs or SSE.
   */
  setRedactedValues(values = []) {
    this.redactedSecrets.clear();
    for (const v of values) {
      if (typeof v === 'string' && v.trim().length >= 4) {
        this.redactedSecrets.add(v.trim());
      }
    }
  }

  redactText(input) {
    if (typeof input !== 'string') return input;
    let out = input;

    for (const secret of this.redactedSecrets) {
      if (out.includes(secret)) {
        out = out.split(secret).join('[REDACTED]');
      }
    }

    if (this.localUserPattern) {
      out = out.replace(this.localUserPattern, '$1<user>');
    }

    // Strip common token / cookie patterns defensively
    out = out
      .replace(/(sessionid|steamLoginSecure|refreshToken|shared_secret|identity_secret)\s*[:=]\s*[^\s,;}"']+/gi, '$1=[REDACTED]')
      .replace(/eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}/g, '[REDACTED_JWT]');

    return out;
  }

  log(level, category, message, meta = null) {
    const safeMessage = this.redactText(String(message ?? ''));
    let safeMeta = null;
    if (meta !== null && meta !== undefined) {
      try {
        safeMeta = JSON.parse(this.redactText(JSON.stringify(meta)));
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
