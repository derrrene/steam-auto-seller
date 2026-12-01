import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCurrencyInfo } from '../utils/currencies.js';
import { logger } from './logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = path.resolve(__dirname, '../../data');

const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const SECRETS_PATH = path.join(DATA_DIR, 'secrets.json');
const KEY_PATH = path.join(DATA_DIR, '.key');
const HISTORY_PATH = path.join(DATA_DIR, 'history.json');

export const DEFAULT_CONFIG = {
  general: {
    dryRun: true, // Always start in safe Dry-Run mode!
    demoMode: false,
    currency: 1, // 1 = USD (auto-updated from Steam wallet upon login)
    currencySymbol: '$',
    currencyCode: 'USD',
    currencyDecimals: 2,
    currencySuffix: false,
    currencyAutoDetected: false,
    autoScheduleEnabled: false,
    scheduleIntervalMinutes: 30,
    maxListingsPerRun: 25,
    listingDelayMs: 2500, // Gentle delay between Steam Market listing requests
    priceLookupDelayMs: 3200, // Steam rate-limits price requests aggressively
    priceCacheTtlMinutes: 30,
  },
  confirmation: {
    autoConfirmEnabled: true,
    autoConfirmMaxUsd: 1.0, // Auto-confirm market listings <= cap in account currency; hold anything above!
    confirmPollIntervalSeconds: 20,
    allowAutoConfirmTrades: false, // Market listings only by default; trades always held
  },
  pricing: {
    defaultStrategy: 'week_max', // week_max | week_avg | week_median | lowest_undercut | lowest_match
    lookbackDays: 7,
    trimOutliers: false,
    undercutCents: 1,
    minBuyerPriceUsd: 0.03,
    maxAutoSellPriceUsd: 15.0,
  },
  plugins: {},
};

const EMPTY_SECRETS = {
  username: '',
  password: '',
  sharedSecret: '',
  identitySecret: '',
  deviceId: '',
  steamId: '',
  refreshToken: '',
};

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  }
}

function deepMerge(target, source) {
  const output = { ...target };
  if (!source || typeof source !== 'object') return output;
  for (const key of Object.keys(source)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    if (
      source[key] &&
      typeof source[key] === 'object' &&
      !Array.isArray(source[key]) &&
      target[key] &&
      typeof target[key] === 'object' &&
      !Array.isArray(target[key])
    ) {
      output[key] = deepMerge(target[key], source[key]);
    } else {
      output[key] = source[key];
    }
  }
  return output;
}

function clampNum(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function getOrCreateEncryptionKey() {
  ensureDataDir();
  if (fs.existsSync(KEY_PATH)) {
    const raw = fs.readFileSync(KEY_PATH, 'utf8').trim();
    const buf = Buffer.from(raw, 'hex');
    if (buf.length === 32) return buf;
  }
  const key = crypto.randomBytes(32);
  fs.writeFileSync(KEY_PATH, key.toString('hex'), { encoding: 'utf8', mode: 0o600 });
  return key;
}

export function encryptSecretsPayload(obj, keyBuf) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv);
  const plaintext = Buffer.from(JSON.stringify(obj), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    encrypted: true,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: encrypted.toString('base64'),
  };
}

export function decryptSecretsPayload(envelope, keyBuf) {
  const iv = Buffer.from(envelope.iv, 'base64');
  const tag = Buffer.from(envelope.tag, 'base64');
  const ciphertext = Buffer.from(envelope.data, 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv);
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return JSON.parse(decrypted.toString('utf8'));
}

class ConfigStore {
  constructor() {
    ensureDataDir();
    this.config = this._loadJson(CONFIG_PATH, DEFAULT_CONFIG);
    this.config = deepMerge(DEFAULT_CONFIG, this.config);
    this._sanitizeConfigInPlace();

    this.secrets = this._loadSecrets();
    this._syncLoggerRedaction();

    this.history = this._loadJson(HISTORY_PATH, {
      listings: [],
      confirmations: [],
      stats: {
        totalSimulated: 0,
        totalListed: 0,
        totalAutoConfirmed: 0,
        totalManualConfirmed: 0,
        totalHeld: 0,
        estimatedRevenueUsd: 0,
      },
    });
  }

  _syncLoggerRedaction() {
    logger.setRedactedValues([
      this.secrets.password,
      this.secrets.sharedSecret,
      this.secrets.identitySecret,
      this.secrets.refreshToken,
    ]);
  }

  _loadJson(filePath, fallback) {
    try {
      if (fs.existsSync(filePath)) {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
      }
    } catch (err) {
      console.error(`Failed to parse ${path.basename(filePath)}, using defaults:`, err.message);
    }
    return structuredClone(fallback);
  }

  _saveJson(filePath, data, restricted = false) {
    ensureDataDir();
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), {
      encoding: 'utf8',
      mode: restricted ? 0o600 : 0o644,
    });
    fs.renameSync(tmp, filePath);
  }

  _loadSecrets() {
    if (!fs.existsSync(SECRETS_PATH)) {
      return structuredClone(EMPTY_SECRETS);
    }
    try {
      const raw = JSON.parse(fs.readFileSync(SECRETS_PATH, 'utf8'));
      if (raw && raw.encrypted && raw.alg === 'aes-256-gcm') {
        const key = getOrCreateEncryptionKey();
        return { ...EMPTY_SECRETS, ...decryptSecretsPayload(raw, key) };
      }
      // Transparently upgrade any legacy plaintext secrets.json to encrypted-at-rest
      const migrated = { ...EMPTY_SECRETS, ...raw };
      this._saveSecrets(migrated);
      return migrated;
    } catch (err) {
      console.error('Could not read secrets.json, starting with empty credentials:', err.message);
      return structuredClone(EMPTY_SECRETS);
    }
  }

  _saveSecrets(secretsObj) {
    const key = getOrCreateEncryptionKey();
    const envelope = encryptSecretsPayload(secretsObj, key);
    this._saveJson(SECRETS_PATH, envelope, true);
  }

  _sanitizeConfigInPlace() {
    const g = this.config.general;
    const info = getCurrencyInfo(g.currency || 1);
    g.currency = info.id;
    g.currencyCode = info.code;
    g.currencySymbol = info.symbol;
    g.currencyDecimals = info.decimals;
    g.currencySuffix = info.suffix;
    g.dryRun = Boolean(g.dryRun);
    g.demoMode = Boolean(g.demoMode);
    g.autoScheduleEnabled = Boolean(g.autoScheduleEnabled);
    g.scheduleIntervalMinutes = clampNum(g.scheduleIntervalMinutes, 5, 1440, 30);
    g.maxListingsPerRun = Math.round(clampNum(g.maxListingsPerRun, 1, 200, 25));
    g.listingDelayMs = Math.round(clampNum(g.listingDelayMs, 500, 60000, 2500));
    g.priceLookupDelayMs = Math.round(clampNum(g.priceLookupDelayMs, 1000, 60000, 3200));
    g.priceCacheTtlMinutes = clampNum(g.priceCacheTtlMinutes, 1, 1440, 30);

    const c = this.config.confirmation;
    c.autoConfirmEnabled = Boolean(c.autoConfirmEnabled);
    c.autoConfirmMaxUsd = clampNum(c.autoConfirmMaxUsd, 0.01, 100000, 1.0);
    c.confirmPollIntervalSeconds = Math.round(clampNum(c.confirmPollIntervalSeconds, 10, 600, 20));
    c.allowAutoConfirmTrades = false; // Always hold non-market trades for safety

    const p = this.config.pricing;
    p.lookbackDays = Math.round(clampNum(p.lookbackDays, 1, 90, 7));
    p.minBuyerPriceUsd = clampNum(p.minBuyerPriceUsd, 0.01, 10000, 0.03);
    p.maxAutoSellPriceUsd = clampNum(p.maxAutoSellPriceUsd, 0.05, 100000, 15.0);
    p.undercutCents = Math.round(clampNum(p.undercutCents, 1, 500, 1));
  }

  ensurePluginDefaults(plugins) {
    let changed = false;
    for (const plugin of plugins) {
      if (!this.config.plugins[plugin.id]) {
        this.config.plugins[plugin.id] = structuredClone(plugin.defaultConfig);
        changed = true;
      } else {
        this.config.plugins[plugin.id] = deepMerge(
          plugin.defaultConfig,
          this.config.plugins[plugin.id]
        );
      }
    }
    if (changed || !fs.existsSync(CONFIG_PATH)) {
      this._saveJson(CONFIG_PATH, this.config);
    }
  }

  getConfig() {
    return this.config;
  }

  updateConfig(patch) {
    this.config = deepMerge(this.config, patch);
    this._sanitizeConfigInPlace();
    this._saveJson(CONFIG_PATH, this.config);
    return this.config;
  }

  /**
   * Apply automatically detected Steam wallet currency to config.
   * Returns true if the currency actually changed.
   */
  applyDetectedCurrency(currencyId) {
    const info = getCurrencyInfo(currencyId);
    const prevId = this.config.general.currency;
    const changed = prevId !== info.id || !this.config.general.currencyAutoDetected;

    this.config.general.currency = info.id;
    this.config.general.currencyCode = info.code;
    this.config.general.currencySymbol = info.symbol;
    this.config.general.currencyDecimals = info.decimals;
    this.config.general.currencySuffix = info.suffix;
    this.config.general.currencyAutoDetected = true;

    if (changed) {
      this._saveJson(CONFIG_PATH, this.config);
    }
    return prevId !== info.id;
  }

  updatePluginConfig(pluginId, pluginConfig) {
    this.config.plugins[pluginId] = {
      ...(this.config.plugins[pluginId] || {}),
      ...pluginConfig,
    };
    this._saveJson(CONFIG_PATH, this.config);
    return this.config.plugins[pluginId];
  }

  getSecrets() {
    return this.secrets;
  }

  getSafeAccountInfo() {
    return {
      username: this.secrets.username || '',
      hasPassword: Boolean(this.secrets.password),
      hasSharedSecret: Boolean(this.secrets.sharedSecret),
      hasIdentitySecret: Boolean(this.secrets.identitySecret),
      hasRefreshToken: Boolean(this.secrets.refreshToken),
      deviceId: this.secrets.deviceId || '',
      steamId: this.secrets.steamId || '',
      encryptedAtRest: true,
    };
  }

  updateSecrets(patch) {
    const allowed = [
      'username',
      'password',
      'sharedSecret',
      'identitySecret',
      'deviceId',
      'steamId',
      'refreshToken',
    ];
    for (const key of allowed) {
      if (patch[key] !== undefined && patch[key] !== null) {
        if (typeof patch[key] === 'string' && patch[key] === '••••••••') continue;
        this.secrets[key] = String(patch[key]);
      }
    }
    this._saveSecrets(this.secrets);
    this._syncLoggerRedaction();
    return this.getSafeAccountInfo();
  }

  importMaFile(maFileJson) {
    const parsed = typeof maFileJson === 'string' ? JSON.parse(maFileJson) : maFileJson;
    if (!parsed.shared_secret && !parsed.identity_secret) {
      throw new Error('Invalid .maFile: missing shared_secret and identity_secret');
    }

    const updates = {};
    if (parsed.account_name) updates.username = parsed.account_name;
    if (parsed.shared_secret) updates.sharedSecret = parsed.shared_secret;
    if (parsed.identity_secret) updates.identitySecret = parsed.identity_secret;
    if (parsed.device_id) updates.deviceId = parsed.device_id;
    if (parsed.Session?.SteamID) updates.steamId = String(parsed.Session.SteamID);

    return this.updateSecrets(updates);
  }

  clearSecrets() {
    this.secrets = structuredClone(EMPTY_SECRETS);
    this._saveSecrets(this.secrets);
    this._syncLoggerRedaction();
    return this.getSafeAccountInfo();
  }

  getHistory() {
    return this.history;
  }

  recordListing(entry) {
    const record = {
      id: `lst-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: new Date().toISOString(),
      ...entry,
    };
    this.history.listings.unshift(record);
    if (this.history.listings.length > 500) {
      this.history.listings.length = 500;
    }

    if (record.dryRun) {
      this.history.stats.totalSimulated += 1;
    } else if (record.status === 'listed' || record.status === 'pending_confirmation') {
      this.history.stats.totalListed += 1;
      this.history.stats.estimatedRevenueUsd = Number(
        (this.history.stats.estimatedRevenueUsd + (record.sellerReceivesUsd || 0)).toFixed(2)
      );
    }

    this._saveJson(HISTORY_PATH, this.history);
    return record;
  }

  recordConfirmation(entry) {
    const record = {
      id: `cnf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: new Date().toISOString(),
      ...entry,
    };
    this.history.confirmations.unshift(record);
    if (this.history.confirmations.length > 500) {
      this.history.confirmations.length = 500;
    }

    if (record.action === 'auto_confirmed') {
      this.history.stats.totalAutoConfirmed += 1;
    } else if (record.action === 'manual_confirmed') {
      this.history.stats.totalManualConfirmed += 1;
    } else if (record.action === 'held') {
      this.history.stats.totalHeld += 1;
    }

    this._saveJson(HISTORY_PATH, this.history);
    return record;
  }

  clearHistory() {
    this.history = {
      listings: [],
      confirmations: [],
      stats: {
        totalSimulated: 0,
        totalListed: 0,
        totalAutoConfirmed: 0,
        totalManualConfirmed: 0,
        totalHeld: 0,
        estimatedRevenueUsd: 0,
      },
    };
    this._saveJson(HISTORY_PATH, this.history);
    return this.history;
  }
}

export const configStore = new ConfigStore();
