import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getCurrencyInfo } from '../utils/currencies.js';
import { logger } from './logger.js';
import {
  buildTotpOtpAuthUri,
  generateRecoveryCodes,
  generateSixDigitTransferCode,
  generateTotpSecretBase32,
  getMachineFingerprint,
  hashRecoveryCode,
  osAuthService as defaultOsAuthService,
  verifyTotpCode,
} from './osAuthService.js';
import { runnerTokenStore as defaultRunnerTokenStore } from './runnerTokenStore.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const DATA_DIR = path.resolve(__dirname, '../../data');

const VAULT_AAD = 'sas-vault-v3';
const VAULT_SLOT_AAD = 'sas-vault-v3-slot-passphrase';
const TRANSFER_AAD = 'sas-transfer-v1';
const DEFAULT_SCRYPT_PARAMS = Object.freeze({
  alg: 'scrypt',
  N: 131072,
  r: 8,
  p: 1,
  maxmem: 268435456,
});
const BRUTE_FORCE_BACKOFF_MS = [0, 0, 0, 2000, 5000, 15000, 30000];
const STEP_UP_TTL_MS = 60_000;
const MIN_PASSPHRASE_LENGTH = 8;
const MAX_PASSPHRASE_LENGTH = 512;

const ALLOWED_TOP_LEVEL_CONFIG_KEYS = new Set([
  'general',
  'confirmation',
  'pricing',
  'cluster',
  'plugins',
  'disabledPlugins',
  'timedSells',
  'timedSellDefaults',
]);

const ALLOWED_STRATEGIES = new Set([
  'week_max',
  'week_median',
  'week_avg',
  'lowest_match',
  'lowest_undercut',
  'undercut_lowest',
]);

const ALLOWED_UNATTENDED_MODES = new Set(['none', 'list_only', 'list_and_confirm']);

const hardenedDirs = new Set();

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
    vaultAutoLockMinutes: 15,
    osUnlockEnabled: true,
  },
  confirmation: {
    autoConfirmEnabled: true,
    autoConfirmMaxUsd: 1.0,
    confirmPollIntervalSeconds: 20,
    allowAutoConfirmTrades: false,
    onlyAutoConfirmOwnListings: true,
  },
  pricing: {
    defaultStrategy: 'week_max',
    lookbackDays: 7,
    trimOutliers: false,
    undercutCents: 1,
    minBuyerPriceUsd: 0.03,
    maxAutoSellPriceUsd: 15.0,
  },
  cluster: {
    enabled: true,
    nodeId: '',
    nodeName: '',
    priority: 100,
    roleMode: 'auto',
    udpPort: 34567,
    failoverTimeoutSec: 20,
    peerIps: [],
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
  mobileRefreshToken: '',
  revocationCode: '',
  serialNumber: '',
  tokenGid: '',
  secret1: '',
  uri: '',
  serverTime: '',
  fullyEnrolled: false,
  sdaManaged: false,
  enrolledAt: null,
  enrollmentState: null,
  archivedAuthenticators: [],
};

const ACCOUNT_STRING_FIELDS = [
  'label',
  'username',
  'password',
  'sharedSecret',
  'identitySecret',
  'deviceId',
  'steamId',
  'refreshToken',
  'mobileRefreshToken',
  'revocationCode',
  'serialNumber',
  'tokenGid',
  'secret1',
  'uri',
  'serverTime',
];

function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function stripControlChars(str) {
  return String(str ?? '').replace(/[\r\n\x00-\x1f\x7f]/g, '');
}

function sleepSyncMs(ms) {
  const buf = new SharedArrayBuffer(4);
  const view = new Int32Array(buf);
  Atomics.wait(view, 0, 0, ms);
}

function isPowerOfTwo(n) {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

function hardenDataDirPermissions(dataDir, forceWindowsAcl = false) {
  if (!fs.existsSync(dataDir)) return;
  if (process.platform !== 'win32') {
    try {
      fs.chmodSync(dataDir, 0o700);
    } catch {
      // Ignore on filesystems without POSIX permissions
    }
    hardenedDirs.add(dataDir);
    return;
  }

  if (!forceWindowsAcl && hardenedDirs.has(dataDir)) return;
  hardenedDirs.add(dataDir);
  try {
    const user = process.env.USERNAME || os.userInfo().username;
    if (!user) return;
    const child = execFile(
      'icacls',
      [dataDir, '/inheritance:r', '/grant:r', `${user}:(OI)(CI)F`],
      { windowsHide: true, timeout: 10000 },
      () => {}
    );
    child.unref?.();
  } catch {
    // Non-fatal fallback
  }
}

function ensureDataDir(dataDir = DATA_DIR, { applyAcl = false } = {}) {
  const created = !fs.existsSync(dataDir);
  if (created) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  }
  if (created || applyAcl || process.platform !== 'win32') {
    hardenDataDirPermissions(dataDir, created || applyAcl);
  }
}

function shredAndUnlinkFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  try {
    const stat = fs.statSync(filePath);
    if (stat.isFile() && stat.size > 0) {
      const zeros = Buffer.alloc(stat.size, 0);
      const fd = fs.openSync(filePath, 'r+');
      try {
        fs.writeSync(fd, zeros, 0, zeros.length, 0);
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    }
  } catch {
    // Best-effort zero overwrite before unlink
  }
  try {
    fs.unlinkSync(filePath);
  } catch {
    // Ignore if already removed
  }
}

function deepMerge(target, source) {
  const output = isPlainObject(target) ? { ...target } : {};
  if (!isPlainObject(source)) return output;
  for (const key of Object.keys(source)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    const srcVal = source[key];
    const tgtVal = output[key];
    if (isPlainObject(srcVal) && isPlainObject(tgtVal)) {
      output[key] = deepMerge(tgtVal, srcVal);
    } else if (isPlainObject(srcVal)) {
      output[key] = deepMerge({}, srcVal);
    } else if (Array.isArray(srcVal)) {
      output[key] = structuredClone(srcVal);
    } else {
      output[key] = srcVal;
    }
  }
  return output;
}

function clampNum(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function validateBase64Secret(value, fieldName) {
  if (typeof value !== 'string') {
    throw new Error(`Invalid .maFile: ${fieldName} must be a non-empty base64 string.`);
  }
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 256 || !/^[A-Za-z0-9+/]+={0,2}$/.test(trimmed) || trimmed.length % 4 !== 0) {
    throw new Error(`Invalid .maFile: ${fieldName} is not valid base64.`);
  }
  const decoded = Buffer.from(trimmed, 'base64');
  if (decoded.length < 10) {
    throw new Error(`Invalid .maFile: ${fieldName} decoded length is too short.`);
  }
  return trimmed;
}

function makeLockedError(message, code = 'VAULT_LOCKED', statusCode = 423) {
  const err = new Error(message);
  err.code = code;
  err.statusCode = statusCode;
  return err;
}

function deriveScryptKek(passphrase, saltBuf, kdfParams) {
  const N = Number(kdfParams.N);
  const r = Number(kdfParams.r);
  const p = Number(kdfParams.p);
  const maxmem = Number(kdfParams.maxmem || 268435456);
  if (!isPowerOfTwo(N) || N < 16384 || N > 1048576) {
    throw new Error('Unsupported vault scrypt N parameter.');
  }
  if (!Number.isInteger(r) || r < 1 || r > 32) {
    throw new Error('Unsupported vault scrypt r parameter.');
  }
  if (!Number.isInteger(p) || p < 1 || p > 16) {
    throw new Error('Unsupported vault scrypt p parameter.');
  }
  if (!Number.isInteger(maxmem) || maxmem < 32 * 1024 * 1024 || maxmem > 536870912) {
    throw new Error('Unsupported vault scrypt maxmem parameter.');
  }
  return crypto.scryptSync(Buffer.from(passphrase, 'utf8'), saltBuf, 32, { N, r, p, maxmem });
}

function wrapDekWithKek(dekBuf, kekBuf) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', kekBuf, iv, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(VAULT_SLOT_AAD, 'utf8'));
  const wrappedDek = Buffer.concat([cipher.update(dekBuf), cipher.final()]);
  const tag = cipher.getAuthTag();
  return {
    type: 'passphrase',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    wrappedDek: wrappedDek.toString('base64'),
  };
}

function unwrapDekWithKek(slot, kekBuf) {
  if (!isPlainObject(slot) || slot.type !== 'passphrase') {
    throw new Error('Invalid vault key slot.');
  }
  if (typeof slot.iv !== 'string' || typeof slot.tag !== 'string' || typeof slot.wrappedDek !== 'string') {
    throw new Error('Malformed vault key slot fields.');
  }
  const iv = Buffer.from(slot.iv, 'base64');
  const tag = Buffer.from(slot.tag, 'base64');
  const wrappedDek = Buffer.from(slot.wrappedDek, 'base64');
  if (iv.length !== 12 || tag.length !== 16 || wrappedDek.length !== 32) {
    throw new Error('Invalid vault key slot lengths.');
  }
  const decipher = crypto.createDecipheriv('aes-256-gcm', kekBuf, iv, { authTagLength: 16 });
  decipher.setAAD(Buffer.from(VAULT_SLOT_AAD, 'utf8'));
  decipher.setAuthTag(tag);
  const dek = Buffer.concat([decipher.update(wrappedDek), decipher.final()]);
  if (dek.length !== 32) {
    dek.fill(0);
    throw new Error('Unwrapped DEK has invalid length.');
  }
  return dek;
}

function validateVaultV3Envelope(raw) {
  if (!isPlainObject(raw)) return { valid: false, reason: 'Vault file is not a JSON object.' };
  if (raw.version !== 3) return { valid: false, reason: `Unsupported vault version: ${String(raw.version)}` };

  if (!isPlainObject(raw.kdf) || raw.kdf.alg !== 'scrypt' || typeof raw.kdf.salt !== 'string') {
    return { valid: false, reason: 'Vault KDF metadata is missing or unsupported.' };
  }
  const salt = Buffer.from(raw.kdf.salt, 'base64');
  if (salt.length !== 32) {
    return { valid: false, reason: 'Vault KDF salt must be 32 bytes.' };
  }
  if (!isPowerOfTwo(Number(raw.kdf.N)) || Number(raw.kdf.N) < 16384 || Number(raw.kdf.N) > 1048576) {
    return { valid: false, reason: 'Vault KDF N parameter is out of range.' };
  }

  if (!Array.isArray(raw.keySlots) || raw.keySlots.length === 0) {
    return { valid: false, reason: 'Vault has no key slots.' };
  }
  const passSlot = raw.keySlots.find((s) => isPlainObject(s) && s.type === 'passphrase');
  if (!passSlot) {
    return { valid: false, reason: 'Vault is missing a passphrase key slot.' };
  }
  if (
    typeof passSlot.iv !== 'string' ||
    typeof passSlot.tag !== 'string' ||
    typeof passSlot.wrappedDek !== 'string' ||
    Buffer.from(passSlot.iv, 'base64').length !== 12 ||
    Buffer.from(passSlot.tag, 'base64').length !== 16 ||
    Buffer.from(passSlot.wrappedDek, 'base64').length !== 32
  ) {
    return { valid: false, reason: 'Vault passphrase key slot is corrupt.' };
  }

  if (!isPlainObject(raw.cipher) || raw.cipher.alg !== 'aes-256-gcm') {
    return { valid: false, reason: 'Vault cipher block is missing or unsupported.' };
  }
  if (
    typeof raw.cipher.iv !== 'string' ||
    typeof raw.cipher.tag !== 'string' ||
    typeof raw.cipher.data !== 'string' ||
    raw.cipher.aad !== VAULT_AAD ||
    Buffer.from(raw.cipher.iv, 'base64').length !== 12 ||
    Buffer.from(raw.cipher.tag, 'base64').length !== 16
  ) {
    return { valid: false, reason: 'Vault cipher parameters are corrupt.' };
  }

  return { valid: true, reason: null };
}

export function encryptSecretsPayload(obj, keyBuf, aad = null) {
  if (!Buffer.isBuffer(keyBuf) || keyBuf.length !== 32) {
    throw new Error('Encryption key must be a 32-byte Buffer.');
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuf, iv, { authTagLength: 16 });
  if (aad !== null && aad !== undefined && aad !== '') {
    cipher.setAAD(Buffer.isBuffer(aad) ? aad : Buffer.from(String(aad), 'utf8'));
  }
  const plaintext = Buffer.from(JSON.stringify(obj), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  plaintext.fill(0);
  const out = {
    encrypted: true,
    alg: 'aes-256-gcm',
    iv: iv.toString('base64'),
    tag: tag.toString('base64'),
    data: encrypted.toString('base64'),
  };
  if (aad !== null && aad !== undefined && aad !== '') {
    out.aad = Buffer.isBuffer(aad) ? aad.toString('utf8') : String(aad);
  }
  return out;
}

export function decryptSecretsPayload(envelope, keyBuf, expectedAad = null) {
  if (!isPlainObject(envelope)) {
    throw new Error('Encrypted payload must be an object.');
  }
  if (envelope.alg && envelope.alg !== 'aes-256-gcm') {
    throw new Error(`Unsupported encryption algorithm: ${String(envelope.alg)}`);
  }
  if (!Buffer.isBuffer(keyBuf) || keyBuf.length !== 32) {
    throw new Error('Decryption key must be a 32-byte Buffer.');
  }
  if (typeof envelope.iv !== 'string' || typeof envelope.tag !== 'string' || typeof envelope.data !== 'string') {
    throw new Error('Malformed encrypted payload fields.');
  }

  const iv = Buffer.from(envelope.iv, 'base64');
  const tag = Buffer.from(envelope.tag, 'base64');
  const ciphertext = Buffer.from(envelope.data, 'base64');

  if (iv.length !== 12) {
    throw new Error('Invalid AES-GCM IV length (expected 12 bytes).');
  }
  if (tag.length !== 16) {
    throw new Error('Invalid AES-GCM auth tag length (expected 16 bytes).');
  }

  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuf, iv, { authTagLength: 16 });

  const envelopeAad = typeof envelope.aad === 'string' && envelope.aad.length > 0 ? envelope.aad : null;
  const reqAad =
    expectedAad !== null && expectedAad !== undefined && expectedAad !== ''
      ? Buffer.isBuffer(expectedAad)
        ? expectedAad.toString('utf8')
        : String(expectedAad)
      : null;

  if (reqAad && envelopeAad && reqAad !== envelopeAad) {
    throw new Error('AES-GCM AAD mismatch.');
  }
  const effectiveAad = reqAad || envelopeAad;
  if (effectiveAad) {
    decipher.setAAD(Buffer.from(effectiveAad, 'utf8'));
  }

  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  try {
    return JSON.parse(decrypted.toString('utf8'));
  } finally {
    decrypted.fill(0);
  }
}

export function normalizeTimedSellJob(raw = {}) {
  const safeRaw = isPlainObject(raw) ? raw : {};

  const id =
    typeof safeRaw.id === 'string' && /^[a-z0-9_-]{3,40}$/i.test(safeRaw.id)
      ? safeRaw.id
      : `job-${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`;

  let sellTime = '11:00';
  if (typeof safeRaw.sellTime === 'string' && /^\d{1,2}:\d{2}$/.test(safeRaw.sellTime.trim())) {
    const [hh, mm] = safeRaw.sellTime.trim().split(':').map(Number);
    if (hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59) {
      sellTime = `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}`;
    }
  }

  const allowedFreq = new Set(['daily', 'weekdays', 'weekends', 'once']);
  const frequency = allowedFreq.has(safeRaw.frequency) ? safeRaw.frequency : 'daily';

  const allowedShutdown = new Set(['auto_started_only', 'always', 'never']);
  const shutdownMode = allowedShutdown.has(safeRaw.shutdownMode)
    ? safeRaw.shutdownMode
    : safeRaw.autoShutdownAfter === false
    ? 'never'
    : 'auto_started_only';

  const cleanName = stripControlChars(safeRaw.name || 'Timed Sell Job').trim().slice(0, 80) || 'Timed Sell Job';
  const targetItemName = stripControlChars(safeRaw.targetItemName || '').trim().slice(0, 120);

  const rawAccountId = stripControlChars(safeRaw.accountId || 'active').trim();
  const accountId =
    rawAccountId === 'active' || rawAccountId === 'all' || /^acc-[a-z0-9_-]{1,40}$/i.test(rawAccountId)
      ? rawAccountId
      : 'active';

  const rawPluginId = stripControlChars(safeRaw.pluginId || 'banana').trim();
  const pluginId =
    rawPluginId === 'all' || /^[a-z0-9_-]{1,40}$/i.test(rawPluginId) ? rawPluginId : 'banana';

  const mode =
    safeRaw.mode === 'specific_item' || (safeRaw.mode !== 'plugin_rules' && targetItemName.length > 0)
      ? 'specific_item'
      : 'plugin_rules';
  const pricingMode =
    safeRaw.pricingMode === 'fixed' || (mode === 'specific_item' && safeRaw.pricingMode !== 'auto')
      ? 'fixed'
      : 'auto';
  const fixedPriceUsd = Number(clampNum(safeRaw.fixedPriceUsd, 0.03, 100000, 0.03).toFixed(2));
  const keepAtLeast = Math.round(clampNum(safeRaw.keepAtLeast, 0, 1000000, 0));

  const unattendedMode = ALLOWED_UNATTENDED_MODES.has(safeRaw.unattendedMode)
    ? safeRaw.unattendedMode
    : 'none';

  return {
    id,
    name: cleanName,
    enabled: safeRaw.enabled !== false,
    mode, // 'plugin_rules' | 'specific_item'
    accountId, // 'active' | 'all' | specific acc-id
    pluginId, // 'all' | 'banana' | 'cs2' | 'steam-items' | ...
    targetItemName,
    pricingMode, // 'auto' | 'fixed'
    fixedPriceUsd,
    keepAtLeast,
    maxItems: Math.round(clampNum(safeRaw.maxItems, 1, 100000, 100)),
    sellTime,
    warmupMinutes: Math.round(clampNum(safeRaw.warmupMinutes, 0, 60, 5)),
    frequency,
    autoStartWithWindowsTask: safeRaw.autoStartWithWindowsTask !== false,
    unattendedMode, // 'none' | 'list_only' | 'list_and_confirm'
    shutdownMode,
    waitConfirmSeconds: Math.round(clampNum(safeRaw.waitConfirmSeconds, 0, 180, 15)),
    lastRunAt: safeRaw.lastRunAt || null,
    lastRunStatus: safeRaw.lastRunStatus || null,
    lastRunSummary: safeRaw.lastRunSummary || null,
  };
}

export class ConfigStore {
  constructor({
    dataDir = DATA_DIR,
    scryptParams = DEFAULT_SCRYPT_PARAMS,
    runnerTokenStore = defaultRunnerTokenStore,
    osAuthService = defaultOsAuthService,
    machineFingerprint = null,
  } = {}) {
    this.dataDir = dataDir;
    this.CONFIG_PATH = path.join(this.dataDir, 'config.json');
    this.VAULT_PATH = path.join(this.dataDir, 'vault.json');
    this.VAULT_BAK_PATH = path.join(this.dataDir, 'vault.json.bak');
    this.SECRETS_PATH = path.join(this.dataDir, 'secrets.json');
    this.KEY_PATH = path.join(this.dataDir, '.key');
    this.HISTORY_PATH = path.join(this.dataDir, 'history.json');

    this._runnerTokenStore = runnerTokenStore;
    this._osAuthService = osAuthService;
    this._currentMachineId = machineFingerprint || getMachineFingerprint();

    this._scryptParams = {
      alg: 'scrypt',
      N: Number(scryptParams?.N || DEFAULT_SCRYPT_PARAMS.N),
      r: Number(scryptParams?.r || DEFAULT_SCRYPT_PARAMS.r),
      p: Number(scryptParams?.p || DEFAULT_SCRYPT_PARAMS.p),
      maxmem: Number(scryptParams?.maxmem || DEFAULT_SCRYPT_PARAMS.maxmem),
    };

    ensureDataDir(this.dataDir);

    const loadedConfig = this._loadJson(this.CONFIG_PATH, DEFAULT_CONFIG, { backupOnCorrupt: true });
    this.config = this._sanitizeConfigCandidate(deepMerge(DEFAULT_CONFIG, loadedConfig));

    // Vault v3 state (always starts locked / unloaded; zero plaintext secrets in RAM!)
    this._dek = null;
    this._kdfMeta = null;
    this._keySlots = [];
    this._vaultId = null;
    this._trustedMachineId = null;
    this._diskTwoFactorEnabled = false;
    this._pendingTotpSecret = null;
    this.vault = this._makeEmptyVault();
    this.vaultState = 'needs_setup'; // 'needs_setup' | 'needs_migration' | 'locked' | 'unlocked' | 'corrupt'
    this.vaultError = null;
    this._failedAttempts = 0;
    this._lockedUntilMs = 0;
    this._lastActivityAt = Date.now();
    this._stepUpTokens = new Map();

    this._detectInitialVaultState();

    this.history = this._loadJson(
      this.HISTORY_PATH,
      {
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
      },
      { backupOnCorrupt: true }
    );
  }

  _preserveCorruptFile(filePath) {
    if (!fs.existsSync(filePath)) return null;
    const backupPath = `${filePath}.corrupt.${Date.now()}`;
    try {
      fs.copyFileSync(filePath, backupPath);
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(backupPath, 0o600);
        } catch {}
      }
      return backupPath;
    } catch {
      return null;
    }
  }

  _hasLegacySecrets() {
    return fs.existsSync(this.SECRETS_PATH);
  }

  _hasValidVaultBackup() {
    if (!fs.existsSync(this.VAULT_BAK_PATH)) return false;
    try {
      const raw = JSON.parse(fs.readFileSync(this.VAULT_BAK_PATH, 'utf8'));
      return validateVaultV3Envelope(raw).valid;
    } catch {
      return false;
    }
  }

  _detectInitialVaultState() {
    this.vaultError = null;

    if (fs.existsSync(this.VAULT_PATH)) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.VAULT_PATH, 'utf8'));
        const check = validateVaultV3Envelope(raw);
        if (!check.valid) {
          this._preserveCorruptFile(this.VAULT_PATH);
          this.vaultState = 'corrupt';
          this.vaultError = `Vault file is corrupt: ${check.reason}`;
          return this.vaultState;
        }
        this._vaultId = typeof raw.vaultId === 'string' && raw.vaultId.trim() ? raw.vaultId.trim() : null;
        this._trustedMachineId =
          typeof raw.trustedMachineId === 'string' && raw.trustedMachineId.trim()
            ? raw.trustedMachineId.trim()
            : null;
        this._diskTwoFactorEnabled = Boolean(raw.twoFactorEnabled);
        this.vaultState = 'locked';
        return this.vaultState;
      } catch (err) {
        this._preserveCorruptFile(this.VAULT_PATH);
        this.vaultState = 'corrupt';
        this.vaultError = `Vault file could not be read: ${logger.redactText(err.message)}`;
        return this.vaultState;
      }
    }

    if (fs.existsSync(this.SECRETS_PATH)) {
      try {
        const raw = JSON.parse(fs.readFileSync(this.SECRETS_PATH, 'utf8'));
        if (!isPlainObject(raw)) {
          throw new Error('Legacy secrets.json is not a valid JSON object.');
        }
        if (raw.encrypted === true) {
          if (raw.alg !== 'aes-256-gcm') {
            throw new Error(`Unsupported legacy encryption algorithm: ${String(raw.alg)}`);
          }
          if (!fs.existsSync(this.KEY_PATH)) {
            throw new Error('Legacy data/.key is missing; cannot decrypt secrets.json.');
          }
          const keyHex = fs.readFileSync(this.KEY_PATH, 'utf8').trim();
          const keyBuf = Buffer.from(keyHex, 'hex');
          if (!/^[0-9a-fA-F]{64}$/.test(keyHex) || keyBuf.length !== 32) {
            throw new Error('Legacy data/.key is corrupt or truncated.');
          }
          keyBuf.fill(0);
        }
        this.vaultState = 'needs_migration';
        return this.vaultState;
      } catch (err) {
        this._preserveCorruptFile(this.SECRETS_PATH);
        if (fs.existsSync(this.KEY_PATH)) {
          this._preserveCorruptFile(this.KEY_PATH);
        }
        this.vaultState = 'corrupt';
        this.vaultError = `Legacy vault files are unreadable: ${logger.redactText(err.message)}`;
        return this.vaultState;
      }
    }

    this.vaultState = 'needs_setup';
    return this.vaultState;
  }

  _requireUnlockedVault() {
    if (this.vaultState === 'corrupt') {
      throw makeLockedError(
        this.vaultError || 'Vault is corrupt. Restore from backup before accessing accounts.',
        'VAULT_CORRUPT',
        500
      );
    }
    if (this.vaultState === 'needs_setup' || this.vaultState === 'needs_migration') {
      throw makeLockedError(
        'Master Passphrase setup is required before accessing or saving accounts.',
        'VAULT_SETUP_REQUIRED',
        423
      );
    }
    if (!this.isVaultUnlocked()) {
      throw makeLockedError('Vault is locked. Enter your Master Passphrase to unlock.', 'VAULT_LOCKED', 423);
    }
    this.touchVaultActivity();
  }

  _syncLoggerRedaction() {
    const sensitive = [];
    for (const acc of this.vault.accounts) {
      if (acc.password) sensitive.push(acc.password);
      if (acc.sharedSecret) sensitive.push(acc.sharedSecret);
      if (acc.identitySecret) sensitive.push(acc.identitySecret);
      if (acc.refreshToken) sensitive.push(acc.refreshToken);
      if (acc.mobileRefreshToken) sensitive.push(acc.mobileRefreshToken);
      if (acc.revocationCode) sensitive.push(acc.revocationCode);
      if (acc.secret1) sensitive.push(acc.secret1);
      if (acc.uri) sensitive.push(acc.uri);
      if (Array.isArray(acc.archivedAuthenticators)) {
        for (const arch of acc.archivedAuthenticators) {
          if (arch?.sharedSecret) sensitive.push(arch.sharedSecret);
          if (arch?.identitySecret) sensitive.push(arch.identitySecret);
          if (arch?.revocationCode) sensitive.push(arch.revocationCode);
          if (arch?.secret1) sensitive.push(arch.secret1);
          if (arch?.uri) sensitive.push(arch.uri);
        }
      }
    }
    if (this.vault?.security?.totpSecret) {
      sensitive.push(this.vault.security.totpSecret);
    }
    if (this.vault?.security?.clusterKey) {
      sensitive.push(this.vault.security.clusterKey);
    }
    logger.addRedactedValues(sensitive);
  }

  _loadJson(filePath, fallback, { backupOnCorrupt = false } = {}) {
    try {
      if (fs.existsSync(filePath)) {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        if (isPlainObject(parsed)) return parsed;
        throw new Error('Expected JSON object');
      }
    } catch (err) {
      if (backupOnCorrupt && fs.existsSync(filePath)) {
        this._preserveCorruptFile(filePath);
      }
      console.error(
        `Failed to parse ${path.basename(filePath)}, using defaults:`,
        logger.redactText(err.message)
      );
    }
    return structuredClone(fallback);
  }

  _saveJson(filePath, data, restricted = false) {
    ensureDataDir(this.dataDir, { applyAcl: restricted });
    const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    const payload = JSON.stringify(data, null, 2);
    let fd = null;
    try {
      fd = fs.openSync(tmp, 'wx', restricted ? 0o600 : 0o644);
      fs.writeFileSync(fd, payload, 'utf8');
      fs.fsyncSync(fd);
      fs.closeSync(fd);
      fd = null;

      let lastErr = null;
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          fs.renameSync(tmp, filePath);
          lastErr = null;
          break;
        } catch (err) {
          lastErr = err;
          if (
            err &&
            (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES') &&
            attempt < 4
          ) {
            sleepSyncMs(30 * (attempt + 1));
            continue;
          }
          throw err;
        }
      }
      if (lastErr) throw lastErr;

      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(filePath, restricted ? 0o600 : 0o644);
        } catch {
          // Ignore on unsupported filesystems
        }
      }
    } finally {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
      if (fs.existsSync(tmp)) {
        try {
          fs.unlinkSync(tmp);
        } catch {}
      }
    }
  }

  _makeEmptySecurity() {
    return {
      totpEnabled: false,
      totpSecret: '',
      totpEnrolledAt: null,
      recoveryCodeHashes: [],
      clusterKey: crypto.randomBytes(32).toString('hex'),
    };
  }

  _normalizeSecurity(rawSec) {
    const base = this._makeEmptySecurity();
    if (!isPlainObject(rawSec)) return base;
    base.totpEnabled = Boolean(rawSec.totpEnabled && typeof rawSec.totpSecret === 'string' && rawSec.totpSecret.trim());
    base.totpSecret = base.totpEnabled ? String(rawSec.totpSecret).trim() : '';
    base.totpEnrolledAt = typeof rawSec.totpEnrolledAt === 'string' ? rawSec.totpEnrolledAt : null;
    base.recoveryCodeHashes = Array.isArray(rawSec.recoveryCodeHashes)
      ? rawSec.recoveryCodeHashes.filter((h) => typeof h === 'string' && /^[0-9a-f]{64}$/i.test(h))
      : [];
    base.clusterKey =
      typeof rawSec.clusterKey === 'string' && /^[0-9a-f]{64}$/i.test(rawSec.clusterKey.trim())
        ? rawSec.clusterKey.trim().toLowerCase()
        : crypto.randomBytes(32).toString('hex');
    return base;
  }

  _makeEmptyVault() {
    return {
      version: 3,
      activeAccountId: null,
      accounts: [],
      security: this._makeEmptySecurity(),
    };
  }

  _normalizeAccount(acc, idx = 0) {
    const base = {
      id: typeof acc?.id === 'string' && acc.id.trim() ? acc.id.trim() : `acc-${idx + 1}`,
      ...structuredClone(EMPTY_ACCOUNT_FIELDS),
    };
    if (isPlainObject(acc)) {
      for (const k of ACCOUNT_STRING_FIELDS) {
        if (typeof acc[k] === 'string') {
          base[k] = acc[k];
        } else if (acc[k] !== undefined && acc[k] !== null && (k === 'steamId' || k === 'serverTime')) {
          base[k] = String(acc[k]);
        }
      }
      base.fullyEnrolled = Boolean(acc.fullyEnrolled);
      base.sdaManaged = Boolean(acc.sdaManaged);
      base.enrolledAt = typeof acc.enrolledAt === 'string' ? acc.enrolledAt : null;
      base.enrollmentState = typeof acc.enrollmentState === 'string' ? acc.enrollmentState : null;
      base.archivedAuthenticators = Array.isArray(acc.archivedAuthenticators)
        ? structuredClone(acc.archivedAuthenticators)
        : [];
    }
    base.label = String(base.label || base.username || `Account ${idx + 1}`).trim();
    return base;
  }

  _normalizeVault(raw) {
    if (isPlainObject(raw) && Array.isArray(raw.accounts)) {
      const accounts = raw.accounts.map((acc, idx) => this._normalizeAccount(acc, idx));
      let activeAccountId = typeof raw.activeAccountId === 'string' ? raw.activeAccountId : null;
      if (accounts.length > 0 && !accounts.some((a) => a.id === activeAccountId)) {
        activeAccountId = accounts[0].id;
      }
      const security = this._normalizeSecurity(raw.security);
      return { version: 3, activeAccountId, accounts, security };
    }

    // Legacy v1 single-account secrets object -> migrate cleanly
    if (isPlainObject(raw)) {
      const hasAnyData = Boolean(
        raw.username || raw.password || raw.sharedSecret || raw.identitySecret || raw.refreshToken
      );
      if (!hasAnyData) {
        return this._makeEmptyVault();
      }
      const migratedAcc = this._normalizeAccount({ ...raw, id: 'acc-1' }, 0);
      migratedAcc.label = String(raw.label || raw.username || 'Main Account').trim();
      return {
        version: 3,
        activeAccountId: migratedAcc.id,
        accounts: [migratedAcc],
        security: this._makeEmptySecurity(),
      };
    }

    return this._makeEmptyVault();
  }

  _buildVaultV3Envelope(vaultObj, dekBuf, kdfMeta, keySlots, meta = {}) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', dekBuf, iv, { authTagLength: 16 });
    cipher.setAAD(Buffer.from(VAULT_AAD, 'utf8'));
    const plaintext = Buffer.from(JSON.stringify(vaultObj), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    plaintext.fill(0);

    const vaultId = meta.vaultId || this._vaultId || crypto.randomUUID();
    const trustedMachineId = meta.trustedMachineId || this._trustedMachineId || this._currentMachineId;
    const twoFactorEnabled = Boolean(vaultObj?.security?.totpEnabled);

    return {
      version: 3,
      vaultId,
      trustedMachineId,
      twoFactorEnabled,
      kdf: {
        alg: 'scrypt',
        N: kdfMeta.N,
        r: kdfMeta.r,
        p: kdfMeta.p,
        maxmem: kdfMeta.maxmem,
        salt: kdfMeta.salt,
      },
      keySlots: structuredClone(keySlots),
      cipher: {
        alg: 'aes-256-gcm',
        iv: iv.toString('base64'),
        tag: tag.toString('base64'),
        aad: VAULT_AAD,
        data: ciphertext.toString('base64'),
      },
    };
  }

  _decryptVaultV3Cipher(cipherObj, dekBuf) {
    const iv = Buffer.from(cipherObj.iv, 'base64');
    const tag = Buffer.from(cipherObj.tag, 'base64');
    const ciphertext = Buffer.from(cipherObj.data, 'base64');
    if (iv.length !== 12 || tag.length !== 16) {
      throw new Error('Invalid vault cipher IV/tag length.');
    }
    const decipher = crypto.createDecipheriv('aes-256-gcm', dekBuf, iv, { authTagLength: 16 });
    decipher.setAAD(Buffer.from(VAULT_AAD, 'utf8'));
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    try {
      return JSON.parse(plaintext.toString('utf8'));
    } finally {
      plaintext.fill(0);
    }
  }

  _writeVaultEnvelopeWithRollingBackup(envelope) {
    // Write rolling backup of previous valid vault.json BEFORE replacing it
    if (fs.existsSync(this.VAULT_PATH)) {
      try {
        const existingRaw = JSON.parse(fs.readFileSync(this.VAULT_PATH, 'utf8'));
        if (validateVaultV3Envelope(existingRaw).valid) {
          this._saveJson(this.VAULT_BAK_PATH, existingRaw, true);
        }
      } catch {
        // Do not overwrite good backup with corrupt primary
      }
    }
    this._saveJson(this.VAULT_PATH, envelope, true);
  }

  _saveVault(vaultObj = this.vault) {
    this._requireUnlockedVault();
    const envelope = this._buildVaultV3Envelope(vaultObj, this._dek, this._kdfMeta, this._keySlots);
    this._writeVaultEnvelopeWithRollingBackup(envelope);
  }

  // --- Vault v3 Lifecycle API ---

  _isMachineChanged() {
    return Boolean(this._trustedMachineId && this._trustedMachineId !== this._currentMachineId);
  }

  _syncOsQuickUnlockSlot() {
    if (!this.isVaultUnlocked() || !this._vaultId) return false;
    const osEnabled = this.config.general.osUnlockEnabled !== false;
    if (!osEnabled) {
      this._runnerTokenStore?.deleteOsUnlockDek?.(this._vaultId);
      return false;
    }
    const osSupport = this._osAuthService?.getSupportInfo?.();
    if (!osSupport?.supported || !this._runnerTokenStore?.isSupported?.()) {
      return false;
    }
    try {
      const res = this._runnerTokenStore.saveOsUnlockDek({
        dekBuf: this._dek,
        vaultId: this._vaultId,
        machineFingerprint: this._currentMachineId,
      });
      return Boolean(res?.saved);
    } catch (err) {
      logger.warn('vault', `Could not save OS Quick-Unlock slot: ${err.message}`);
      return false;
    }
  }

  setOsUnlockEnabled(enabled) {
    this._requireUnlockedVault();
    const flag = Boolean(enabled);
    this.updateConfig({ general: { osUnlockEnabled: flag } });
    if (flag) {
      const ok = this._syncOsQuickUnlockSlot();
      if (!ok) {
        throw new Error('OS Biometric / PIN Quick-Unlock is not supported on this computer.');
      }
    } else {
      this._runnerTokenStore?.deleteOsUnlockDek?.(this._vaultId);
    }
    return this.getVaultStatus();
  }

  getVaultStatus() {
    const now = Date.now();
    const machineChanged = this._isMachineChanged();
    const twoFactorEnabled = this.isVaultUnlocked()
      ? Boolean(this.vault?.security?.totpEnabled)
      : Boolean(this._diskTwoFactorEnabled);
    const osAuthSupport = this._osAuthService?.getSupportInfo?.() || {
      supported: false,
      method: 'none',
      label: 'Unavailable',
    };
    const osUnlockEnabled = this.config.general.osUnlockEnabled !== false;
    const hasOsSlot = Boolean(
      this._vaultId &&
        this._runnerTokenStore?.hasOsUnlockDek?.({
          expectedVaultId: this._vaultId,
          expectedMachineFingerprint: this._currentMachineId,
        })
    );
    const osUnlockReady = Boolean(
      this.vaultState === 'locked' &&
        !machineChanged &&
        osUnlockEnabled &&
        osAuthSupport.supported &&
        hasOsSlot
    );

    return {
      state: this.vaultState,
      unlocked: this.isVaultUnlocked(),
      vaultId: this._vaultId,
      machineChanged,
      twoFactorEnabled,
      requires2faOnUnlock: Boolean(machineChanged && twoFactorEnabled),
      recoveryCodesRemaining: this.isVaultUnlocked()
        ? (this.vault?.security?.recoveryCodeHashes?.length || 0)
        : 0,
      osUnlockEnabled,
      osUnlockConfigured: hasOsSlot,
      osUnlockReady,
      osAuthSupport,
      hasLegacySecrets: this._hasLegacySecrets(),
      hasBackup: this._hasValidVaultBackup(),
      autoLockMinutes: this.config.general.vaultAutoLockMinutes,
      lockedUntilMs: this._lockedUntilMs > now ? this._lockedUntilMs : 0,
      failedAttempts: this._failedAttempts,
      error: this.vaultError,
      lastActivityAt: this._lastActivityAt,
    };
  }

  isVaultUnlocked() {
    return this.vaultState === 'unlocked' && Buffer.isBuffer(this._dek) && this._dek.length === 32;
  }

  _checkBruteForceThrottle() {
    const now = Date.now();
    if (this._lockedUntilMs > now) {
      const waitMs = this._lockedUntilMs - now;
      const waitSec = Math.ceil(waitMs / 1000);
      const err = new Error(`Too many incorrect passphrase attempts. Try again in ${waitSec}s.`);
      err.code = 'VAULT_THROTTLED';
      err.statusCode = 429;
      err.retryAfterMs = waitMs;
      throw err;
    }
  }

  _recordFailedPassphraseAttempt() {
    this._failedAttempts += 1;
    const idx = Math.min(this._failedAttempts - 1, BRUTE_FORCE_BACKOFF_MS.length - 1);
    const delayMs = BRUTE_FORCE_BACKOFF_MS[idx];
    this._lockedUntilMs = delayMs > 0 ? Date.now() + delayMs : 0;
  }

  _validateNewPassphrase(passphrase) {
    if (typeof passphrase !== 'string' || passphrase.length < MIN_PASSPHRASE_LENGTH) {
      throw new Error(`Master Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters long.`);
    }
    if (passphrase.length > MAX_PASSPHRASE_LENGTH) {
      throw new Error(`Master Passphrase must be at most ${MAX_PASSPHRASE_LENGTH} characters long.`);
    }
  }

  _readAndDecryptLegacySecrets() {
    if (!fs.existsSync(this.SECRETS_PATH)) {
      return this._makeEmptyVault();
    }
    const raw = JSON.parse(fs.readFileSync(this.SECRETS_PATH, 'utf8'));
    if (!isPlainObject(raw)) {
      throw new Error('Legacy secrets.json is not a valid object.');
    }

    let payload;
    if (raw.encrypted === true) {
      if (raw.alg !== 'aes-256-gcm') {
        throw new Error(`Unsupported legacy encryption algorithm: ${String(raw.alg)}`);
      }
      if (!fs.existsSync(this.KEY_PATH)) {
        throw new Error('Legacy data/.key is missing.');
      }
      const keyHex = fs.readFileSync(this.KEY_PATH, 'utf8').trim();
      if (!/^[0-9a-fA-F]{64}$/.test(keyHex)) {
        throw new Error('Legacy data/.key is corrupt.');
      }
      const keyBuf = Buffer.from(keyHex, 'hex');
      try {
        payload = decryptSecretsPayload(raw, keyBuf);
      } finally {
        keyBuf.fill(0);
      }
    } else {
      payload = raw;
    }

    return this._normalizeVault(payload);
  }

  setupVault(passphrase) {
    if (this.vaultState === 'corrupt') {
      throw makeLockedError(
        this.vaultError || 'Vault is corrupt. Restore from backup before creating a new vault.',
        'VAULT_CORRUPT',
        500
      );
    }
    if (this.vaultState === 'locked' || this.vaultState === 'unlocked' || fs.existsSync(this.VAULT_PATH)) {
      throw new Error('Vault is already set up. Unlock it or change the passphrase instead.');
    }

    this._validateNewPassphrase(passphrase);
    logger.addRedactedValues([passphrase]);

    const migrating = this.vaultState === 'needs_migration' && fs.existsSync(this.SECRETS_PATH);
    let initialVault;
    if (migrating) {
      try {
        initialVault = this._readAndDecryptLegacySecrets();
      } catch (err) {
        this._preserveCorruptFile(this.SECRETS_PATH);
        if (fs.existsSync(this.KEY_PATH)) {
          this._preserveCorruptFile(this.KEY_PATH);
        }
        this.vaultState = 'corrupt';
        this.vaultError = `Legacy vault migration failed: ${logger.redactText(err.message)}`;
        throw new Error(this.vaultError);
      }
    } else {
      initialVault = this._makeEmptyVault();
    }

    const saltBuf = crypto.randomBytes(32);
    const dekBuf = crypto.randomBytes(32);
    const vaultId = crypto.randomUUID();
    const kdfMeta = {
      alg: 'scrypt',
      N: this._scryptParams.N,
      r: this._scryptParams.r,
      p: this._scryptParams.p,
      maxmem: this._scryptParams.maxmem,
      salt: saltBuf.toString('base64'),
    };

    let kekBuf = null;
    try {
      kekBuf = deriveScryptKek(passphrase, saltBuf, kdfMeta);
      const slot = wrapDekWithKek(dekBuf, kekBuf);
      const keySlots = [slot];
      const envelope = this._buildVaultV3Envelope(initialVault, dekBuf, kdfMeta, keySlots, {
        vaultId,
        trustedMachineId: this._currentMachineId,
      });

      this._writeVaultEnvelopeWithRollingBackup(envelope);

      // Verify round-trip read + unwrap + decrypt from disk BEFORE shredding legacy files!
      const diskRaw = JSON.parse(fs.readFileSync(this.VAULT_PATH, 'utf8'));
      const validCheck = validateVaultV3Envelope(diskRaw);
      if (!validCheck.valid) {
        throw new Error(`Post-write vault verification failed: ${validCheck.reason}`);
      }
      const verifySlot = diskRaw.keySlots.find((s) => s.type === 'passphrase');
      const verifyDek = unwrapDekWithKek(verifySlot, kekBuf);
      try {
        this._decryptVaultV3Cipher(diskRaw.cipher, verifyDek);
      } finally {
        verifyDek.fill(0);
      }

      // Migration verified on disk — shred and remove legacy plaintext key & secrets.json
      if (migrating) {
        shredAndUnlinkFile(this.KEY_PATH);
        shredAndUnlinkFile(this.SECRETS_PATH);
      }

      if (Buffer.isBuffer(this._dek)) {
        this._dek.fill(0);
      }
      this._dek = dekBuf;
      this._kdfMeta = kdfMeta;
      this._keySlots = keySlots;
      this._vaultId = vaultId;
      this._trustedMachineId = this._currentMachineId;
      this._diskTwoFactorEnabled = Boolean(initialVault?.security?.totpEnabled);
      this.vault = initialVault;
      this.vaultState = 'unlocked';
      this.vaultError = null;
      this._failedAttempts = 0;
      this._lockedUntilMs = 0;
      this.touchVaultActivity();
      this._syncLoggerRedaction();
      this._syncOsQuickUnlockSlot();

      return this.getVaultStatus();
    } catch (err) {
      dekBuf.fill(0);
      throw err;
    } finally {
      if (Buffer.isBuffer(kekBuf)) kekBuf.fill(0);
    }
  }

  _verifyVaultTwoFactorCode(securityObj, providedCode) {
    if (!securityObj?.totpEnabled || !securityObj?.totpSecret) {
      return { ok: true, usedRecoveryCode: false };
    }
    const raw = String(providedCode ?? '').trim();
    if (!raw) {
      return { ok: false, missing: true, usedRecoveryCode: false };
    }
    if (verifyTotpCode(securityObj.totpSecret, raw)) {
      return { ok: true, usedRecoveryCode: false };
    }
    const candidateHash = hashRecoveryCode(raw);
    if (candidateHash && Array.isArray(securityObj.recoveryCodeHashes)) {
      const idx = securityObj.recoveryCodeHashes.findIndex((h) => {
        try {
          return (
            h.length === candidateHash.length &&
            crypto.timingSafeEqual(Buffer.from(h, 'utf8'), Buffer.from(candidateHash, 'utf8'))
          );
        } catch {
          return false;
        }
      });
      if (idx >= 0) {
        securityObj.recoveryCodeHashes.splice(idx, 1);
        return { ok: true, usedRecoveryCode: true };
      }
    }
    return { ok: false, missing: false, usedRecoveryCode: false };
  }

  unlockVault(passphrase, { twoFactorCode = null } = {}) {
    if (this.vaultState === 'corrupt') {
      throw makeLockedError(
        this.vaultError || 'Vault is corrupt. Restore from backup first.',
        'VAULT_CORRUPT',
        500
      );
    }
    if (this.vaultState === 'needs_setup' || this.vaultState === 'needs_migration') {
      throw makeLockedError(
        'Vault has not been initialized yet. Create a Master Passphrase first.',
        'VAULT_SETUP_REQUIRED',
        423
      );
    }

    this._checkBruteForceThrottle();

    if (typeof passphrase !== 'string' || !passphrase || passphrase.length > MAX_PASSPHRASE_LENGTH) {
      this._recordFailedPassphraseAttempt();
      throw new Error('Incorrect Master Passphrase.');
    }

    let diskRaw;
    try {
      diskRaw = JSON.parse(fs.readFileSync(this.VAULT_PATH, 'utf8'));
    } catch (err) {
      this._preserveCorruptFile(this.VAULT_PATH);
      this.vaultState = 'corrupt';
      this.vaultError = `Vault file could not be read: ${logger.redactText(err.message)}`;
      throw makeLockedError(this.vaultError, 'VAULT_CORRUPT', 500);
    }

    const check = validateVaultV3Envelope(diskRaw);
    if (!check.valid) {
      this._preserveCorruptFile(this.VAULT_PATH);
      this.vaultState = 'corrupt';
      this.vaultError = `Vault file is corrupt: ${check.reason}`;
      throw makeLockedError(this.vaultError, 'VAULT_CORRUPT', 500);
    }

    const saltBuf = Buffer.from(diskRaw.kdf.salt, 'base64');
    const passSlot = diskRaw.keySlots.find((s) => s.type === 'passphrase');
    let kekBuf = null;
    let dekBuf = null;

    try {
      kekBuf = deriveScryptKek(passphrase, saltBuf, diskRaw.kdf);
      dekBuf = unwrapDekWithKek(passSlot, kekBuf);
      const payload = this._decryptVaultV3Cipher(diskRaw.cipher, dekBuf);
      const normalized = this._normalizeVault(payload);

      const diskTrustedMachine =
        typeof diskRaw.trustedMachineId === 'string' && diskRaw.trustedMachineId.trim()
          ? diskRaw.trustedMachineId.trim()
          : null;
      const machineChanged = Boolean(diskTrustedMachine && diskTrustedMachine !== this._currentMachineId);
      let needsEnvelopeUpdate = !diskRaw.vaultId || !diskTrustedMachine;

      // Enforce mandatory 2FA when opening the vault on a DIFFERENT computer!
      if (machineChanged && normalized.security?.totpEnabled) {
        const tfCheck = this._verifyVaultTwoFactorCode(normalized.security, twoFactorCode);
        if (!tfCheck.ok) {
          this._trustedMachineId = diskTrustedMachine;
          this._diskTwoFactorEnabled = true;
          if (tfCheck.missing) {
            throw makeLockedError(
              'New computer detected. Enter your 6-digit Vault 2FA code (or a backup recovery code) to authorize this computer.',
              'TWO_FACTOR_REQUIRED',
              403
            );
          }
          this._recordFailedPassphraseAttempt();
          throw makeLockedError(
            'Invalid Vault 2FA code. Check your Authenticator app (or use a recovery code) and try again.',
            'INVALID_TWO_FACTOR_CODE',
            403
          );
        }
        needsEnvelopeUpdate = true;
      } else if (machineChanged) {
        needsEnvelopeUpdate = true;
      }

      if (Buffer.isBuffer(this._dek)) {
        this._dek.fill(0);
      }
      this._dek = dekBuf;
      dekBuf = null; // ownership transferred
      this._kdfMeta = structuredClone(diskRaw.kdf);
      this._keySlots = structuredClone(diskRaw.keySlots);
      this._vaultId =
        typeof diskRaw.vaultId === 'string' && diskRaw.vaultId.trim()
          ? diskRaw.vaultId.trim()
          : crypto.randomUUID();
      this._trustedMachineId = this._currentMachineId;
      this._diskTwoFactorEnabled = Boolean(normalized.security?.totpEnabled);
      this.vault = normalized;
      this.vaultState = 'unlocked';
      this.vaultError = null;
      this._failedAttempts = 0;
      this._lockedUntilMs = 0;
      this.touchVaultActivity();

      logger.addRedactedValues([passphrase]);
      this._syncLoggerRedaction();

      if (needsEnvelopeUpdate) {
        this._saveVault(this.vault);
      }
      this._syncOsQuickUnlockSlot();

      return this.getVaultStatus();
    } catch (err) {
      if (err?.code === 'TWO_FACTOR_REQUIRED' || err?.code === 'INVALID_TWO_FACTOR_CODE') {
        throw err;
      }
      this._recordFailedPassphraseAttempt();
      throw new Error('Incorrect Master Passphrase.');
    } finally {
      if (Buffer.isBuffer(kekBuf)) kekBuf.fill(0);
      if (Buffer.isBuffer(dekBuf)) dekBuf.fill(0);
    }
  }

  /**
   * Unlock Vault via OS Biometric / PIN / System Password (Windows Hello / CredUI / Linux Polkit).
   * STRICTLY requires verifiedOsResult.verified === true AND matching trustedMachineId!
   */
  unlockVaultWithOsAuth(verifiedOsResult) {
    if (this.vaultState === 'corrupt') {
      throw makeLockedError(this.vaultError || 'Vault is corrupt.', 'VAULT_CORRUPT', 500);
    }
    if (this.vaultState === 'needs_setup' || this.vaultState === 'needs_migration') {
      throw makeLockedError('Vault has not been initialized yet.', 'VAULT_SETUP_REQUIRED', 423);
    }
    if (!verifiedOsResult || verifiedOsResult.verified !== true) {
      throw makeLockedError(
        verifiedOsResult?.error || 'Computer sign-in verification did not succeed.',
        'OS_AUTH_FAILED',
        401
      );
    }
    if (this.config.general.osUnlockEnabled === false) {
      throw makeLockedError('OS Quick-Unlock is disabled in settings. Use your Master Passphrase.', 'OS_UNLOCK_DISABLED', 403);
    }

    let diskRaw;
    try {
      diskRaw = JSON.parse(fs.readFileSync(this.VAULT_PATH, 'utf8'));
    } catch (err) {
      this._preserveCorruptFile(this.VAULT_PATH);
      this.vaultState = 'corrupt';
      this.vaultError = `Vault file could not be read: ${logger.redactText(err.message)}`;
      throw makeLockedError(this.vaultError, 'VAULT_CORRUPT', 500);
    }

    const check = validateVaultV3Envelope(diskRaw);
    if (!check.valid) {
      this._preserveCorruptFile(this.VAULT_PATH);
      this.vaultState = 'corrupt';
      this.vaultError = `Vault file is corrupt: ${check.reason}`;
      throw makeLockedError(this.vaultError, 'VAULT_CORRUPT', 500);
    }

    const diskVaultId = typeof diskRaw.vaultId === 'string' ? diskRaw.vaultId.trim() : '';
    const diskTrustedMachine = typeof diskRaw.trustedMachineId === 'string' ? diskRaw.trustedMachineId.trim() : '';

    if (!diskVaultId || !diskTrustedMachine || diskTrustedMachine !== this._currentMachineId) {
      throw makeLockedError(
        'New computer detected. Unlock with your Master Passphrase and 2FA code first to authorize this computer.',
        'MACHINE_CHANGED',
        403
      );
    }

    let dekBuf = this._runnerTokenStore?.loadOsUnlockDek?.({
      expectedVaultId: diskVaultId,
      expectedMachineFingerprint: this._currentMachineId,
    });
    if (!Buffer.isBuffer(dekBuf) || dekBuf.length !== 32) {
      throw makeLockedError(
        'Windows Hello / OS Quick-Unlock is not enrolled on this computer yet. Unlock once with your Master Passphrase to enable it.',
        'OS_SLOT_MISSING',
        401
      );
    }

    try {
      const payload = this._decryptVaultV3Cipher(diskRaw.cipher, dekBuf);
      const normalized = this._normalizeVault(payload);

      if (Buffer.isBuffer(this._dek)) {
        this._dek.fill(0);
      }
      this._dek = dekBuf;
      dekBuf = null;
      this._kdfMeta = structuredClone(diskRaw.kdf);
      this._keySlots = structuredClone(diskRaw.keySlots);
      this._vaultId = diskVaultId;
      this._trustedMachineId = this._currentMachineId;
      this._diskTwoFactorEnabled = Boolean(normalized.security?.totpEnabled);
      this.vault = normalized;
      this.vaultState = 'unlocked';
      this.vaultError = null;
      this._failedAttempts = 0;
      this._lockedUntilMs = 0;
      this.touchVaultActivity();
      this._syncLoggerRedaction();

      return this.getVaultStatus();
    } catch {
      throw makeLockedError(
        'Stored OS Quick-Unlock key could not decrypt the vault. Unlock with your Master Passphrase instead.',
        'OS_SLOT_INVALID',
        401
      );
    } finally {
      if (Buffer.isBuffer(dekBuf)) dekBuf.fill(0);
    }
  }

  lockVault() {
    if (Buffer.isBuffer(this._dek)) {
      this._dek.fill(0);
    }
    this._dek = null;
    this._kdfMeta = null;
    this._keySlots = [];

    // Wipe in-memory account records before dropping references
    if (this.vault && Array.isArray(this.vault.accounts)) {
      for (const acc of this.vault.accounts) {
        for (const k of ACCOUNT_STRING_FIELDS) {
          acc[k] = '';
        }
        acc.archivedAuthenticators = [];
      }
    }
    if (this.vault?.security) {
      this.vault.security.totpSecret = '';
      this.vault.security.recoveryCodeHashes = [];
    }
    this._pendingTotpSecret = null;
    this.vault = this._makeEmptyVault();
    this._stepUpTokens.clear();

    if (fs.existsSync(this.VAULT_PATH)) {
      this.vaultState = this.vaultState === 'corrupt' ? 'corrupt' : 'locked';
    } else {
      this._detectInitialVaultState();
    }
    return this.getVaultStatus();
  }

  verifyPassphrase(passphrase) {
    if (this.vaultState === 'needs_setup' || this.vaultState === 'needs_migration' || this.vaultState === 'corrupt') {
      return false;
    }
    if (!fs.existsSync(this.VAULT_PATH)) return false;

    this._checkBruteForceThrottle();

    if (typeof passphrase !== 'string' || !passphrase || passphrase.length > MAX_PASSPHRASE_LENGTH) {
      this._recordFailedPassphraseAttempt();
      return false;
    }

    let diskRaw;
    try {
      diskRaw = JSON.parse(fs.readFileSync(this.VAULT_PATH, 'utf8'));
    } catch {
      return false;
    }
    if (!validateVaultV3Envelope(diskRaw).valid) return false;

    const saltBuf = Buffer.from(diskRaw.kdf.salt, 'base64');
    const passSlot = diskRaw.keySlots.find((s) => s.type === 'passphrase');
    let kekBuf = null;
    let unwrapped = null;

    try {
      kekBuf = deriveScryptKek(passphrase, saltBuf, diskRaw.kdf);
      unwrapped = unwrapDekWithKek(passSlot, kekBuf);
      if (Buffer.isBuffer(this._dek) && this._dek.length === 32) {
        if (!crypto.timingSafeEqual(unwrapped, this._dek)) {
          this._recordFailedPassphraseAttempt();
          return false;
        }
      }
      this._failedAttempts = 0;
      this._lockedUntilMs = 0;
      this.touchVaultActivity();
      return true;
    } catch {
      this._recordFailedPassphraseAttempt();
      return false;
    } finally {
      if (Buffer.isBuffer(kekBuf)) kekBuf.fill(0);
      if (Buffer.isBuffer(unwrapped)) unwrapped.fill(0);
    }
  }

  changePassphrase(oldPassphrase, newPassphrase) {
    this._requireUnlockedVault();
    this._validateNewPassphrase(newPassphrase);

    const ok = this.verifyPassphrase(oldPassphrase);
    if (!ok) {
      throw new Error('Current Master Passphrase is incorrect.');
    }

    logger.addRedactedValues([newPassphrase]);

    const newSaltBuf = crypto.randomBytes(32);
    const newKdfMeta = {
      alg: 'scrypt',
      N: this._scryptParams.N,
      r: this._scryptParams.r,
      p: this._scryptParams.p,
      maxmem: this._scryptParams.maxmem,
      salt: newSaltBuf.toString('base64'),
    };

    let newKek = null;
    try {
      newKek = deriveScryptKek(newPassphrase, newSaltBuf, newKdfMeta);
      const newSlot = wrapDekWithKek(this._dek, newKek);
      const otherSlots = this._keySlots.filter((s) => s.type !== 'passphrase');
      const nextKeySlots = [newSlot, ...otherSlots];
      const envelope = this._buildVaultV3Envelope(this.vault, this._dek, newKdfMeta, nextKeySlots);

      this._writeVaultEnvelopeWithRollingBackup(envelope);

      // Verify round-trip unwrap from disk
      const diskRaw = JSON.parse(fs.readFileSync(this.VAULT_PATH, 'utf8'));
      const verifySlot = diskRaw.keySlots.find((s) => s.type === 'passphrase');
      const verifyDek = unwrapDekWithKek(verifySlot, newKek);
      try {
        if (!crypto.timingSafeEqual(verifyDek, this._dek)) {
          throw new Error('DEK verification mismatch after passphrase rotation.');
        }
      } finally {
        verifyDek.fill(0);
      }

      // Overwrite rolling backup with the newly-wrapped envelope so the old passphrase
      // can no longer unlock vault.json.bak AND backup recovery uses the new passphrase.
      this._saveJson(this.VAULT_BAK_PATH, envelope, true);

      this._kdfMeta = newKdfMeta;
      this._keySlots = nextKeySlots;
      this.touchVaultActivity();
      return this.getVaultStatus();
    } finally {
      if (Buffer.isBuffer(newKek)) newKek.fill(0);
    }
  }

  restoreFromBackup() {
    if (!this._hasValidVaultBackup()) {
      throw new Error('No valid vault backup (vault.json.bak) is available to restore.');
    }
    const backupRaw = JSON.parse(fs.readFileSync(this.VAULT_BAK_PATH, 'utf8'));
    if (fs.existsSync(this.VAULT_PATH)) {
      this._preserveCorruptFile(this.VAULT_PATH);
    }
    this._saveJson(this.VAULT_PATH, backupRaw, true);

    if (Buffer.isBuffer(this._dek)) {
      this._dek.fill(0);
    }
    this._dek = null;
    this.vault = this._makeEmptyVault();
    this.vaultError = null;
    this._detectInitialVaultState();
    return this.getVaultStatus();
  }

  _pruneExpiredStepUpTokens() {
    const now = Date.now();
    for (const [tok, exp] of this._stepUpTokens.entries()) {
      if (exp <= now) {
        this._stepUpTokens.delete(tok);
      }
    }
  }

  createStepUpToken(passphrase) {
    this._requireUnlockedVault();
    if (!this.verifyPassphrase(passphrase)) {
      throw new Error('Incorrect Master Passphrase.');
    }
    this._pruneExpiredStepUpTokens();
    // Bound map size defensively
    if (this._stepUpTokens.size >= 16) {
      const oldestKey = this._stepUpTokens.keys().next().value;
      if (oldestKey) this._stepUpTokens.delete(oldestKey);
    }
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAtMs = Date.now() + STEP_UP_TTL_MS;
    this._stepUpTokens.set(token, expiresAtMs);
    logger.addRedactedValues([token]);
    return {
      token,
      expiresAt: new Date(expiresAtMs).toISOString(),
      ttlSeconds: Math.round(STEP_UP_TTL_MS / 1000),
    };
  }

  consumeStepUpToken(token) {
    if (!this.isVaultUnlocked()) return false;
    if (typeof token !== 'string' || token.length !== 64) return false;
    this._pruneExpiredStepUpTokens();

    const providedBuf = Buffer.from(token, 'utf8');
    let matchedKey = null;
    for (const candidate of this._stepUpTokens.keys()) {
      const candBuf = Buffer.from(candidate, 'utf8');
      if (candBuf.length === providedBuf.length && crypto.timingSafeEqual(candBuf, providedBuf)) {
        matchedKey = candidate;
      }
    }
    if (!matchedKey) return false;
    const exp = this._stepUpTokens.get(matchedKey);
    this._stepUpTokens.delete(matchedKey);
    if (!exp || exp <= Date.now()) return false;
    this.touchVaultActivity();
    return true;
  }

  touchVaultActivity() {
    this._lastActivityAt = Date.now();
  }

  checkAutoLock({ busy = false } = {}) {
    if (!this.isVaultUnlocked()) return false;
    if (busy) {
      this.touchVaultActivity();
      return false;
    }
    const mins = Number(this.config.general.vaultAutoLockMinutes ?? 15);
    if (!Number.isFinite(mins) || mins <= 0) return false;
    if (Date.now() - this._lastActivityAt >= mins * 60 * 1000) {
      this.lockVault();
      return true;
    }
    return false;
  }

  getLocalNodeId() {
    const existing = String(this.config?.cluster?.nodeId || '').trim();
    if (/^[a-z0-9_-]{8,64}$/i.test(existing)) {
      return existing;
    }
    const generated = `node_${crypto.randomBytes(8).toString('hex')}`;
    if (!this.config.cluster) this.config.cluster = structuredClone(DEFAULT_CONFIG.cluster);
    this.config.cluster.nodeId = generated;
    try {
      this._saveJson(this.CONFIG_PATH, this.config);
    } catch {
      // Ignore transient disk write errors
    }
    return generated;
  }

  getClusterKey() {
    if (!this.isVaultUnlocked()) return '';
    if (!this.vault.security) {
      this.vault.security = this._makeEmptySecurity();
    }
    if (!/^[0-9a-f]{64}$/i.test(String(this.vault.security.clusterKey || ''))) {
      this.vault.security.clusterKey = crypto.randomBytes(32).toString('hex');
      this._saveVault();
      this._syncLoggerRedaction();
    }
    return this.vault.security.clusterKey;
  }

  revealClusterKey({ stepUpToken } = {}) {
    this._requireUnlockedVault();
    if (!this.consumeStepUpToken(stepUpToken)) {
      throw makeLockedError('Confirm your Master Passphrase to reveal the LAN Cluster Pairing Key.', 'STEP_UP_REQUIRED', 403);
    }
    return this.getClusterKey();
  }

  setClusterKey(newClusterKeyHex, { stepUpToken } = {}) {
    this._requireUnlockedVault();
    if (!this.consumeStepUpToken(stepUpToken)) {
      throw makeLockedError('Confirm your Master Passphrase to update the LAN Cluster Pairing Key.', 'STEP_UP_REQUIRED', 403);
    }
    const clean = String(newClusterKeyHex || '').trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(clean)) {
      throw new Error('Invalid LAN Cluster Pairing Key (must be a 64-character hex string copied from your other PC).');
    }
    if (!this.vault.security) {
      this.vault.security = this._makeEmptySecurity();
    }
    this.vault.security.clusterKey = clean;
    this._saveVault();
    this._syncLoggerRedaction();
    return clean;
  }

  /**
   * Encrypt an auxiliary recovery payload (e.g. emergency SDA recovery file) using the
   * unlocked vault DEK without exposing the DEK buffer outside ConfigStore.
   */
  encryptWithVaultKey(obj, aad = 'sas-sda-recovery-v1') {
    this._requireUnlockedVault();
    return encryptSecretsPayload(obj, this._dek, aad);
  }

  decryptWithVaultKey(envelope, expectedAad = 'sas-sda-recovery-v1') {
    this._requireUnlockedVault();
    return decryptSecretsPayload(envelope, this._dek, expectedAad);
  }

  // --- Vault 2FA (TOTP Authenticator App + Recovery Codes for New-Computer Protection) ---

  beginVault2faSetup() {
    this._requireUnlockedVault();
    const secretBase32 = generateTotpSecretBase32(20);
    this._pendingTotpSecret = secretBase32;
    logger.addRedactedValues([secretBase32]);
    const label = this.vault.accounts[0]?.username || 'Vault';
    return {
      secretBase32,
      otpauthUri: buildTotpOtpAuthUri({
        secretBase32,
        accountLabel: label,
        issuer: 'Steam Auto-Seller',
      }),
    };
  }

  confirmVault2faSetup(code) {
    this._requireUnlockedVault();
    if (!this._pendingTotpSecret) {
      throw new Error('No pending Vault 2FA setup found. Click Enable 2FA first.');
    }
    if (!verifyTotpCode(this._pendingTotpSecret, code)) {
      throw new Error('Invalid 6-digit authenticator code. Verify your phone clock and try again.');
    }

    const recoveryCodes = generateRecoveryCodes(8);
    const recoveryCodeHashes = recoveryCodes.map((c) => hashRecoveryCode(c));

    this.vault.security = {
      totpEnabled: true,
      totpSecret: this._pendingTotpSecret,
      totpEnrolledAt: new Date().toISOString(),
      recoveryCodeHashes,
    };
    this._pendingTotpSecret = null;
    this._diskTwoFactorEnabled = true;
    this._saveVault(this.vault);
    this._syncLoggerRedaction();

    return {
      enabled: true,
      recoveryCodes,
      vault: this.getVaultStatus(),
    };
  }

  disableVault2fa({ stepUpToken }) {
    this._requireUnlockedVault();
    if (!this.consumeStepUpToken(stepUpToken)) {
      throw makeLockedError('Step-up Master Passphrase verification is required.', 'STEP_UP_REQUIRED', 403);
    }
    this.vault.security = this._makeEmptySecurity();
    this._pendingTotpSecret = null;
    this._diskTwoFactorEnabled = false;
    this._saveVault(this.vault);
    return {
      enabled: false,
      vault: this.getVaultStatus(),
    };
  }

  // --- Cross-Computer / Cross-OS Full Encrypted Transfer Bundle (.sas-transfer.enc) ---

  exportTransferBundle({ stepUpToken, transferPassphrase, includeHistory = true } = {}) {
    this._requireUnlockedVault();
    if (!this.consumeStepUpToken(stepUpToken)) {
      throw makeLockedError('Step-up Master Passphrase verification is required.', 'STEP_UP_REQUIRED', 403);
    }
    this._validateNewPassphrase(transferPassphrase);
    logger.addRedactedValues([transferPassphrase]);

    const hasVaultTotp = Boolean(this.vault?.security?.totpEnabled && this.vault?.security?.totpSecret);
    const twoFactorMode = hasVaultTotp ? 'totp' : 'transfer_code';
    const transferCode = hasVaultTotp ? null : generateSixDigitTransferCode();
    if (transferCode) {
      logger.addRedactedValues([transferCode]);
    }

    const salt = crypto.randomBytes(32);
    const iv = crypto.randomBytes(12);
    const kdfParams = {
      alg: 'scrypt',
      N: this._scryptParams.N,
      r: this._scryptParams.r,
      p: this._scryptParams.p,
      maxmem: this._scryptParams.maxmem,
      salt: salt.toString('base64'),
    };

    // For transfer_code mode, cryptographically bind the 6-digit Transfer Code into scrypt key derivation!
    // Without the 6-digit code shown on the old PC, the bundle is mathematically undecryptable on the new PC.
    const kdfInput =
      twoFactorMode === 'transfer_code' ? `${transferPassphrase}\0${transferCode}` : transferPassphrase;

    const payloadObj = {
      version: 1,
      exportedAt: new Date().toISOString(),
      sourcePlatform: process.platform,
      vault: structuredClone(this.vault),
      config: structuredClone(this.config),
      history: includeHistory ? structuredClone(this.history) : null,
    };

    const key = deriveScryptKek(kdfInput, salt, kdfParams);
    const plaintext = Buffer.from(JSON.stringify(payloadObj), 'utf8');
    try {
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
      cipher.setAAD(Buffer.from(TRANSFER_AAD, 'utf8'));
      const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
      const tag = cipher.getAuthTag();

      const sdaCount = this.vault.accounts.filter((a) => Boolean(a.sharedSecret)).length;
      const summary = {
        accountCount: this.vault.accounts.length,
        sdaCount,
        timedSellCount: (this.config.timedSells || []).length,
        sourcePlatform: process.platform,
        includeHistory: Boolean(includeHistory),
        twoFactorMode,
      };

      const bundleObj = {
        format: 'sas-transfer-bundle',
        version: 1,
        exportedAt: payloadObj.exportedAt,
        sourcePlatform: process.platform,
        twoFactorMode, // 'totp' | 'transfer_code'
        kdf: kdfParams,
        cipher: {
          alg: 'aes-256-gcm',
          iv: iv.toString('base64'),
          tag: tag.toString('base64'),
          aad: TRANSFER_AAD,
          data: encrypted.toString('base64'),
        },
      };

      const dateTag = new Date().toISOString().slice(0, 10);
      return {
        filename: `steam-auto-seller-transfer-${dateTag}.sas-transfer.enc`,
        contentType: 'application/json; charset=utf-8',
        content: JSON.stringify(bundleObj, null, 2),
        twoFactorMode,
        transferCode,
        summary,
      };
    } finally {
      key.fill(0);
      plaintext.fill(0);
    }
  }

  importTransferBundle({ bundle, transferPassphrase, twoFactorCode, newMasterPassphrase = '' } = {}) {
    let parsedBundle;
    try {
      parsedBundle = typeof bundle === 'string' ? JSON.parse(bundle) : bundle;
    } catch {
      throw new Error('Transfer file is not valid JSON.');
    }

    if (
      !isPlainObject(parsedBundle) ||
      parsedBundle.format !== 'sas-transfer-bundle' ||
      parsedBundle.version !== 1
    ) {
      throw new Error('Invalid transfer bundle format (expected .sas-transfer.enc).');
    }
    if (
      !isPlainObject(parsedBundle.kdf) ||
      parsedBundle.kdf.alg !== 'scrypt' ||
      !isPlainObject(parsedBundle.cipher) ||
      parsedBundle.cipher.alg !== 'aes-256-gcm'
    ) {
      throw new Error('Unsupported transfer bundle encryption parameters.');
    }
    if (typeof transferPassphrase !== 'string' || !transferPassphrase) {
      throw new Error('Transfer passphrase is required.');
    }

    const twoFactorMode = parsedBundle.twoFactorMode === 'totp' ? 'totp' : 'transfer_code';
    const cleanCode = String(twoFactorCode ?? '').trim();
    if (!cleanCode) {
      throw makeLockedError(
        twoFactorMode === 'totp'
          ? 'Enter your 6-digit Vault Authenticator 2FA code (or a backup recovery code) to unlock this transfer on a new computer.'
          : 'Enter the 6-digit Transfer 2FA Code displayed on your old computer to decrypt and unlock this transfer.',
        'TWO_FACTOR_REQUIRED',
        403
      );
    }

    const salt = Buffer.from(String(parsedBundle.kdf.salt || ''), 'base64');
    const iv = Buffer.from(String(parsedBundle.cipher.iv || ''), 'base64');
    const tag = Buffer.from(String(parsedBundle.cipher.tag || ''), 'base64');
    const data = Buffer.from(String(parsedBundle.cipher.data || ''), 'base64');
    if (salt.length !== 32 || iv.length !== 12 || tag.length !== 16) {
      throw new Error('Transfer bundle cryptographic header is corrupt.');
    }

    const kdfInput =
      twoFactorMode === 'transfer_code'
        ? `${transferPassphrase}\0${cleanCode.replace(/\s+/g, '')}`
        : transferPassphrase;

    let key = null;
    let plaintext = null;
    let decrypted;
    try {
      key = deriveScryptKek(kdfInput, salt, parsedBundle.kdf);
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
      decipher.setAAD(Buffer.from(TRANSFER_AAD, 'utf8'));
      decipher.setAuthTag(tag);
      plaintext = Buffer.concat([decipher.update(data), decipher.final()]);
      decrypted = JSON.parse(plaintext.toString('utf8'));
    } catch {
      throw makeLockedError(
        twoFactorMode === 'transfer_code'
          ? 'Incorrect Transfer Passphrase or 6-digit Transfer 2FA Code.'
          : 'Incorrect Transfer Passphrase.',
        'TRANSFER_DECRYPT_FAILED',
        403
      );
    } finally {
      if (Buffer.isBuffer(key)) key.fill(0);
      if (Buffer.isBuffer(plaintext)) plaintext.fill(0);
    }

    if (!isPlainObject(decrypted) || !isPlainObject(decrypted.vault)) {
      throw new Error('Transfer bundle payload is missing vault data.');
    }

    const importedVault = this._normalizeVault(decrypted.vault);

    // If Vault TOTP 2FA was enabled on the source computer, verify the live 6-digit TOTP (or recovery code) BEFORE committing!
    if (twoFactorMode === 'totp' && importedVault.security?.totpEnabled) {
      const tfCheck = this._verifyVaultTwoFactorCode(importedVault.security, cleanCode);
      if (!tfCheck.ok) {
        throw makeLockedError(
          'Invalid 6-digit Vault 2FA code (or backup recovery code). Transfer aborted.',
          'INVALID_TWO_FACTOR_CODE',
          403
        );
      }
    }

    const finalMasterPass =
      typeof newMasterPassphrase === 'string' && newMasterPassphrase.length > 0
        ? newMasterPassphrase
        : transferPassphrase;
    this._validateNewPassphrase(finalMasterPass);
    logger.addRedactedValues([transferPassphrase, finalMasterPass]);

    // Build brand-new Vault v3 bound to THIS new computer's machineFingerprint!
    const newSalt = crypto.randomBytes(32);
    const newDek = crypto.randomBytes(32);
    const newVaultId = crypto.randomUUID();
    const newKdfMeta = {
      alg: 'scrypt',
      N: this._scryptParams.N,
      r: this._scryptParams.r,
      p: this._scryptParams.p,
      maxmem: this._scryptParams.maxmem,
      salt: newSalt.toString('base64'),
    };

    let newKek = null;
    try {
      newKek = deriveScryptKek(finalMasterPass, newSalt, newKdfMeta);
      const slot = wrapDekWithKek(newDek, newKek);
      const keySlots = [slot];
      const envelope = this._buildVaultV3Envelope(importedVault, newDek, newKdfMeta, keySlots, {
        vaultId: newVaultId,
        trustedMachineId: this._currentMachineId,
      });

      this._writeVaultEnvelopeWithRollingBackup(envelope);
      // Clean any legacy plaintext files if importing onto an older install
      shredAndUnlinkFile(this.KEY_PATH);
      shredAndUnlinkFile(this.SECRETS_PATH);

      if (Buffer.isBuffer(this._dek)) {
        this._dek.fill(0);
      }
      this._dek = newDek;
      this._kdfMeta = newKdfMeta;
      this._keySlots = keySlots;
      this._vaultId = newVaultId;
      this._trustedMachineId = this._currentMachineId;
      this._diskTwoFactorEnabled = Boolean(importedVault.security?.totpEnabled);
      this.vault = importedVault;
      this.vaultState = 'unlocked';
      this.vaultError = null;
      this._failedAttempts = 0;
      this._lockedUntilMs = 0;
      this.touchVaultActivity();
      this._syncLoggerRedaction();

      // Restore sanitized config.json (plugin rules, disabled plugins, timed sells, caps)
      // Keep this target PC's unique local nodeId, reset nodeName to this PC's hostname,
      // and give the newly-cloned PC a slightly lower default priority so the original PC
      // stays Primary if both are online (while this PC fails over automatically if PC #1 is off!).
      if (isPlainObject(decrypted.config)) {
        const localNodeId = this.getLocalNodeId();
        const sanitizedCfg = this._sanitizeConfigCandidate(deepMerge(DEFAULT_CONFIG, decrypted.config));
        const srcPriority = Number(sanitizedCfg.cluster?.priority ?? 100);
        sanitizedCfg.cluster.nodeId = localNodeId;
        sanitizedCfg.cluster.nodeName = '';
        sanitizedCfg.cluster.priority = Math.max(10, Math.min(90, srcPriority - 20));
        this._saveJson(this.CONFIG_PATH, sanitizedCfg);
        this.config = sanitizedCfg;
      }

      // Restore history.json if included
      if (isPlainObject(decrypted.history) && Array.isArray(decrypted.history.listings)) {
        this._saveJson(this.HISTORY_PATH, decrypted.history);
        this.history = structuredClone(decrypted.history);
      }

      // Enroll OS Quick-Unlock (Windows Hello / PIN / Linux auth) on this new computer automatically!
      this._syncOsQuickUnlockSlot();

      return {
        vault: this.getVaultStatus(),
        config: this.getConfig(),
        summary: {
          accountCount: importedVault.accounts.length,
          sdaCount: importedVault.accounts.filter((a) => Boolean(a.sharedSecret)).length,
          timedSellCount: (this.config.timedSells || []).length,
          sourcePlatform: decrypted.sourcePlatform || parsedBundle.sourcePlatform || 'unknown',
          targetPlatform: process.platform,
        },
      };
    } catch (err) {
      newDek.fill(0);
      throw err;
    } finally {
      if (Buffer.isBuffer(newKek)) newKek.fill(0);
    }
  }

  // --- Config Sanitization & Updates ---

  _sanitizeConfigCandidate(candidate) {
    const clean = {
      general: isPlainObject(candidate?.general)
        ? deepMerge(DEFAULT_CONFIG.general, candidate.general)
        : structuredClone(DEFAULT_CONFIG.general),
      confirmation: isPlainObject(candidate?.confirmation)
        ? deepMerge(DEFAULT_CONFIG.confirmation, candidate.confirmation)
        : structuredClone(DEFAULT_CONFIG.confirmation),
      pricing: isPlainObject(candidate?.pricing)
        ? deepMerge(DEFAULT_CONFIG.pricing, candidate.pricing)
        : structuredClone(DEFAULT_CONFIG.pricing),
      cluster: isPlainObject(candidate?.cluster)
        ? deepMerge(DEFAULT_CONFIG.cluster, candidate.cluster)
        : structuredClone(DEFAULT_CONFIG.cluster),
      plugins: isPlainObject(candidate?.plugins) ? deepMerge({}, candidate.plugins) : {},
      disabledPlugins: Array.isArray(candidate?.disabledPlugins) ? [...candidate.disabledPlugins] : [],
      timedSells: Array.isArray(candidate?.timedSells) ? [...candidate.timedSells] : [],
      timedSellDefaults: isPlainObject(candidate?.timedSellDefaults)
        ? structuredClone(candidate.timedSellDefaults)
        : null,
    };

    const g = clean.general;
    const info = getCurrencyInfo(g.currency || 1);
    g.currency = info.id;
    g.currencyCode = info.code;
    g.currencySymbol = info.symbol;
    g.currencyDecimals = info.decimals;
    g.currencySuffix = info.suffix;
    g.currencyAutoDetected = Boolean(g.currencyAutoDetected);
    g.dryRun = Boolean(g.dryRun);
    g.demoMode = Boolean(g.demoMode);
    g.autoSellEnabled = g.autoSellEnabled !== false;
    g.autoScheduleEnabled = Boolean(g.autoScheduleEnabled);
    g.scheduleIntervalMinutes = clampNum(g.scheduleIntervalMinutes, 5, 1440, 30);
    g.maxListingsPerRun = Math.round(clampNum(g.maxListingsPerRun, 1, 1000, 25));
    g.listingDelayMs = Math.round(clampNum(g.listingDelayMs, 500, 60000, 2500));
    g.priceLookupDelayMs = Math.round(clampNum(g.priceLookupDelayMs, 1000, 60000, 3200));
    g.priceCacheTtlMinutes = clampNum(g.priceCacheTtlMinutes, 1, 1440, 30);
    g.vaultAutoLockMinutes = Math.round(clampNum(g.vaultAutoLockMinutes, 0, 1440, 15));
    g.osUnlockEnabled = g.osUnlockEnabled !== false;

    const c = clean.confirmation;
    c.autoConfirmEnabled = Boolean(c.autoConfirmEnabled);
    c.autoConfirmMaxUsd = clampNum(c.autoConfirmMaxUsd, 0.01, 100000, 1.0);
    c.confirmPollIntervalSeconds = Math.round(clampNum(c.confirmPollIntervalSeconds, 10, 600, 20));
    c.allowAutoConfirmTrades = false; // Hard invariant
    c.onlyAutoConfirmOwnListings = c.onlyAutoConfirmOwnListings !== false;

    const p = clean.pricing;
    p.defaultStrategy = ALLOWED_STRATEGIES.has(p.defaultStrategy) ? p.defaultStrategy : 'week_max';
    p.lookbackDays = Math.round(clampNum(p.lookbackDays, 1, 90, 7));
    p.trimOutliers = Boolean(p.trimOutliers);
    p.minBuyerPriceUsd = clampNum(p.minBuyerPriceUsd, 0.01, 100000, 0.03);
    p.maxAutoSellPriceUsd = clampNum(p.maxAutoSellPriceUsd, 0.05, 1000000, 15.0);
    if (p.minBuyerPriceUsd > p.maxAutoSellPriceUsd) {
      p.maxAutoSellPriceUsd = p.minBuyerPriceUsd;
    }
    p.undercutCents = Math.round(clampNum(p.undercutCents, 1, 500, 1));

    const cl = clean.cluster;
    cl.enabled = cl.enabled !== false;
    const cleanNodeId = String(cl.nodeId || '').trim();
    cl.nodeId = /^[a-z0-9_-]{8,64}$/i.test(cleanNodeId) ? cleanNodeId : '';
    cl.nodeName = stripControlChars(String(cl.nodeName || '')).trim().slice(0, 64);
    cl.priority = Math.round(clampNum(cl.priority, 1, 1000, 100));
    cl.roleMode = cl.roleMode === 'standby_only' ? 'standby_only' : 'auto';
    cl.udpPort = Math.round(clampNum(cl.udpPort, 1024, 65535, 34567));
    cl.failoverTimeoutSec = Math.round(clampNum(cl.failoverTimeoutSec, 10, 300, 20));
    cl.peerIps = Array.isArray(cl.peerIps)
      ? Array.from(
          new Set(
            cl.peerIps
              .map((s) => stripControlChars(String(s || '')).trim())
              .filter((s) => /^[0-9a-zA-Z.:-]{3,64}$/.test(s))
          )
        ).slice(0, 16)
      : [];

    clean.disabledPlugins = Array.from(
      new Set(clean.disabledPlugins.map((id) => String(id).trim()).filter(Boolean))
    );
    clean.timedSells = clean.timedSells.map((j) => normalizeTimedSellJob(j));

    return clean;
  }

  ensurePluginDefaults(plugins) {
    let changed = false;
    const nextConfig = structuredClone(this.config);
    const disabledSet = new Set(nextConfig.disabledPlugins || []);

    for (const plugin of plugins) {
      const existing = nextConfig.plugins[plugin.id];
      const wasExplicitlyDisabled = existing?.enabled === false || disabledSet.has(plugin.id);

      if (!isPlainObject(existing)) {
        nextConfig.plugins[plugin.id] = structuredClone(plugin.defaultConfig);
        changed = true;
      } else {
        nextConfig.plugins[plugin.id] = deepMerge(plugin.defaultConfig, existing);
      }

      // Guarantee disabled plugins NEVER get re-enabled by defaults or updates
      if (wasExplicitlyDisabled) {
        nextConfig.plugins[plugin.id].enabled = false;
        disabledSet.add(plugin.id);
      }
    }

    const nextDisabled = Array.from(disabledSet);
    if (JSON.stringify(nextDisabled) !== JSON.stringify(nextConfig.disabledPlugins)) {
      nextConfig.disabledPlugins = nextDisabled;
      changed = true;
    }

    const sanitized = this._sanitizeConfigCandidate(nextConfig);
    if (changed || !fs.existsSync(this.CONFIG_PATH)) {
      this._saveJson(this.CONFIG_PATH, sanitized);
    }
    this.config = sanitized;
  }

  getConfig() {
    return structuredClone(this.config);
  }

  updateConfig(patch) {
    if (!isPlainObject(patch)) {
      throw new Error('Config update payload must be a plain object.');
    }

    const filteredPatch = {};
    for (const key of Object.keys(patch)) {
      if (!ALLOWED_TOP_LEVEL_CONFIG_KEYS.has(key)) continue;
      if (
        (key === 'general' || key === 'confirmation' || key === 'pricing' || key === 'plugins') &&
        patch[key] !== undefined &&
        !isPlainObject(patch[key])
      ) {
        throw new Error(`Config section "${key}" must be a plain object.`);
      }
      if ((key === 'disabledPlugins' || key === 'timedSells') && !Array.isArray(patch[key])) {
        throw new Error(`Config field "${key}" must be an array.`);
      }
      if (key === 'timedSellDefaults' && patch[key] !== null && !isPlainObject(patch[key])) {
        throw new Error('Config field "timedSellDefaults" must be an object or null.');
      }
      filteredPatch[key] = patch[key];
    }

    const merged = deepMerge(structuredClone(this.config), filteredPatch);
    const sanitized = this._sanitizeConfigCandidate(merged);
    this._saveJson(this.CONFIG_PATH, sanitized);
    this.config = sanitized;
    return this.getConfig();
  }

  applyDetectedCurrency(currencyId) {
    const info = getCurrencyInfo(currencyId);
    const prevId = this.config.general.currency;
    const changed = prevId !== info.id || !this.config.general.currencyAutoDetected;

    const nextConfig = structuredClone(this.config);
    nextConfig.general.currency = info.id;
    nextConfig.general.currencyCode = info.code;
    nextConfig.general.currencySymbol = info.symbol;
    nextConfig.general.currencyDecimals = info.decimals;
    nextConfig.general.currencySuffix = info.suffix;
    nextConfig.general.currencyAutoDetected = true;

    if (changed) {
      this._saveJson(this.CONFIG_PATH, nextConfig);
    }
    this.config = nextConfig;
    return prevId !== info.id;
  }

  updatePluginConfig(pluginId, pluginConfig) {
    if (typeof pluginId !== 'string' || !/^[a-z0-9_-]{1,40}$/i.test(pluginId.trim())) {
      throw new Error('Invalid plugin ID.');
    }
    if (!isPlainObject(pluginConfig)) {
      throw new Error('Plugin config must be a plain object.');
    }
    const cleanId = pluginId.trim();
    const nextConfig = structuredClone(this.config);
    const existing = isPlainObject(nextConfig.plugins[cleanId]) ? nextConfig.plugins[cleanId] : {};
    const merged = deepMerge(existing, pluginConfig);
    nextConfig.plugins[cleanId] = merged;

    const disabledSet = new Set(nextConfig.disabledPlugins || []);
    if (merged.enabled === false) {
      disabledSet.add(cleanId);
    } else if (merged.enabled === true) {
      disabledSet.delete(cleanId);
    }
    nextConfig.disabledPlugins = Array.from(disabledSet);

    const sanitized = this._sanitizeConfigCandidate(nextConfig);
    this._saveJson(this.CONFIG_PATH, sanitized);
    this.config = sanitized;
    return structuredClone(this.config.plugins[cleanId]);
  }

  // --- Timed Sell Jobs CRUD ---
  getTimedSells() {
    return structuredClone(this.config.timedSells || []);
  }

  getTimedSellById(jobId) {
    const found = (this.config.timedSells || []).find((j) => j.id === jobId) || null;
    return found ? structuredClone(found) : null;
  }

  upsertTimedSell(rawJob) {
    const normalized = normalizeTimedSellJob(rawJob);
    const nextConfig = structuredClone(this.config);
    const idx = nextConfig.timedSells.findIndex((j) => j.id === normalized.id);
    if (idx >= 0) {
      const existing = nextConfig.timedSells[idx];
      nextConfig.timedSells[idx] = {
        ...normalized,
        lastRunAt: existing.lastRunAt,
        lastRunStatus: existing.lastRunStatus,
        lastRunSummary: existing.lastRunSummary,
      };
    } else {
      nextConfig.timedSells.push(normalized);
    }
    nextConfig.timedSellDefaults = {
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
      unattendedMode: normalized.unattendedMode,
      shutdownMode: normalized.shutdownMode,
      autoStartWithWindowsTask: normalized.autoStartWithWindowsTask,
      enabled: normalized.enabled,
    };

    this._saveJson(this.CONFIG_PATH, nextConfig);
    this.config = nextConfig;
    return this.getTimedSellById(normalized.id);
  }

  updateTimedSellRunState(jobId, { lastRunAt, lastRunStatus, lastRunSummary, enabled } = {}) {
    const nextConfig = structuredClone(this.config);
    const job = nextConfig.timedSells.find((j) => j.id === jobId);
    if (!job) return null;
    if (lastRunAt !== undefined) job.lastRunAt = lastRunAt;
    if (lastRunStatus !== undefined) job.lastRunStatus = lastRunStatus;
    if (lastRunSummary !== undefined) job.lastRunSummary = lastRunSummary;
    if (enabled !== undefined) job.enabled = Boolean(enabled);
    this._saveJson(this.CONFIG_PATH, nextConfig);
    this.config = nextConfig;
    return structuredClone(job);
  }

  deleteTimedSell(jobId) {
    const nextConfig = structuredClone(this.config);
    const before = nextConfig.timedSells.length;
    nextConfig.timedSells = nextConfig.timedSells.filter((j) => j.id !== jobId);
    if (nextConfig.timedSells.length !== before) {
      this._saveJson(this.CONFIG_PATH, nextConfig);
      this.config = nextConfig;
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
        hasRevocationCode: false,
        fullyEnrolled: false,
        sdaManaged: false,
        enrolledAt: null,
        enrollmentState: null,
        serialNumber: '',
        archivedAuthenticatorCount: 0,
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
      hasRevocationCode: Boolean(acc.revocationCode),
      fullyEnrolled: Boolean(acc.fullyEnrolled),
      sdaManaged: Boolean(acc.sdaManaged),
      enrolledAt: acc.enrolledAt || null,
      enrollmentState: acc.enrollmentState || null,
      serialNumber: acc.serialNumber || '',
      archivedAuthenticatorCount: Array.isArray(acc.archivedAuthenticators)
        ? acc.archivedAuthenticators.length
        : 0,
      deviceId: acc.deviceId || '',
      steamId: acc.steamId || '',
      encryptedAtRest: true,
    };
  }

  getActiveAccountId() {
    return this.vault.activeAccountId;
  }

  _findAccountInternal(accountId = null) {
    const targetId = accountId || this.vault.activeAccountId;
    if (!targetId) return null;
    return this.vault.accounts.find((a) => a.id === targetId) || null;
  }

  getAccountRaw(accountId = null) {
    const found = this._findAccountInternal(accountId);
    return found ? structuredClone(found) : null;
  }

  getAllAccountsRaw() {
    return structuredClone(this.vault.accounts);
  }

  getAllSafeAccounts() {
    return {
      activeAccountId: this.vault.activeAccountId,
      accounts: this.vault.accounts.map((a) => this._toSafeAccount(a)),
    };
  }

  getSecrets(accountId = null) {
    const acc = this._findAccountInternal(accountId);
    if (!acc) return { id: null, ...structuredClone(EMPTY_ACCOUNT_FIELDS) };
    return structuredClone(acc);
  }

  getSafeAccountInfo(accountId = null) {
    return this._toSafeAccount(this._findAccountInternal(accountId));
  }

  setActiveAccount(accountId) {
    this._requireUnlockedVault();
    const found = this.vault.accounts.find((a) => a.id === accountId);
    if (!found) {
      throw new Error(`Account "${accountId}" not found.`);
    }
    this.vault.activeAccountId = found.id;
    this._saveVault();
    return this.getAllSafeAccounts();
  }

  addAccount(data = {}, { setActive = true } = {}) {
    this._requireUnlockedVault();
    const safeData = isPlainObject(data) ? data : {};
    const id = `acc-${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`;
    const acc = {
      id,
      ...structuredClone(EMPTY_ACCOUNT_FIELDS),
      label: stripControlChars(
        safeData.label || safeData.username || `Account ${this.vault.accounts.length + 1}`
      )
        .trim()
        .slice(0, 80),
    };

    for (const k of ACCOUNT_STRING_FIELDS) {
      if (k === 'label') continue;
      if (safeData[k] !== undefined && safeData[k] !== null && safeData[k] !== '••••••••') {
        acc[k] = String(safeData[k]);
      }
    }
    if (safeData.fullyEnrolled !== undefined) acc.fullyEnrolled = Boolean(safeData.fullyEnrolled);
    if (safeData.sdaManaged !== undefined) acc.sdaManaged = Boolean(safeData.sdaManaged);
    if (typeof safeData.enrolledAt === 'string') acc.enrolledAt = safeData.enrolledAt;
    if (typeof safeData.enrollmentState === 'string' || safeData.enrollmentState === null) {
      acc.enrollmentState = safeData.enrollmentState;
    }
    if (Array.isArray(safeData.archivedAuthenticators)) {
      acc.archivedAuthenticators = structuredClone(safeData.archivedAuthenticators);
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
    this._requireUnlockedVault();
    if (!isPlainObject(patch)) {
      throw new Error('Account update patch must be a plain object.');
    }
    const acc = this.vault.accounts.find((a) => a.id === accountId);
    if (!acc) {
      throw new Error(`Account "${accountId}" not found.`);
    }

    const prevUsername = String(acc.username || '').trim().toLowerCase();
    const prevPassword = String(acc.password || '');

    for (const key of ACCOUNT_STRING_FIELDS) {
      if (patch[key] === undefined || patch[key] === null) continue;
      if (typeof patch[key] === 'string' && patch[key] === '••••••••') continue;

      // Preserve existing password when edit form sends empty string unless clearPassword is explicitly true
      if (key === 'password' && patch.password === '' && patch.clearPassword !== true) {
        continue;
      }

      if (key === 'label') {
        acc.label = stripControlChars(patch.label).trim().slice(0, 80);
      } else {
        acc[key] = String(patch[key]);
      }
    }

    if (patch.clearPassword === true) {
      acc.password = '';
    }

    if (patch.fullyEnrolled !== undefined) acc.fullyEnrolled = Boolean(patch.fullyEnrolled);
    if (patch.sdaManaged !== undefined) acc.sdaManaged = Boolean(patch.sdaManaged);
    if (patch.enrolledAt !== undefined) {
      acc.enrolledAt = typeof patch.enrolledAt === 'string' ? patch.enrolledAt : null;
    }
    if (patch.enrollmentState !== undefined) {
      acc.enrollmentState = typeof patch.enrollmentState === 'string' ? patch.enrollmentState : null;
    }
    if (Array.isArray(patch.archivedAuthenticators)) {
      acc.archivedAuthenticators = structuredClone(patch.archivedAuthenticators);
    }

    const nextUsername = String(acc.username || '').trim().toLowerCase();
    const nextPassword = String(acc.password || '');
    const usernameChanged = patch.username !== undefined && nextUsername !== prevUsername;
    const passwordChanged =
      (patch.clearPassword === true && prevPassword !== '') ||
      (patch.password !== undefined &&
        patch.password !== '••••••••' &&
        patch.password !== '' &&
        nextPassword !== prevPassword);

    // Never reuse an old account's refreshToken / steamId after changing username or password
    if ((usernameChanged || passwordChanged) && patch.refreshToken === undefined) {
      acc.refreshToken = '';
      if (patch.mobileRefreshToken === undefined) {
        acc.mobileRefreshToken = '';
      }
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
   * Updates the specified account (throws if an explicit nonexistent accountId is passed),
   * or updates the active account (creating one only when accountId is omitted and vault is empty).
   */
  updateSecrets(patch = {}, accountId = null) {
    this._requireUnlockedVault();
    const hasExplicitId = accountId !== null && accountId !== undefined && String(accountId).trim() !== '';
    if (hasExplicitId) {
      const target = this.vault.accounts.find((a) => a.id === accountId);
      if (!target) {
        throw new Error(`Account "${accountId}" not found.`);
      }
      return this.updateAccount(target.id, patch);
    }

    const active = this._findAccountInternal(null);
    if (!active) {
      return this.addAccount(patch, { setActive: true });
    }
    return this.updateAccount(active.id, patch);
  }

  deleteAccount(accountId) {
    this._requireUnlockedVault();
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
    this._requireUnlockedVault();

    let parsed;
    if (typeof maFileJson === 'string') {
      try {
        parsed = JSON.parse(maFileJson);
      } catch {
        throw new Error('Invalid .maFile: could not parse JSON.');
      }
    } else {
      parsed = maFileJson;
    }

    if (!isPlainObject(parsed)) {
      throw new Error('Invalid .maFile: expected a JSON object.');
    }

    const hasShared = parsed.shared_secret !== undefined && parsed.shared_secret !== null && parsed.shared_secret !== '';
    const hasIdentity =
      parsed.identity_secret !== undefined && parsed.identity_secret !== null && parsed.identity_secret !== '';
    if (!hasShared && !hasIdentity) {
      throw new Error('Invalid .maFile: missing shared_secret and identity_secret.');
    }

    const updates = {};
    if (typeof label === 'string' && label.trim()) {
      updates.label = stripControlChars(label).trim().slice(0, 80);
    }

    if (parsed.account_name !== undefined && parsed.account_name !== null && parsed.account_name !== '') {
      if (typeof parsed.account_name !== 'string') {
        throw new Error('Invalid .maFile: account_name must be a string.');
      }
      updates.username = stripControlChars(parsed.account_name).trim();
      if (!updates.label && updates.username) {
        updates.label = updates.username;
      }
    }

    if (hasShared) {
      updates.sharedSecret = validateBase64Secret(parsed.shared_secret, 'shared_secret');
    }
    if (hasIdentity) {
      updates.identitySecret = validateBase64Secret(parsed.identity_secret, 'identity_secret');
    }

    if (parsed.device_id !== undefined && parsed.device_id !== null && parsed.device_id !== '') {
      if (typeof parsed.device_id !== 'string') {
        throw new Error('Invalid .maFile: device_id must be a string.');
      }
      updates.deviceId = parsed.device_id.trim();
    }

    if (parsed.revocation_code !== undefined && parsed.revocation_code !== null && parsed.revocation_code !== '') {
      if (typeof parsed.revocation_code !== 'string') {
        throw new Error('Invalid .maFile: revocation_code must be a string.');
      }
      updates.revocationCode = parsed.revocation_code.trim();
    }

    if (parsed.serial_number !== undefined && parsed.serial_number !== null && parsed.serial_number !== '') {
      updates.serialNumber = String(parsed.serial_number).trim();
    }
    if (parsed.token_gid !== undefined && parsed.token_gid !== null && parsed.token_gid !== '') {
      updates.tokenGid = String(parsed.token_gid).trim();
    }
    if (parsed.secret_1 !== undefined && parsed.secret_1 !== null && parsed.secret_1 !== '') {
      if (typeof parsed.secret_1 !== 'string') {
        throw new Error('Invalid .maFile: secret_1 must be a string.');
      }
      updates.secret1 = parsed.secret_1.trim();
    }
    if (parsed.uri !== undefined && parsed.uri !== null && parsed.uri !== '') {
      if (typeof parsed.uri !== 'string') {
        throw new Error('Invalid .maFile: uri must be a string.');
      }
      updates.uri = parsed.uri.trim();
    }
    if (parsed.server_time !== undefined && parsed.server_time !== null && parsed.server_time !== '') {
      updates.serverTime = String(parsed.server_time).trim();
    }

    updates.fullyEnrolled = parsed.fully_enrolled !== false;

    if (isPlainObject(parsed.Session) && parsed.Session.SteamID !== undefined && parsed.Session.SteamID !== null) {
      const sid = String(parsed.Session.SteamID).trim();
      if (sid) updates.steamId = sid;
    }

    if (accountId) {
      return this.updateAccount(accountId, updates);
    }

    if (!createNew) {
      const existing = this.vault.accounts.find(
        (a) =>
          (updates.username &&
            typeof a.username === 'string' &&
            a.username.toLowerCase() === updates.username.toLowerCase()) ||
          (updates.steamId && a.steamId === updates.steamId)
      );
      if (existing) {
        this.vault.activeAccountId = existing.id;
        return this.updateAccount(existing.id, updates);
      }
      const active = this._findAccountInternal(null);
      if (active && !active.username && !active.sharedSecret) {
        return this.updateAccount(active.id, updates);
      }
    }

    return this.addAccount(updates, { setActive: true });
  }

  clearSecrets(accountId = null) {
    this._requireUnlockedVault();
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
    return structuredClone(this.history);
  }

  recordListing(entry) {
    const active = this._findAccountInternal(null);
    const record = {
      id: `lst-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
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

    this._saveJson(this.HISTORY_PATH, this.history);
    return structuredClone(record);
  }

  recordConfirmation(entry) {
    const active = this._findAccountInternal(null);
    const record = {
      id: `cnf-${Date.now()}-${crypto.randomBytes(4).toString('hex')}`,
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

    this._saveJson(this.HISTORY_PATH, this.history);
    return structuredClone(record);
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
    this._saveJson(this.HISTORY_PATH, this.history);
    return this.getHistory();
  }
}

export const configStore = new ConfigStore();
