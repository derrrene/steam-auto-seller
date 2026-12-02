import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { logger } from './logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_DIR = path.resolve(__dirname, '../../data');

const SAFE_JOB_ID_REGEX = /^[a-zA-Z0-9_-]{3,40}$/;
const SAFE_ACCOUNT_ID_REGEX = /^[a-zA-Z0-9_-]{3,48}$/;
const FILE_PREFIX = 'runner-';
const FILE_SUFFIX = '.dpapi';
const UNLINK_FILE_PREFIX = 'sda-unlink-';
const UNLINK_INDEX_FILE = 'sda-unlink-index.json';
const OS_UNLOCK_SLOT_FILE = 'vault-os-slot.dpapi';

const PS_PROTECT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Security',
  '$inText = [Console]::In.ReadToEnd().Trim()',
  "if (-not $inText) { throw 'Empty input' }",
  '$bytes = [Convert]::FromBase64String($inText)',
  "$entropy = [Text.Encoding]::UTF8.GetBytes('steam-auto-seller-runner-v1')",
  '$protected = [System.Security.Cryptography.ProtectedData]::Protect($bytes, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($protected))',
].join('; ');

const PS_UNPROTECT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.Security',
  '$inText = [Console]::In.ReadToEnd().Trim()',
  "if (-not $inText) { throw 'Empty input' }",
  '$bytes = [Convert]::FromBase64String($inText)',
  "$entropy = [Text.Encoding]::UTF8.GetBytes('steam-auto-seller-runner-v1')",
  '$plain = [System.Security.Cryptography.ProtectedData]::Unprotect($bytes, $entropy, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)',
  '[Console]::Out.Write([Convert]::ToBase64String($plain))',
].join('; ');

function validateJobId(jobId) {
  const id = String(jobId || '').trim();
  if (!SAFE_JOB_ID_REGEX.test(id)) {
    throw new Error('Invalid timed-sell job ID for runner token.');
  }
  return id;
}

function validateAccountId(accountId) {
  const id = String(accountId || '').trim();
  if (!SAFE_ACCOUNT_ID_REGEX.test(id)) {
    throw new Error('Invalid account ID for emergency unlink token.');
  }
  return id;
}

/**
 * Strictly extract ONLY the least-privilege fields needed to remove Steam Guard 2FA
 * without requiring a Master Passphrase or Steam password (for Lock-Screen & Uninstaller recovery).
 * NEVER stores Steam password, sharedSecret, identitySecret, secret1, or SteamClient refreshToken!
 */
export function sanitizeEmergencyUnlinkPayload(payload = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Emergency unlink token payload must be an object.');
  }

  const accountId = validateAccountId(payload.accountId);
  const mobileRefreshToken =
    typeof payload.mobileRefreshToken === 'string' ? payload.mobileRefreshToken.trim() : '';
  const revocationCode =
    typeof payload.revocationCode === 'string' ? payload.revocationCode.trim().toUpperCase() : '';

  if (!mobileRefreshToken) {
    throw new Error('Emergency unlink token requires a Steam MobileApp refresh token.');
  }
  if (!/^R[0-9A-Z]{4,12}$/.test(revocationCode)) {
    throw new Error('Emergency unlink token requires a valid Steam revocation code (e.g. R12345).');
  }

  return {
    version: 1,
    accountId,
    label: typeof payload.label === 'string' ? payload.label.trim().slice(0, 80) : '',
    username: typeof payload.username === 'string' ? payload.username.trim().slice(0, 80) : '',
    steamId: typeof payload.steamId === 'string' ? payload.steamId.trim().slice(0, 32) : '',
    mobileRefreshToken,
    revocationCode,
    updatedAt: new Date().toISOString(),
  };
}

function sleepSyncMs(ms) {
  const buf = new SharedArrayBuffer(4);
  const view = new Int32Array(buf);
  Atomics.wait(view, 0, 0, ms);
}

function writeAtomicDurable(filePath, content) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmpPath, 'wx', 0o600);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;

    let lastErr = null;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        fs.renameSync(tmpPath, filePath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (err && (err.code === 'EPERM' || err.code === 'EBUSY' || err.code === 'EACCES') && attempt < 4) {
          sleepSyncMs(30 * (attempt + 1));
          continue;
        }
        throw err;
      }
    }
    if (lastErr) throw lastErr;
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(filePath, 0o600);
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
    if (fs.existsSync(tmpPath)) {
      try {
        fs.unlinkSync(tmpPath);
      } catch {}
    }
  }
}

function shredAndUnlink(filePath) {
  if (!fs.existsSync(filePath)) return false;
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
    // Best-effort zeroization before unlink
  }
  try {
    fs.unlinkSync(filePath);
    return true;
  } catch {
    return false;
  }
}

/**
 * Strictly extract only least-privilege fields allowed for unattended timed-sell runs.
 * NEVER stores Steam password, sharedSecret, revocationCode, secret1, or full .maFile fields.
 */
function sanitizeScopedPayload(payload = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error('Scoped runner token payload must be an object.');
  }

  const mode = payload.mode === 'list_and_confirm' ? 'list_and_confirm' : 'list_only';
  const accountId = typeof payload.accountId === 'string' ? payload.accountId.trim() : '';
  const refreshToken = typeof payload.refreshToken === 'string' ? payload.refreshToken.trim() : '';

  if (!accountId) {
    throw new Error('Scoped runner token requires accountId.');
  }
  if (!refreshToken) {
    throw new Error('Scoped runner token requires a Steam refreshToken. Sign in once first.');
  }

  const sanitized = {
    version: 1,
    mode,
    accountId,
    steamId: typeof payload.steamId === 'string' ? payload.steamId.trim() : '',
    label: typeof payload.label === 'string' ? payload.label.trim().slice(0, 80) : '',
    refreshToken,
    updatedAt: new Date().toISOString(),
  };

  if (mode === 'list_and_confirm') {
    const identitySecret =
      typeof payload.identitySecret === 'string' ? payload.identitySecret.trim() : '';
    if (!identitySecret) {
      throw new Error(
        'Mode list_and_confirm requires identitySecret. Import .maFile or enable Built-in SDA first.'
      );
    }
    sanitized.identitySecret = identitySecret;
    sanitized.deviceId = typeof payload.deviceId === 'string' ? payload.deviceId.trim() : '';
  }

  return sanitized;
}

export class RunnerTokenStore {
  constructor({ dataDir = DEFAULT_DATA_DIR, platform = process.platform } = {}) {
    this.dataDir = dataDir;
    this.platform = platform;
    this._cachedSupport = null;
  }

  _dpapiFilePath(jobId) {
    const safeId = validateJobId(jobId);
    return path.join(this.dataDir, `${FILE_PREFIX}${safeId}${FILE_SUFFIX}`);
  }

  _probeLinuxSecretTool() {
    if (!process.env.DBUS_SESSION_BUS_ADDRESS) {
      return {
        supported: false,
        backend: 'none',
        reason: 'Headless Linux session (no D-Bus keyring session available).',
      };
    }
    const probe = spawnSync('sh', ['-c', 'command -v secret-tool >/dev/null 2>&1'], {
      timeout: 3000,
      stdio: 'ignore',
    });
    if (probe.status !== 0) {
      return {
        supported: false,
        backend: 'none',
        reason: 'libsecret secret-tool is not installed.',
      };
    }
    return {
      supported: true,
      backend: 'linux_libsecret',
      reason: null,
    };
  }

  _probeWindowsDpapi() {
    const probe = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', 'Add-Type -AssemblyName System.Security; Write-Output OK'],
      {
        encoding: 'utf8',
        timeout: 8000,
        windowsHide: true,
      }
    );
    if (probe.status === 0 && String(probe.stdout || '').includes('OK')) {
      return {
        supported: true,
        backend: 'windows_dpapi',
        reason: null,
      };
    }
    return {
      supported: false,
      backend: 'none',
      reason: 'Windows DPAPI (PowerShell System.Security) is unavailable.',
    };
  }

  getSupportInfo() {
    if (this._cachedSupport) return { ...this._cachedSupport };
    if (this.platform === 'win32') {
      this._cachedSupport = this._probeWindowsDpapi();
    } else if (this.platform === 'linux') {
      this._cachedSupport = this._probeLinuxSecretTool();
    } else {
      this._cachedSupport = {
        supported: false,
        backend: 'none',
        reason: `Scoped unattended runner token storage is not supported on ${this.platform}.`,
      };
    }
    return { ...this._cachedSupport };
  }

  isSupported() {
    return this.getSupportInfo().supported;
  }

  _dpapiProtect(plaintextUtf8) {
    const inputB64 = Buffer.from(plaintextUtf8, 'utf8').toString('base64');
    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', PS_PROTECT_SCRIPT],
      {
        input: inputB64,
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      }
    );
    if (res.error) {
      throw new Error(`Windows DPAPI protect failed: ${res.error.message}`);
    }
    if (res.status !== 0) {
      throw new Error(`Windows DPAPI protect failed: ${String(res.stderr || 'Unknown error').trim()}`);
    }
    const outB64 = String(res.stdout || '').trim();
    if (!outB64) {
      throw new Error('Windows DPAPI protect returned empty output.');
    }
    return outB64;
  }

  _dpapiUnprotect(protectedB64) {
    const res = spawnSync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', PS_UNPROTECT_SCRIPT],
      {
        input: String(protectedB64 || '').trim(),
        encoding: 'utf8',
        timeout: 15000,
        windowsHide: true,
        maxBuffer: 1024 * 1024,
      }
    );
    if (res.error) {
      throw new Error(`Windows DPAPI unprotect failed: ${res.error.message}`);
    }
    if (res.status !== 0) {
      throw new Error(`Windows DPAPI unprotect failed: ${String(res.stderr || 'Unknown error').trim()}`);
    }
    const plainB64 = String(res.stdout || '').trim();
    if (!plainB64) {
      throw new Error('Windows DPAPI unprotect returned empty output.');
    }
    return Buffer.from(plainB64, 'base64').toString('utf8');
  }

  saveScopedToken(jobId, payload) {
    const safeId = validateJobId(jobId);
    const support = this.getSupportInfo();
    if (!support.supported) {
      throw new Error(support.reason || 'Scoped unattended runner tokens are not supported on this system.');
    }

    const sanitized = sanitizeScopedPayload(payload);
    logger.addRedactedValues([sanitized.refreshToken, sanitized.identitySecret].filter(Boolean));
    const jsonText = JSON.stringify(sanitized);

    if (support.backend === 'windows_dpapi') {
      const protectedB64 = this._dpapiProtect(jsonText);
      const envelope = JSON.stringify(
        {
          version: 1,
          backend: 'windows_dpapi',
          scope: 'CurrentUser',
          jobId: safeId,
          mode: sanitized.mode,
          data: protectedB64,
        },
        null,
        2
      );
      writeAtomicDurable(this._dpapiFilePath(safeId), envelope);
      return { saved: true, jobId: safeId, mode: sanitized.mode, backend: support.backend };
    }

    if (support.backend === 'linux_libsecret') {
      const res = spawnSync(
        'secret-tool',
        [
          'store',
          `--label=Steam Auto-Seller Timed Runner (${safeId})`,
          'application',
          'steam-auto-seller',
          'service',
          'runner-token',
          'job_id',
          safeId,
        ],
        {
          input: jsonText,
          encoding: 'utf8',
          timeout: 10000,
        }
      );
      if (res.error || res.status !== 0) {
        throw new Error(
          `Failed to store runner token in Linux keyring: ${res.error?.message || String(res.stderr || '').trim()}`
        );
      }
      return { saved: true, jobId: safeId, mode: sanitized.mode, backend: support.backend };
    }

    throw new Error('Unsupported runner token backend.');
  }

  loadScopedToken(jobId) {
    const safeId = validateJobId(jobId);
    const support = this.getSupportInfo();
    if (!support.supported) return null;

    if (support.backend === 'windows_dpapi') {
      const filePath = this._dpapiFilePath(safeId);
      if (!fs.existsSync(filePath)) return null;
      let raw;
      try {
        raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      } catch (err) {
        logger.warn('vault', `Corrupt scoped runner token file for job "${safeId}": ${err.message}`);
        return null;
      }
      if (!raw || typeof raw.data !== 'string' || !raw.data) return null;
      try {
        const plainJson = this._dpapiUnprotect(raw.data);
        const parsed = sanitizeScopedPayload(JSON.parse(plainJson));
        logger.addRedactedValues([parsed.refreshToken, parsed.identitySecret].filter(Boolean));
        return parsed;
      } catch (err) {
        logger.warn('vault', `Could not decrypt scoped runner token for job "${safeId}": ${err.message}`);
        return null;
      }
    }

    if (support.backend === 'linux_libsecret') {
      const res = spawnSync(
        'secret-tool',
        ['lookup', 'application', 'steam-auto-seller', 'service', 'runner-token', 'job_id', safeId],
        {
          encoding: 'utf8',
          timeout: 10000,
        }
      );
      if (res.error || res.status !== 0 || !res.stdout) return null;
      try {
        const parsed = sanitizeScopedPayload(JSON.parse(String(res.stdout).trim()));
        logger.addRedactedValues([parsed.refreshToken, parsed.identitySecret].filter(Boolean));
        return parsed;
      } catch (err) {
        logger.warn('vault', `Invalid scoped runner token in keyring for job "${safeId}": ${err.message}`);
        return null;
      }
    }

    return null;
  }

  deleteScopedToken(jobId) {
    const safeId = validateJobId(jobId);
    if (this.platform === 'win32') {
      return shredAndUnlink(this._dpapiFilePath(safeId));
    }
    const support = this.getSupportInfo();
    if (support.backend === 'linux_libsecret') {
      const res = spawnSync(
        'secret-tool',
        ['clear', 'application', 'steam-auto-seller', 'service', 'runner-token', 'job_id', safeId],
        {
          encoding: 'utf8',
          timeout: 10000,
        }
      );
      return !res.error && res.status === 0;
    }
    return false;
  }

  listJobIds() {
    if (this.platform === 'win32') {
      if (!fs.existsSync(this.dataDir)) return [];
      const ids = [];
      try {
        for (const name of fs.readdirSync(this.dataDir)) {
          if (name.startsWith(FILE_PREFIX) && name.endsWith(FILE_SUFFIX)) {
            const id = name.slice(FILE_PREFIX.length, -FILE_SUFFIX.length);
            if (SAFE_JOB_ID_REGEX.test(id)) {
              ids.push(id);
            }
          }
        }
      } catch {
        return [];
      }
      return ids.sort();
    }

    const support = this.getSupportInfo();
    if (support.backend === 'linux_libsecret') {
      const res = spawnSync(
        'secret-tool',
        ['search', '--all', 'application', 'steam-auto-seller', 'service', 'runner-token'],
        {
          encoding: 'utf8',
          timeout: 10000,
        }
      );
      if (res.error || res.status !== 0) return [];
      const text = `${res.stdout || ''}\n${res.stderr || ''}`;
      const ids = new Set();
      for (const line of text.split(/\r?\n/)) {
        const m = line.match(/^\s*attribute\.job_id\s*=\s*(.+)\s*$/);
        if (m && SAFE_JOB_ID_REGEX.test(m[1].trim())) {
          ids.add(m[1].trim());
        }
      }
      return Array.from(ids).sort();
    }

    return [];
  }

  deleteAllScopedTokens() {
    const ids = this.listJobIds();
    let deleted = 0;
    for (const id of ids) {
      if (this.deleteScopedToken(id)) deleted += 1;
    }
    return deleted;
  }

  // --- OS-Protected Emergency SDA Unlink Tokens (Lock-Screen & Uninstaller Passwordless Removal) ---

  _unlinkDpapiPath(accountId) {
    const safeId = validateAccountId(accountId);
    return path.join(this.dataDir, `${UNLINK_FILE_PREFIX}${safeId}${FILE_SUFFIX}`);
  }

  _unlinkIndexPath() {
    return path.join(this.dataDir, UNLINK_INDEX_FILE);
  }

  _readUnlinkIndex() {
    const idxPath = this._unlinkIndexPath();
    if (!fs.existsSync(idxPath)) return {};
    try {
      const parsed = JSON.parse(fs.readFileSync(idxPath, 'utf8'));
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      return {};
    }
  }

  _writeUnlinkIndex(indexObj) {
    const idxPath = this._unlinkIndexPath();
    const keys = Object.keys(indexObj || {});
    if (keys.length === 0) {
      shredAndUnlink(idxPath);
      return;
    }
    writeAtomicDurable(idxPath, JSON.stringify(indexObj, null, 2));
  }

  saveEmergencyUnlinkToken(accountId, payload) {
    const safeId = validateAccountId(accountId);
    const support = this.getSupportInfo();
    if (!support.supported) {
      return { saved: false, reason: support.reason || 'OS secure token storage unavailable.' };
    }

    const sanitized = sanitizeEmergencyUnlinkPayload({ ...payload, accountId: safeId });
    logger.addRedactedValues([sanitized.mobileRefreshToken, sanitized.revocationCode].filter(Boolean));
    const jsonText = JSON.stringify(sanitized);

    const safeMeta = {
      accountId: safeId,
      label: sanitized.label || sanitized.username || safeId,
      username: sanitized.username,
      steamId: sanitized.steamId,
      updatedAt: sanitized.updatedAt,
    };

    if (support.backend === 'windows_dpapi') {
      const protectedB64 = this._dpapiProtect(jsonText);
      const envelope = JSON.stringify(
        {
          version: 1,
          backend: 'windows_dpapi',
          scope: 'CurrentUser',
          kind: 'sda_emergency_unlink',
          ...safeMeta,
          data: protectedB64,
        },
        null,
        2
      );
      writeAtomicDurable(this._unlinkDpapiPath(safeId), envelope);
      const idx = this._readUnlinkIndex();
      idx[safeId] = safeMeta;
      this._writeUnlinkIndex(idx);
      return { saved: true, accountId: safeId, backend: support.backend };
    }

    if (support.backend === 'linux_libsecret') {
      const res = spawnSync(
        'secret-tool',
        [
          'store',
          `--label=Steam Auto-Seller Emergency SDA Unlink (${safeMeta.label})`,
          'application',
          'steam-auto-seller',
          'service',
          'sda-unlink',
          'account_id',
          safeId,
        ],
        {
          input: jsonText,
          encoding: 'utf8',
          timeout: 10000,
        }
      );
      if (res.error || res.status !== 0) {
        return {
          saved: false,
          reason: `Failed to store emergency unlink token in Linux keyring: ${
            res.error?.message || String(res.stderr || '').trim()
          }`,
        };
      }
      const idx = this._readUnlinkIndex();
      idx[safeId] = safeMeta;
      this._writeUnlinkIndex(idx);
      return { saved: true, accountId: safeId, backend: support.backend };
    }

    return { saved: false, reason: 'Unsupported OS token backend.' };
  }

  loadEmergencyUnlinkToken(accountId) {
    const safeId = validateAccountId(accountId);
    const support = this.getSupportInfo();
    if (!support.supported) return null;

    if (support.backend === 'windows_dpapi') {
      const filePath = this._unlinkDpapiPath(safeId);
      if (!fs.existsSync(filePath)) return null;
      let raw;
      try {
        raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      } catch (err) {
        logger.warn('sda', `Corrupt emergency unlink token file for "${safeId}": ${err.message}`);
        return null;
      }
      if (!raw || typeof raw.data !== 'string' || !raw.data) return null;
      try {
        const plainJson = this._dpapiUnprotect(raw.data);
        const parsed = sanitizeEmergencyUnlinkPayload(JSON.parse(plainJson));
        logger.addRedactedValues([parsed.mobileRefreshToken, parsed.revocationCode].filter(Boolean));
        return parsed;
      } catch (err) {
        logger.warn('sda', `Could not decrypt emergency unlink token for "${safeId}": ${err.message}`);
        return null;
      }
    }

    if (support.backend === 'linux_libsecret') {
      const res = spawnSync(
        'secret-tool',
        ['lookup', 'application', 'steam-auto-seller', 'service', 'sda-unlink', 'account_id', safeId],
        {
          encoding: 'utf8',
          timeout: 10000,
        }
      );
      if (res.error || res.status !== 0 || !res.stdout) return null;
      try {
        const parsed = sanitizeEmergencyUnlinkPayload(JSON.parse(String(res.stdout).trim()));
        logger.addRedactedValues([parsed.mobileRefreshToken, parsed.revocationCode].filter(Boolean));
        return parsed;
      } catch (err) {
        logger.warn('sda', `Invalid emergency unlink token in keyring for "${safeId}": ${err.message}`);
        return null;
      }
    }

    return null;
  }

  /**
   * Return safe display metadata (NEVER secrets) for all accounts with an OS-protected Emergency Unlink Token.
   * Safe to call while the Master Vault is locked (used by Lock Screen and Uninstallers).
   */
  listEmergencyUnlinkAccounts() {
    const results = new Map();

    // 1. Scan Windows DPAPI unlink files directly (self-healing even if index is missing)
    if (this.platform === 'win32' && fs.existsSync(this.dataDir)) {
      try {
        for (const name of fs.readdirSync(this.dataDir)) {
          if (!name.startsWith(UNLINK_FILE_PREFIX) || !name.endsWith(FILE_SUFFIX)) continue;
          const id = name.slice(UNLINK_FILE_PREFIX.length, -FILE_SUFFIX.length);
          if (!SAFE_ACCOUNT_ID_REGEX.test(id)) continue;
          try {
            const raw = JSON.parse(fs.readFileSync(path.join(this.dataDir, name), 'utf8'));
            results.set(id, {
              accountId: id,
              label: String(raw.label || raw.username || id),
              username: String(raw.username || ''),
              steamId: String(raw.steamId || ''),
              updatedAt: raw.updatedAt || null,
            });
          } catch {
            results.set(id, { accountId: id, label: id, username: '', steamId: '', updatedAt: null });
          }
        }
      } catch {
        // Fall through to index
      }
    }

    // 2. Merge safe display index (used on Linux and as metadata supplement)
    const idx = this._readUnlinkIndex();
    for (const [id, meta] of Object.entries(idx)) {
      if (!SAFE_ACCOUNT_ID_REGEX.test(id)) continue;
      if (this.platform === 'win32' && !fs.existsSync(this._unlinkDpapiPath(id))) continue;
      if (!results.has(id)) {
        results.set(id, {
          accountId: id,
          label: String(meta?.label || meta?.username || id),
          username: String(meta?.username || ''),
          steamId: String(meta?.steamId || ''),
          updatedAt: meta?.updatedAt || null,
        });
      }
    }

    return Array.from(results.values());
  }

  deleteEmergencyUnlinkToken(accountId) {
    const safeId = validateAccountId(accountId);
    const idx = this._readUnlinkIndex();
    if (idx[safeId]) {
      delete idx[safeId];
      this._writeUnlinkIndex(idx);
    }

    if (this.platform === 'win32') {
      return shredAndUnlink(this._unlinkDpapiPath(safeId));
    }

    const support = this.getSupportInfo();
    if (support.backend === 'linux_libsecret') {
      const res = spawnSync(
        'secret-tool',
        ['clear', 'application', 'steam-auto-seller', 'service', 'sda-unlink', 'account_id', safeId],
        {
          encoding: 'utf8',
          timeout: 10000,
        }
      );
      return !res.error && res.status === 0;
    }
    return false;
  }

  deleteAllEmergencyUnlinkTokens() {
    const accounts = this.listEmergencyUnlinkAccounts();
    let deleted = 0;
    for (const acc of accounts) {
      if (this.deleteEmergencyUnlinkToken(acc.accountId)) deleted += 1;
    }
    shredAndUnlink(this._unlinkIndexPath());
    return deleted;
  }

  // --- OS Quick-Unlock DEK Slot (gated strictly by OS Biometric/PIN/Password verification + machineFingerprint) ---

  _osUnlockSlotPath() {
    return path.join(this.dataDir, OS_UNLOCK_SLOT_FILE);
  }

  hasOsUnlockDek({ expectedVaultId = null, expectedMachineFingerprint = null } = {}) {
    if (this.platform === 'win32') {
      const slotPath = this._osUnlockSlotPath();
      if (!fs.existsSync(slotPath)) return false;
      try {
        const raw = JSON.parse(fs.readFileSync(slotPath, 'utf8'));
        if (!raw || typeof raw.data !== 'string' || !raw.data) return false;
        if (expectedVaultId && raw.vaultId && raw.vaultId !== expectedVaultId) return false;
        if (
          expectedMachineFingerprint &&
          raw.machineFingerprint &&
          raw.machineFingerprint !== expectedMachineFingerprint
        ) {
          return false;
        }
        return true;
      } catch {
        return false;
      }
    }

    const support = this.getSupportInfo();
    if (support.backend === 'linux_libsecret') {
      const slotMetaPath = this._osUnlockSlotPath();
      if (!fs.existsSync(slotMetaPath)) return false;
      try {
        const meta = JSON.parse(fs.readFileSync(slotMetaPath, 'utf8'));
        if (expectedVaultId && meta.vaultId && meta.vaultId !== expectedVaultId) return false;
        if (
          expectedMachineFingerprint &&
          meta.machineFingerprint &&
          meta.machineFingerprint !== expectedMachineFingerprint
        ) {
          return false;
        }
        return true;
      } catch {
        return false;
      }
    }

    return false;
  }

  saveOsUnlockDek({ dekBuf, vaultId, machineFingerprint }) {
    if (!Buffer.isBuffer(dekBuf) || dekBuf.length !== 32) {
      throw new Error('OS unlock DEK must be a 32-byte Buffer.');
    }
    if (!vaultId || !machineFingerprint) {
      throw new Error('OS unlock slot requires vaultId and machineFingerprint.');
    }
    const support = this.getSupportInfo();
    if (!support.supported) {
      return { saved: false, reason: support.reason || 'OS secure storage unavailable.' };
    }

    const payload = JSON.stringify({
      version: 1,
      vaultId: String(vaultId),
      machineFingerprint: String(machineFingerprint),
      dekB64: dekBuf.toString('base64'),
      updatedAt: new Date().toISOString(),
    });

    if (support.backend === 'windows_dpapi') {
      const protectedB64 = this._dpapiProtect(payload);
      const envelope = JSON.stringify(
        {
          version: 1,
          backend: 'windows_dpapi',
          scope: 'CurrentUser',
          kind: 'vault_os_unlock',
          vaultId: String(vaultId),
          machineFingerprint: String(machineFingerprint),
          data: protectedB64,
        },
        null,
        2
      );
      writeAtomicDurable(this._osUnlockSlotPath(), envelope);
      return { saved: true, backend: support.backend };
    }

    if (support.backend === 'linux_libsecret') {
      const res = spawnSync(
        'secret-tool',
        [
          'store',
          '--label=Steam Auto-Seller OS Quick-Unlock Slot',
          'application',
          'steam-auto-seller',
          'service',
          'vault-os-unlock',
          'vault_id',
          String(vaultId),
        ],
        {
          input: payload,
          encoding: 'utf8',
          timeout: 10000,
        }
      );
      if (res.error || res.status !== 0) {
        return {
          saved: false,
          reason: `Failed to store OS unlock slot in Linux keyring: ${
            res.error?.message || String(res.stderr || '').trim()
          }`,
        };
      }
      // Write non-secret metadata marker for fast Lock-Screen availability detection
      writeAtomicDurable(
        this._osUnlockSlotPath(),
        JSON.stringify(
          {
            version: 1,
            backend: 'linux_libsecret',
            kind: 'vault_os_unlock_meta',
            vaultId: String(vaultId),
            machineFingerprint: String(machineFingerprint),
          },
          null,
          2
        )
      );
      return { saved: true, backend: support.backend };
    }

    return { saved: false, reason: 'Unsupported OS token backend.' };
  }

  loadOsUnlockDek({ expectedVaultId, expectedMachineFingerprint }) {
    const support = this.getSupportInfo();
    if (!support.supported) return null;

    let rawJson = null;
    if (support.backend === 'windows_dpapi') {
      const slotPath = this._osUnlockSlotPath();
      if (!fs.existsSync(slotPath)) return null;
      try {
        const env = JSON.parse(fs.readFileSync(slotPath, 'utf8'));
        if (!env || typeof env.data !== 'string' || !env.data) return null;
        rawJson = this._dpapiUnprotect(env.data);
      } catch (err) {
        logger.warn('vault', `Could not unwrap Windows DPAPI OS unlock slot: ${err.message}`);
        return null;
      }
    } else if (support.backend === 'linux_libsecret') {
      if (!expectedVaultId) return null;
      const res = spawnSync(
        'secret-tool',
        [
          'lookup',
          'application',
          'steam-auto-seller',
          'service',
          'vault-os-unlock',
          'vault_id',
          String(expectedVaultId),
        ],
        { encoding: 'utf8', timeout: 10000 }
      );
      if (res.error || res.status !== 0 || !res.stdout) return null;
      rawJson = String(res.stdout).trim();
    } else {
      return null;
    }

    try {
      const parsed = JSON.parse(rawJson);
      if (!parsed || typeof parsed.dekB64 !== 'string') return null;
      if (expectedVaultId && parsed.vaultId !== expectedVaultId) return null;
      if (expectedMachineFingerprint && parsed.machineFingerprint !== expectedMachineFingerprint) {
        return null;
      }
      const dek = Buffer.from(parsed.dekB64, 'base64');
      if (dek.length !== 32) {
        dek.fill(0);
        return null;
      }
      return dek;
    } catch {
      return null;
    }
  }

  deleteOsUnlockDek(vaultId = null) {
    let deleted = shredAndUnlink(this._osUnlockSlotPath());
    const support = this.getSupportInfo();
    if (support.backend === 'linux_libsecret') {
      const args = ['clear', 'application', 'steam-auto-seller', 'service', 'vault-os-unlock'];
      if (vaultId) args.push('vault_id', String(vaultId));
      const res = spawnSync('secret-tool', args, { encoding: 'utf8', timeout: 10000 });
      if (!res.error && res.status === 0) deleted = true;
    }
    return deleted;
  }
}

export const runnerTokenStore = new RunnerTokenStore();
