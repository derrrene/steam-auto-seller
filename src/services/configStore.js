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
    dryRun: true,
    demoMode: false,
    autoSellEnabled: true,
    currency: 1,
    currencySymbol: '$',
    currencyCode: 'USD',
    currencyDecimals: 2,
    currencySuffix: false,
    currencyAutoDetected: false,
    autoScheduleEnabled: false,
    scheduleIntervalMinutes: 30,
    maxListingsPerRun: 25,
    listingDelayMs: 2500,
    priceLookupDelayMs: 3200,
    priceCacheTtlMinutes: 30,
  },
  confirmation: {
    autoConfirmEnabled: true,
    autoConfirmMaxUsd: 1.0,
    confirmPollIntervalSeconds: 20,
    allowAutoConfirmTrades: false,
  },
  pricing: {
    defaultStrategy: 'week_max',
    lookbackDays: 7,
    trimOutliers: false,
    undercutCents: 1,
    minBuyerPriceUsd: 0.03,
    maxAutoSellPriceUsd: 15.0,
  },
  plugins: {},
  disabledPlugins: [],
  timedSells: [],
  timedSellDefaults: null,
};

const EMPTY_ACCOUNT_FIELDS = {
  label: 'Account 1',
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

export function normalizeTimedSellJob(raw = {}) {
  const id =
    typeof raw.id === 'string' && /^[a-z0-9_-]{3,40}$/i.test(raw.id)
      ? raw.id
      : `job-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

  let sellTime = '11:00';
  if (typeof raw.sellTime === 'string' && /^\d{1,2}:\d{2}$/.test(raw.sellTime.trim())) {
    const [hh, mm] = raw.sellTime.trim().split(':').map(Number);
    if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
      sellTime = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
    }
  }

  const allowedFreq = new Set(['daily', 'weekdays', 'weekends', 'once']);
  const frequency = allowedFreq.has(raw.frequency) ? raw.frequency : 'daily';

  const allowedShutdown = new Set(['auto_started_only', 'always', 'never']);
  const shutdownMode = allowedShutdown.has(raw.shutdownMode)
    ? raw.shutdownMode
    : raw.autoShutdownAfter === false
    ? 'never'
    : 'auto_started_only';

  const targetItemName = String(raw.targetItemName || '').trim().slice(0, 120);
  const mode =
    raw.mode === 'specific_item' || (raw.mode !== 'plugin_rules' && targetItemName.length > 0)
      ? 'specific_item'
      : 'plugin_rules';
  const pricingMode =
    raw.pricingMode === 'fixed' || (mode === 'specific_item' && raw.pricingMode !== 'auto')
      ? 'fixed'
      : 'auto';
  const fixedPriceUsd = Number(clampNum(raw.fixedPriceUsd, 0.03, 10000, 0.03).toFixed(2));
  const keepAtLeast = Math.round(clampNum(raw.keepAtLeast, 0, 1000000, 0));

  return {
    id,
    name: String(raw.name || 'Timed Sell Job').trim().slice(0, 80) || 'Timed Sell Job',
    enabled: raw.enabled !== false,
    mode, // 'plugin_rules' | 'specific_item'
    accountId: String(raw.accountId || 'active'), // 'active' | 'all' | specific acc-id
    pluginId: String(raw.pluginId || 'banana'), // 'all' | 'banana' | 'cs2' | 'steam-items' | ...
    targetItemName,
    pricingMode, // 'auto' | 'fixed'
    fixedPriceUsd,
    keepAtLeast,
    maxItems: Math.round(clampNum(raw.maxItems, 1, 100000, 100)),
    sellTime,
    warmupMinutes: Math.round(clampNum(raw.warmupMinutes, 0, 60, 5)),
    frequency,
    autoStartWithWindowsTask: raw.autoStartWithWindowsTask !== false,
    shutdownMode,
    waitConfirmSeconds: Math.round(clampNum(raw.waitConfirmSeconds, 0, 180, 15)),
    lastRunAt: raw.lastRunAt || null,
    lastRunStatus: raw.lastRunStatus || null,
    lastRunSummary: raw.lastRunSummary || null,
  };
}

class ConfigStore {
  constructor() {
    ensureDataDir();
    this.config = this._loadJson(CONFIG_PATH, DEFAULT_CONFIG);
    this.config = deepMerge(DEFAULT_CONFIG, this.config);
    this._sanitizeConfigInPlace();

    this.vault = this._loadVault();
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
    const sensitive = [];
    for (const acc of this.vault.accounts) {
      if (acc.password) sensitive.push(acc.password);
      if (acc.sharedSecret) sensitive.push(acc.sharedSecret);
      if (acc.identitySecret) sensitive.push(acc.identitySecret);
      if (acc.refreshToken) sensitive.push(acc.refreshToken);
    }
    logger.setRedactedValues(sensitive);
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

  _makeEmptyVault() {
    return {
      version: 2,
      activeAccountId: null,
      accounts: [],
    };
  }

  _normalizeVault(raw) {
    // Already v2 multi-account vault
    if (raw && Array.isArray(raw.accounts)) {
      const accounts = raw.accounts.map((acc, idx) => ({
        id: acc.id || `acc-${idx + 1}`,
        ...EMPTY_ACCOUNT_FIELDS,
        ...acc,
        label: String(acc.label || acc.username || `Account ${idx + 1}`).trim(),
      }));
      let activeAccountId = raw.activeAccountId || null;
      if (accounts.length > 0 && !accounts.some((a) => a.id === activeAccountId)) {
        activeAccountId = accounts[0].id;
      }
      return { version: 2, activeAccountId, accounts };
    }

    // Legacy v1 single-account secrets object -> migrate cleanly to v2
    if (raw && typeof raw === 'object') {
      const hasAnyData = Boolean(
        raw.username || raw.password || raw.sharedSecret || raw.identitySecret || raw.refreshToken
      );
      if (!hasAnyData) {
        return this._makeEmptyVault();
      }
      const migratedAcc = {
        id: 'acc-1',
        ...EMPTY_ACCOUNT_FIELDS,
        ...raw,
        label: String(raw.label || raw.username || 'Main Account').trim(),
      };
      return {
        version: 2,
        activeAccountId: migratedAcc.id,
        accounts: [migratedAcc],
      };
    }

    return this._makeEmptyVault();
  }

  _loadVault() {
    if (!fs.existsSync(SECRETS_PATH)) {
      return this._makeEmptyVault();
    }
    try {
      const raw = JSON.parse(fs.readFileSync(SECRETS_PATH, 'utf8'));
      let payload;
      let needsSave = false;

      if (raw && raw.encrypted && raw.alg === 'aes-256-gcm') {
        const key = getOrCreateEncryptionKey();
        payload = decryptSecretsPayload(raw, key);
      } else {
        payload = raw;
        needsSave = true;
      }

      const wasLegacy = !Array.isArray(payload?.accounts);
      const vault = this._normalizeVault(payload);
      if (needsSave || wasLegacy) {
        this._saveVault(vault);
      }
      return vault;
    } catch (err) {
      console.error('Could not read secrets.json, starting with empty vault:', err.message);
      return this._makeEmptyVault();
    }
  }

  _saveVault(vaultObj = this.vault) {
    const key = getOrCreateEncryptionKey();
    const envelope = encryptSecretsPayload(vaultObj, key);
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
    g.autoSellEnabled = g.autoSellEnabled !== false;
    g.autoScheduleEnabled = Boolean(g.autoScheduleEnabled);
    g.scheduleIntervalMinutes = clampNum(g.scheduleIntervalMinutes, 5, 1440, 30);
    g.maxListingsPerRun = Math.round(clampNum(g.maxListingsPerRun, 1, 1000, 25));
    g.listingDelayMs = Math.round(clampNum(g.listingDelayMs, 500, 60000, 2500));
    g.priceLookupDelayMs = Math.round(clampNum(g.priceLookupDelayMs, 1000, 60000, 3200));
    g.priceCacheTtlMinutes = clampNum(g.priceCacheTtlMinutes, 1, 1440, 30);

    const c = this.config.confirmation;
    c.autoConfirmEnabled = Boolean(c.autoConfirmEnabled);
    c.autoConfirmMaxUsd = clampNum(c.autoConfirmMaxUsd, 0.01, 100000, 1.0);
    c.confirmPollIntervalSeconds = Math.round(clampNum(c.confirmPollIntervalSeconds, 10, 600, 20));
    c.allowAutoConfirmTrades = false;

    const p = this.config.pricing;
    p.lookbackDays = Math.round(clampNum(p.lookbackDays, 1, 90, 7));
    p.minBuyerPriceUsd = clampNum(p.minBuyerPriceUsd, 0.01, 10000, 0.03);
    p.maxAutoSellPriceUsd = clampNum(p.maxAutoSellPriceUsd, 0.05, 100000, 15.0);
    p.undercutCents = Math.round(clampNum(p.undercutCents, 1, 500, 1));

    if (!Array.isArray(this.config.disabledPlugins)) {
      this.config.disabledPlugins = [];
    } else {
      this.config.disabledPlugins = Array.from(
        new Set(this.config.disabledPlugins.map((id) => String(id).trim()).filter(Boolean))
      );
    }

    if (!Array.isArray(this.config.timedSells)) {
      this.config.timedSells = [];
    } else {
      this.config.timedSells = this.config.timedSells.map((j) => normalizeTimedSellJob(j));
    }
  }

  ensurePluginDefaults(plugins) {
    let changed = false;
    const disabledSet = new Set(this.config.disabledPlugins || []);

    for (const plugin of plugins) {
      const existing = this.config.plugins[plugin.id];
      const wasExplicitlyDisabled = existing?.enabled === false || disabledSet.has(plugin.id);

      if (!existing) {
        this.config.plugins[plugin.id] = structuredClone(plugin.defaultConfig);
        changed = true;
      } else {
        this.config.plugins[plugin.id] = deepMerge(plugin.defaultConfig, existing);
      }

      // Guarantee disabled plugins NEVER get re-enabled by defaults or updates
      if (wasExplicitlyDisabled) {
        this.config.plugins[plugin.id].enabled = false;
        disabledSet.add(plugin.id);
      }
    }

    const nextDisabled = Array.from(disabledSet);
    if (JSON.stringify(nextDisabled) !== JSON.stringify(this.config.disabledPlugins)) {
      this.config.disabledPlugins = nextDisabled;
      changed = true;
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
    const merged = {
      ...(this.config.plugins[pluginId] || {}),
      ...pluginConfig,
    };
    this.config.plugins[pluginId] = merged;

    const disabledSet = new Set(this.config.disabledPlugins || []);
    if (merged.enabled === false) {
      disabledSet.add(pluginId);
    } else if (merged.enabled === true) {
      disabledSet.delete(pluginId);
    }
    this.config.disabledPlugins = Array.from(disabledSet);

    this._saveJson(CONFIG_PATH, this.config);
    return this.config.plugins[pluginId];
  }

  // --- Timed Sell Jobs CRUD ---
  getTimedSells() {
    return this.config.timedSells || [];
  }

  getTimedSellById(jobId) {
    return (this.config.timedSells || []).find((j) => j.id === jobId) || null;
  }

  upsertTimedSell(rawJob) {
    const normalized = normalizeTimedSellJob(rawJob);
    const idx = this.config.timedSells.findIndex((j) => j.id === normalized.id);
    if (idx >= 0) {
      // Preserve lastRun metadata if editing settings
      const existing = this.config.timedSells[idx];
      this.config.timedSells[idx] = {
        ...normalized,
        lastRunAt: existing.lastRunAt,
        lastRunStatus: existing.lastRunStatus,
        lastRunSummary: existing.lastRunSummary,
      };
    } else {
      this.config.timedSells.push(normalized);
    }
    // Remember last-used Timed Sell settings as defaults (intentionally omitting name & targetItemName)
    this.config.timedSellDefaults = {
      mode: normalized.mode,
      accountId: normalized.accountId,
      pluginId: normalized.pluginId,
      pricingMode: normalized.pricingMode,
      fixedPriceUsd: normalized.fixedPriceUsd,
      keepAtLeast: normalized.keepAtLeast,
      maxItems: normalized.maxItems,
      frequency: normalized.frequency,
      sellTime: normalized.sellTime,
      warmupMinutes: normalized.warmupMinutes,
      shutdownMode: normalized.shutdownMode,
      autoStartWithWindowsTask: normalized.autoStartWithWindowsTask,
      enabled: normalized.enabled,
    };

    this._saveJson(CONFIG_PATH, this.config);
    return this.getTimedSellById(normalized.id);
  }

  updateTimedSellRunState(jobId, { lastRunAt, lastRunStatus, lastRunSummary, enabled }) {
    const job = this.getTimedSellById(jobId);
    if (!job) return null;
    if (lastRunAt !== undefined) job.lastRunAt = lastRunAt;
    if (lastRunStatus !== undefined) job.lastRunStatus = lastRunStatus;
    if (lastRunSummary !== undefined) job.lastRunSummary = lastRunSummary;
    if (enabled !== undefined) job.enabled = Boolean(enabled);
    this._saveJson(CONFIG_PATH, this.config);
    return job;
  }

  deleteTimedSell(jobId) {
    const before = this.config.timedSells.length;
    this.config.timedSells = this.config.timedSells.filter((j) => j.id !== jobId);
    if (this.config.timedSells.length !== before) {
      this._saveJson(CONFIG_PATH, this.config);
      return true;
    }
    return false;
  }

  // --- Multi-Account Encrypted Vault ---
  _toSafeAccount(acc) {
    if (!acc) {
      return {
        id: null,
        label: '',
        username: '',
        hasPassword: false,
        hasSharedSecret: false,
        hasIdentitySecret: false,
        hasRefreshToken: false,
        deviceId: '',
        steamId: '',
        encryptedAtRest: true,
      };
    }
    return {
      id: acc.id,
      label: acc.label || acc.username || 'Steam Account',
      username: acc.username || '',
      hasPassword: Boolean(acc.password),
      hasSharedSecret: Boolean(acc.sharedSecret),
      hasIdentitySecret: Boolean(acc.identitySecret),
      hasRefreshToken: Boolean(acc.refreshToken),
      deviceId: acc.deviceId || '',
      steamId: acc.steamId || '',
      encryptedAtRest: true,
    };
  }

  getActiveAccountId() {
    return this.vault.activeAccountId;
  }

  getAccountRaw(accountId = null) {
    const targetId = accountId || this.vault.activeAccountId;
    if (!targetId) return null;
    return this.vault.accounts.find((a) => a.id === targetId) || null;
  }

  getAllAccountsRaw() {
    return this.vault.accounts;
  }

  getAllSafeAccounts() {
    return {
      activeAccountId: this.vault.activeAccountId,
      accounts: this.vault.accounts.map((a) => this._toSafeAccount(a)),
    };
  }

  getSecrets(accountId = null) {
    const acc = this.getAccountRaw(accountId);
    if (!acc) return { id: null, ...EMPTY_ACCOUNT_FIELDS };
    return acc;
  }

  getSafeAccountInfo(accountId = null) {
    return this._toSafeAccount(this.getAccountRaw(accountId));
  }

  setActiveAccount(accountId) {
    const found = this.vault.accounts.find((a) => a.id === accountId);
    if (!found) {
      throw new Error(`Account "${accountId}" not found.`);
    }
    this.vault.activeAccountId = found.id;
    this._saveVault();
    return this.getAllSafeAccounts();
  }

  addAccount(data = {}, { setActive = true } = {}) {
    const id = `acc-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`;
    const acc = {
      id,
      ...EMPTY_ACCOUNT_FIELDS,
      label: String(data.label || data.username || `Account ${this.vault.accounts.length + 1}`).trim(),
    };

    const fields = ['username', 'password', 'sharedSecret', 'identitySecret', 'deviceId', 'steamId', 'refreshToken'];
    for (const k of fields) {
      if (data[k] !== undefined && data[k] !== null && data[k] !== '••••••••') {
        acc[k] = String(data[k]);
      }
    }

    this.vault.accounts.push(acc);
    if (setActive || !this.vault.activeAccountId) {
      this.vault.activeAccountId = acc.id;
    }
    this._saveVault();
    this._syncLoggerRedaction();
    return this._toSafeAccount(acc);
  }

  updateAccount(accountId, patch = {}) {
    const acc = this.vault.accounts.find((a) => a.id === accountId);
    if (!acc) {
      throw new Error(`Account "${accountId}" not found.`);
    }

    const prevUsername = String(acc.username || '').trim().toLowerCase();
    const prevPassword = String(acc.password || '');

    const allowed = [
      'label',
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
        acc[key] = String(patch[key]);
      }
    }

    const nextUsername = String(acc.username || '').trim().toLowerCase();
    const nextPassword = String(acc.password || '');
    const usernameChanged = patch.username !== undefined && nextUsername !== prevUsername;
    const passwordChanged =
      patch.password !== undefined &&
      patch.password !== '••••••••' &&
      nextPassword !== '' &&
      nextPassword !== prevPassword;

    // Never reuse an old account's refreshToken / steamId after changing username or password!
    if ((usernameChanged || passwordChanged) && patch.refreshToken === undefined) {
      acc.refreshToken = '';
      if (usernameChanged && patch.steamId === undefined) {
        acc.steamId = '';
      }
      logger.info(
        'account',
        `Cleared cached Steam session token for "${acc.label || acc.username}" because login credentials changed.`
      );
    }

    if (!acc.label && acc.username) {
      acc.label = acc.username;
    }
    this._saveVault();
    this._syncLoggerRedaction();
    return this._toSafeAccount(acc);
  }

  /**
   * Backward-compatible helper: updates the active account (or creates one if vault is empty).
   */
  updateSecrets(patch = {}, accountId = null) {
    const target = this.getAccountRaw(accountId);
    if (!target) {
      return this.addAccount(patch, { setActive: true });
    }
    return this.updateAccount(target.id, patch);
  }

  deleteAccount(accountId) {
    const idx = this.vault.accounts.findIndex((a) => a.id === accountId);
    if (idx === -1) {
      throw new Error(`Account "${accountId}" not found.`);
    }
    this.vault.accounts.splice(idx, 1);
    if (this.vault.activeAccountId === accountId) {
      this.vault.activeAccountId = this.vault.accounts[0]?.id || null;
    }
    this._saveVault();
    this._syncLoggerRedaction();
    return this.getAllSafeAccounts();
  }

  importMaFile(maFileJson, { accountId = null, createNew = false, label = '' } = {}) {
    const parsed = typeof maFileJson === 'string' ? JSON.parse(maFileJson) : maFileJson;
    if (!parsed.shared_secret && !parsed.identity_secret) {
      throw new Error('Invalid .maFile: missing shared_secret and identity_secret');
    }

    const updates = {};
    if (label) updates.label = label;
    if (parsed.account_name) {
      updates.username = parsed.account_name;
      if (!updates.label) updates.label = parsed.account_name;
    }
    if (parsed.shared_secret) updates.sharedSecret = parsed.shared_secret;
    if (parsed.identity_secret) updates.identitySecret = parsed.identity_secret;
    if (parsed.device_id) updates.deviceId = parsed.device_id;
    if (parsed.Session?.SteamID) updates.steamId = String(parsed.Session.SteamID);

    if (accountId) {
      return this.updateAccount(accountId, updates);
    }

    if (!createNew) {
      // Match existing account by username or SteamID if present
      const existing = this.vault.accounts.find(
        (a) =>
          (updates.username && a.username.toLowerCase() === updates.username.toLowerCase()) ||
          (updates.steamId && a.steamId === updates.steamId)
      );
      if (existing) {
        this.vault.activeAccountId = existing.id;
        return this.updateAccount(existing.id, updates);
      }
      // Or fill active account if it has no username yet
      const active = this.getAccountRaw();
      if (active && !active.username && !active.sharedSecret) {
        return this.updateAccount(active.id, updates);
      }
    }

    return this.addAccount(updates, { setActive: true });
  }

  clearSecrets(accountId = null) {
    if (accountId) {
      return this.deleteAccount(accountId);
    }
    this.vault = this._makeEmptyVault();
    this._saveVault();
    this._syncLoggerRedaction();
    return this.getAllSafeAccounts();
  }

  // --- History ---
  getHistory() {
    return this.history;
  }

  recordListing(entry) {
    const active = this.getAccountRaw();
    const record = {
      id: `lst-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: new Date().toISOString(),
      accountId: entry.accountId || active?.id || null,
      accountLabel: entry.accountLabel || active?.label || active?.username || '',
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
    const active = this.getAccountRaw();
    const record = {
      id: `cnf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      timestamp: new Date().toISOString(),
      accountId: entry.accountId || active?.id || null,
      accountLabel: entry.accountLabel || active?.label || active?.username || '',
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
