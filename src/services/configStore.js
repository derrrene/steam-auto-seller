import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = path.resolve(__dirname, '../../data');

const CONFIG_PATH = path.join(DATA_DIR, 'config.json');
const SECRETS_PATH = path.join(DATA_DIR, 'secrets.json');
const HISTORY_PATH = path.join(DATA_DIR, 'history.json');

export const DEFAULT_CONFIG = {
  general: {
    dryRun: true, // Always start in safe Dry-Run mode!
    demoMode: false,
    currency: 1, // 1 = USD
    currencySymbol: '$',
    currencyCode: 'USD',
    autoScheduleEnabled: false,
    scheduleIntervalMinutes: 30,
    maxListingsPerRun: 25,
    listingDelayMs: 2500, // Gentle delay between Steam Market listing requests
    priceLookupDelayMs: 3200, // Steam rate-limits price requests aggressively
    priceCacheTtlMinutes: 30,
  },
  confirmation: {
    autoConfirmEnabled: true,
    autoConfirmMaxUsd: 1.0, // Auto-confirm market listings <= $1.00; hold anything above!
    confirmPollIntervalSeconds: 20,
    allowAutoConfirmTrades: false, // Market listings only by default; trades always held
  },
  pricing: {
    defaultStrategy: 'week_max', // week_max | week_avg | week_median | lowest_undercut | lowest_match
    lookbackDays: 7,
    trimOutliers: false, // Optional: ignore top 5% single-sale spikes when using week_max
    undercutCents: 1,
    minBuyerPriceUsd: 0.03,
    maxAutoSellPriceUsd: 15.0, // Safety guard: skip auto-selling items priced above this
  },
  plugins: {}, // Populated dynamically from registered plugins' defaults
};

function ensureDataDir() {
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
}

function deepMerge(target, source) {
  const output = { ...target };
  if (!source || typeof source !== 'object') return output;
  for (const key of Object.keys(source)) {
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

class ConfigStore {
  constructor() {
    ensureDataDir();
    this.config = this._loadJson(CONFIG_PATH, DEFAULT_CONFIG);
    this.config = deepMerge(DEFAULT_CONFIG, this.config);
    this.secrets = this._loadJson(SECRETS_PATH, {
      username: '',
      password: '',
      sharedSecret: '',
      identitySecret: '',
      deviceId: '',
      steamId: '',
      refreshToken: '',
    });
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

  _loadJson(filePath, fallback) {
    try {
      if (fs.existsSync(filePath)) {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
      }
    } catch (err) {
      console.error(`Failed to parse ${filePath}, using defaults:`, err.message);
    }
    return structuredClone(fallback);
  }

  _saveJson(filePath, data) {
    ensureDataDir();
    const tmp = `${filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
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
    this._saveJson(CONFIG_PATH, this.config);
    return this.config;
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
        // Ignore placeholder mask strings if UI sends them
        if (typeof patch[key] === 'string' && patch[key] === '••••••••') continue;
        this.secrets[key] = patch[key];
      }
    }
    this._saveJson(SECRETS_PATH, this.secrets);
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
    this.secrets = {
      username: '',
      password: '',
      sharedSecret: '',
      identitySecret: '',
      deviceId: '',
      steamId: '',
      refreshToken: '',
    };
    this._saveJson(SECRETS_PATH, this.secrets);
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
