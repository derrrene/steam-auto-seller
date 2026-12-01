import { EventEmitter } from 'node:events';

const MAX_BUFFER = 300;

class Logger extends EventEmitter {
  constructor() {
    super();
    this.entries = [];
  }

  log(level, category, message, meta = null) {
    const entry = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      level,
      category,
      message,
      meta,
    };

    this.entries.push(entry);
    if (this.entries.length > MAX_BUFFER) {
      this.entries.shift();
    }

    const prefix = `[${entry.timestamp.slice(11, 19)}] [${level.toUpperCase()}] [${category}]`;
    if (level === 'error') {
      console.error(prefix, message, meta || '');
    } else if (level === 'warn') {
      console.warn(prefix, message, meta || '');
    } else {
      console.log(prefix, message, meta ? JSON.stringify(meta) : '');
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
