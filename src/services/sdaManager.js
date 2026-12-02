import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import SteamCommunity from 'steamcommunity';
import SteamTotp from 'steam-totp';
import {
  EAuthSessionGuardType,
  EAuthTokenPlatformType,
  ESessionPersistence,
  LoginApprover,
  LoginSession,
} from 'steam-session';
import { DATA_DIR } from './configStore.js';
import { logger } from './logger.js';

const ENROLLMENT_IDLE_TIMEOUT_MS = 15 * 60 * 1000; // 15 minutes
const TIME_OFFSET_REFRESH_MS = 5 * 60 * 1000; // 5 minutes
const EXPORT_AAD = 'sas-mafile-export-v1';
const EXPORT_SCRYPT_PARAMS = Object.freeze({
  alg: 'scrypt',
  N: 131072,
  r: 8,
  p: 1,
  maxmem: 268435456,
});

function makeHttpError(message, statusCode = 400, extra = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  Object.assign(err, extra);
  return err;
}

function timingSafeCodeEqual(a, b) {
  const normA = String(a ?? '').trim().toUpperCase();
  const normB = String(b ?? '').trim().toUpperCase();
  if (!normA || !normB) return false;
  const bufA = Buffer.from(normA, 'utf8');
  const bufB = Buffer.from(normB, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function isAmbiguousNetworkError(err) {
  const code = String(err?.code || '').toUpperCase();
  const msg = String(err?.message || '').toLowerCase();
  return (
    ['ETIMEDOUT', 'ECONNRESET', 'ENOTFOUND', 'ECONNREFUSED', 'EAI_AGAIN', 'EPIPE', 'ESOCKETTIMEDOUT'].includes(code) ||
    /timeout|timed out|socket hang up|network|econnreset|http 5\d\d|service unavailable|bad gateway/i.test(msg)
  );
}

function isBadActivationCodeError(err) {
  const eresult = Number(err?.eresult ?? err?.status ?? 0);
  const msg = String(err?.message || '').toLowerCase();
  return eresult === 89 || /bad\s*activation|invalid.*code|mismatch|eresult\s*89|wrong\s*code/i.test(msg);
}

function mapEnableTwoFactorError(err, res) {
  const status = Number(res?.status ?? err?.eresult ?? 0);
  if (status === 29) {
    return 'This Steam account already has a Mobile Authenticator enabled (EResult 29). Remove the existing authenticator in Steam first (note: Steam applies a 15-day trade/market hold when switching authenticators).';
  }
  if (status === 84) {
    return 'Steam rejected 2FA setup (EResult 84): rate limited or no verified phone number is linked to this Steam account.';
  }
  if (status === 2) {
    return 'Steam rejected the Mobile App session token (EResult 2). Please retry enrollment.';
  }
  if (err?.message) {
    return `Failed to initiate Steam Mobile Authenticator: ${err.message}`;
  }
  return `Steam enableTwoFactor returned unexpected status ${status || 'unknown'}.`;
}

function writeAtomicRestrictedFile(filePath, content) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  let fd = null;
  try {
    fd = fs.openSync(tmp, 'wx', 0o600);
    fs.writeFileSync(fd, content, 'utf8');
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    fs.renameSync(tmp, filePath);
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(filePath, 0o600);
      } catch {}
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

/**
 * Encrypt an exported .maFile object with scrypt + AES-256-GCM for safe portable backup.
 */
export function encryptExportedMaFile(maFileObj, exportPassphrase, scryptParams = EXPORT_SCRYPT_PARAMS) {
  if (typeof exportPassphrase !== 'string' || exportPassphrase.length < 8 || exportPassphrase.length > 512) {
    throw makeHttpError('Export passphrase must be between 8 and 512 characters.', 400);
  }
  const salt = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const N = Number(scryptParams.N || EXPORT_SCRYPT_PARAMS.N);
  const r = Number(scryptParams.r || EXPORT_SCRYPT_PARAMS.r);
  const p = Number(scryptParams.p || EXPORT_SCRYPT_PARAMS.p);
  const maxmem = Number(scryptParams.maxmem || EXPORT_SCRYPT_PARAMS.maxmem);
  const key = crypto.scryptSync(Buffer.from(exportPassphrase, 'utf8'), salt, 32, { N, r, p, maxmem });
  const plaintext = Buffer.from(JSON.stringify(maFileObj), 'utf8');

  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    cipher.setAAD(Buffer.from(EXPORT_AAD, 'utf8'));
    const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      format: 'sas-mafile-encrypted',
      version: 1,
      kdf: { alg: 'scrypt', N, r, p, maxmem, salt: salt.toString('base64') },
      cipher: {
        alg: 'aes-256-gcm',
        iv: iv.toString('base64'),
        tag: tag.toString('base64'),
        aad: EXPORT_AAD,
        data: encrypted.toString('base64'),
      },
    };
  } finally {
    key.fill(0);
    plaintext.fill(0);
  }
}

/**
 * Decrypt a portable .sas-mafile.enc bundle produced by exportMaFile(format='encrypted').
 */
export function decryptExportedMaFile(bundleInput, exportPassphrase) {
  const bundle = typeof bundleInput === 'string' ? JSON.parse(bundleInput) : bundleInput;
  if (!bundle || typeof bundle !== 'object' || bundle.format !== 'sas-mafile-encrypted' || bundle.version !== 1) {
    throw new Error('Invalid encrypted .sas-mafile.enc bundle.');
  }
  if (!bundle.kdf || bundle.kdf.alg !== 'scrypt' || !bundle.cipher || bundle.cipher.alg !== 'aes-256-gcm') {
    throw new Error('Unsupported encrypted .maFile algorithm.');
  }
  const salt = Buffer.from(String(bundle.kdf.salt || ''), 'base64');
  const iv = Buffer.from(String(bundle.cipher.iv || ''), 'base64');
  const tag = Buffer.from(String(bundle.cipher.tag || ''), 'base64');
  const data = Buffer.from(String(bundle.cipher.data || ''), 'base64');
  if (salt.length !== 32 || iv.length !== 12 || tag.length !== 16) {
    throw new Error('Malformed encrypted .maFile cryptographic parameters.');
  }
  const key = crypto.scryptSync(Buffer.from(String(exportPassphrase || ''), 'utf8'), salt, 32, {
    N: Number(bundle.kdf.N),
    r: Number(bundle.kdf.r),
    p: Number(bundle.kdf.p),
    maxmem: Number(bundle.kdf.maxmem || 268435456),
  });
  let plaintext = null;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    decipher.setAAD(Buffer.from(EXPORT_AAD, 'utf8'));
    decipher.setAuthTag(tag);
    plaintext = Buffer.concat([decipher.update(data), decipher.final()]);
    return JSON.parse(plaintext.toString('utf8'));
  } finally {
    key.fill(0);
    if (Buffer.isBuffer(plaintext)) plaintext.fill(0);
  }
}

export class SdaManager extends EventEmitter {
  constructor({
    configStore,
    runnerTokenStore = null,
    dataDir = null,
    LoginSessionClass = LoginSession,
    LoginApproverClass = LoginApprover,
    SteamCommunityClass = SteamCommunity,
    SteamTotpLib = SteamTotp,
    fetchFn = fetch,
    scryptParams = EXPORT_SCRYPT_PARAMS,
  } = {}) {
    super();
    this.configStore = configStore;
    this.runnerTokenStore = runnerTokenStore;
    this.dataDir = dataDir || configStore?.dataDir || DATA_DIR;
    this._LoginSession = LoginSessionClass;
    this._LoginApprover = LoginApproverClass;
    this._SteamCommunity = SteamCommunityClass;
    this._SteamTotp = SteamTotpLib;
    this._fetch = fetchFn;
    this._scryptParams = scryptParams;

    this._timeOffset = 0;
    this._lastOffsetSyncAt = 0;
    this._session = null;
    this._lastTerminalError = null;
    this._mobileTokenCache = new Map(); // accountId -> { accessToken, expiresAtMs }
    this._idleTimer = null;
  }

  clearMobileSessions() {
    this._mobileTokenCache.clear();
  }

  listEmergencyUnlinkAccounts() {
    if (!this.runnerTokenStore || typeof this.runnerTokenStore.listEmergencyUnlinkAccounts !== 'function') {
      return [];
    }
    try {
      return this.runnerTokenStore.listEmergencyUnlinkAccounts();
    } catch {
      return [];
    }
  }

  _syncEmergencyUnlinkTokenForAccount(accountId) {
    if (!this.runnerTokenStore || typeof this.runnerTokenStore.saveEmergencyUnlinkToken !== 'function') {
      return { saved: false, reason: 'No runnerTokenStore configured.' };
    }
    if (!this.configStore?.isVaultUnlocked?.()) {
      return { saved: false, reason: 'Vault is locked.' };
    }
    const acc = this.configStore.getAccountRaw(accountId);
    if (!acc || !acc.revocationCode || !acc.mobileRefreshToken) {
      return { saved: false, reason: 'Missing revocationCode or mobileRefreshToken.' };
    }
    try {
      return this.runnerTokenStore.saveEmergencyUnlinkToken(acc.id, {
        accountId: acc.id,
        label: acc.label || acc.username || acc.id,
        username: acc.username || '',
        steamId: acc.steamId || '',
        mobileRefreshToken: acc.mobileRefreshToken,
        revocationCode: acc.revocationCode,
      });
    } catch (err) {
      logger.warn('sda', `Could not save OS-protected emergency unlink token for "${acc.label || acc.id}": ${err.message}`);
      return { saved: false, reason: err.message };
    }
  }

  syncAllEmergencyUnlinkTokens() {
    if (!this.configStore?.isVaultUnlocked?.()) return 0;
    let synced = 0;
    for (const acc of this.configStore.getAllAccountsRaw()) {
      if (acc.fullyEnrolled && acc.revocationCode && acc.mobileRefreshToken) {
        const res = this._syncEmergencyUnlinkTokenForAccount(acc.id);
        if (res.saved) synced += 1;
      }
    }
    return synced;
  }

  _requireUnlockedVault() {
    if (!this.configStore || !this.configStore.isVaultUnlocked()) {
      throw makeHttpError('Vault is locked. Unlock your Master Passphrase first.', 423, {
        code: 'VAULT_LOCKED',
      });
    }
  }

  _clearIdleTimer() {
    if (this._idleTimer) {
      clearTimeout(this._idleTimer);
      this._idleTimer = null;
    }
  }

  _touchSessionExpiry() {
    this._clearIdleTimer();
    if (!this._session) return;
    this._session.expiresAt = Date.now() + ENROLLMENT_IDLE_TIMEOUT_MS;
    this._idleTimer = setTimeout(() => {
      logger.warn('sda', 'SDA enrollment session expired after 15 minutes of inactivity — clearing transient memory.');
      this._zeroizeSession();
      this.emit('status', this.getState());
    }, ENROLLMENT_IDLE_TIMEOUT_MS);
    this._idleTimer.unref?.();
  }

  _zeroizeSession() {
    this._clearIdleTimer();
    const s = this._session;
    if (!s) return;
    if (s.mobileSession) {
      try {
        s.mobileSession.cancelLoginAttempt?.();
      } catch {}
      try {
        s.mobileSession.removeAllListeners?.();
      } catch {}
    }
    if (s.pending) {
      s.pending.sharedSecret = '';
      s.pending.identitySecret = '';
      s.pending.revocationCode = '';
      s.pending.secret1 = '';
      s.pending.uri = '';
    }
    s.mobileSession = null;
    s.community = null;
    s.authPromise = null;
    this._session = null;
  }

  /**
   * Public safe status snapshot (NEVER includes sharedSecret, identitySecret, secret1, or revocationCode).
   */
  getState() {
    const s = this._session;
    if (!s) {
      return {
        state: 'idle',
        accountId: null,
        accountLabel: '',
        steamId: null,
        guardDomain: null,
        awaitingDeviceConfirm: false,
        acceptsGuardCode: false,
        remoteInteractionSeen: false,
        hasRecoveryFile: false,
        recoveryFileName: null,
        revocationConfirmed: false,
        needsReauth: false,
        lastError: this._lastTerminalError ? logger.redactText(this._lastTerminalError) : null,
        startedAt: null,
        expiresAt: null,
      };
    }
    return {
      state: s.state,
      accountId: s.accountId,
      accountLabel: s.accountLabel,
      steamId: s.steamId || null,
      guardDomain: s.guardDomain || null,
      awaitingDeviceConfirm: Boolean(s.awaitingDeviceConfirm),
      acceptsGuardCode: Boolean(s.acceptsGuardCode),
      remoteInteractionSeen: Boolean(s.remoteInteractionSeen),
      hasRecoveryFile: Boolean(s.hasRecoveryFile),
      recoveryFileName: s.recoveryFileName || null,
      revocationConfirmed: Boolean(s.revocationConfirmed),
      needsReauth: Boolean(!s.community && (s.state === 'awaiting_revocation_confirm' || s.state === 'awaiting_sms_code' || s.state === 'uncertain')),
      lastError: s.lastError ? logger.redactText(s.lastError) : null,
      startedAt: s.startedAt,
      expiresAt: s.expiresAt ? new Date(s.expiresAt).toISOString() : null,
    };
  }

  cancelEnrollment() {
    this._lastTerminalError = null;
    this._zeroizeSession();
    this.emit('status', this.getState());
    return this.getState();
  }

  /**
   * Return the active session's pending revocation code ONLY while enrollment is awaiting user confirmation.
   * Used by the UI when asynchronous DeviceConfirmation / EmailConfirmation advances the wizard in the background.
   */
  getPendingRevocationCode() {
    this._requireUnlockedVault();
    const s = this._session;
    if (
      !s ||
      !s.pending ||
      !s.pending.revocationCode ||
      !['awaiting_revocation_confirm', 'awaiting_sms_code', 'uncertain'].includes(s.state)
    ) {
      throw makeHttpError('No active enrollment awaiting revocation code confirmation.', 404);
    }
    return {
      accountId: s.accountId,
      steamId: s.steamId || null,
      revocationCode: s.pending.revocationCode,
      hasRecoveryFile: Boolean(s.hasRecoveryFile),
      recoveryFileName: s.recoveryFileName || null,
    };
  }

  async _syncTimeOffset({ force = false } = {}) {
    if (!force && this._lastOffsetSyncAt > 0 && Date.now() - this._lastOffsetSyncAt < TIME_OFFSET_REFRESH_MS) {
      return this._timeOffset;
    }
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(this._timeOffset);
      }, 10_000);
      timer.unref?.();

      try {
        this._SteamTotp.getTimeOffset((err, offset) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (!err && Number.isFinite(offset)) {
            this._timeOffset = offset;
            this._lastOffsetSyncAt = Date.now();
            logger.info('sda', `Synced Steam server time offset for SDA: ${offset}s`);
          }
          resolve(this._timeOffset);
        });
      } catch {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(this._timeOffset);
        }
      }
    });
  }

  generateAuthCode(accountId = null) {
    this._requireUnlockedVault();
    const acc = this.configStore.getAccountRaw(accountId);
    if (!acc || !acc.sharedSecret) return null;
    const code = this._SteamTotp.generateAuthCode(acc.sharedSecret, this._timeOffset);
    const secondsRemaining = 30 - (Math.floor(Date.now() / 1000 + this._timeOffset) % 30);
    return {
      accountId: acc.id,
      code,
      secondsRemaining,
    };
  }

  async _authenticateMobileSession({ accountName, password, steamGuardCode = undefined, timeoutMs = 45_000 }) {
    const mobileSession = new this._LoginSession(EAuthTokenPlatformType.MobileApp);
    mobileSession.loginTimeout = 120_000;

    let resolveAuth;
    let rejectAuth;
    let settled = false;

    const authPromise = new Promise((resolve, reject) => {
      resolveAuth = resolve;
      rejectAuth = reject;
    });
    // Prevent unhandled rejection if caller doesn't await immediately
    authPromise.catch(() => {});

    const cleanupListeners = () => {
      try {
        mobileSession.removeAllListeners?.('authenticated');
        mobileSession.removeAllListeners?.('timeout');
        mobileSession.removeAllListeners?.('error');
      } catch {}
    };

    mobileSession.on('authenticated', () => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      resolveAuth(mobileSession);
    });

    mobileSession.on('timeout', () => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      rejectAuth(makeHttpError('Steam MobileApp login timed out. Please try again.', 408));
    });

    mobileSession.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanupListeners();
      rejectAuth(makeHttpError(`Steam MobileApp login error: ${err?.message || 'Unknown error'}`, 400));
    });

    const startRes = await mobileSession.startWithCredentials({
      accountName,
      password,
      steamGuardCode,
    });

    return { mobileSession, startRes, authPromise, timeoutMs };
  }

  async _awaitAuthenticated(authPromise, timeoutMs = 30_000) {
    return new Promise((resolve, reject) => {
      let done = false;
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        reject(makeHttpError('Timed out waiting for Steam MobileApp authentication.', 408));
      }, timeoutMs);
      timer.unref?.();

      authPromise.then(
        (session) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolve(session);
        },
        (err) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          reject(err);
        }
      );
    });
  }

  async _buildCommunityFromMobileSession(mobileSession) {
    const cookies = await mobileSession.getWebCookies();
    const accessToken = mobileSession.accessToken;
    const refreshToken = mobileSession.refreshToken;
    const steamId64 =
      typeof mobileSession.steamID?.getSteamID64 === 'function'
        ? mobileSession.steamID.getSteamID64()
        : String(mobileSession.steamID || '');

    logger.addRedactedValues([accessToken, refreshToken, ...(Array.isArray(cookies) ? cookies : [])].filter(Boolean));

    if (!accessToken) {
      throw makeHttpError('Steam MobileApp session did not provide an access token.', 500);
    }

    const community = new this._SteamCommunity();
    community.setCookies(cookies);
    community.setMobileAppAccessToken(accessToken);

    return { community, steamId64, accessToken, refreshToken };
  }

  _writeEmergencyRecoveryFile(steamId64, maFileRecord) {
    const safeSteamId = String(steamId64 || 'unknown').replace(/[^0-9a-zA-Z_-]/g, '') || 'unknown';
    const fileName = `sda-recovery-${safeSteamId}-${Date.now()}.enc`;
    const filePath = path.join(this.dataDir, fileName);
    const encryptedEnvelope = this.configStore.encryptWithVaultKey(
      {
        createdAt: new Date().toISOString(),
        kind: 'sda_emergency_recovery',
        maFile: maFileRecord,
      },
      'sas-sda-recovery-v1'
    );
    writeAtomicRestrictedFile(filePath, JSON.stringify(encryptedEnvelope, null, 2));
    return { fileName, filePath };
  }

  _findExistingRecoveryFile(steamId64) {
    if (!steamId64 || !fs.existsSync(this.dataDir)) return null;
    const prefix = `sda-recovery-${String(steamId64).replace(/[^0-9a-zA-Z_-]/g, '')}-`;
    try {
      const files = fs
        .readdirSync(this.dataDir)
        .filter((f) => f.startsWith(prefix) && f.endsWith('.enc'))
        .sort()
        .reverse();
      return files[0] || null;
    } catch {
      return null;
    }
  }

  async _completeMobileAuthAndEnableTwoFactor() {
    const s = this._session;
    if (!s || !s.mobileSession) {
      throw makeHttpError('No active SDA login session.', 400);
    }

    s.state = 'enabling_2fa';
    s.lastError = null;
    this._touchSessionExpiry();
    this.emit('status', this.getState());

    const { community, steamId64, accessToken, refreshToken } = await this._buildCommunityFromMobileSession(
      s.mobileSession
    );
    s.community = community;
    s.steamId = steamId64;
    s.mobileSession = null;
    s.authPromise = null;

    if (refreshToken && this.configStore.isVaultUnlocked()) {
      try {
        this.configStore.updateAccount(s.accountId, { mobileRefreshToken: refreshToken });
      } catch {
        // Non-fatal
      }
    }
    if (accessToken) {
      this._cacheMobileAccessToken(s.accountId, accessToken);
    }

    const enableRes = await new Promise((resolve, reject) => {
      community.enableTwoFactor((err, response) => {
        if (err || !response || Number(response.status) !== 1) {
          return reject(makeHttpError(mapEnableTwoFactorError(err, response), 400, { eresult: response?.status ?? err?.eresult }));
        }
        resolve(response);
      });
    });

    const sharedSecret = String(enableRes.shared_secret || '').trim();
    const identitySecret = String(enableRes.identity_secret || '').trim();
    const revocationCode = String(enableRes.revocation_code || '').trim();
    if (!sharedSecret || !identitySecret || !revocationCode) {
      throw makeHttpError('Steam enableTwoFactor response was missing required authenticator secrets.', 502);
    }

    const serialNumber = String(enableRes.serial_number || '').trim();
    const tokenGid = String(enableRes.token_gid || '').trim();
    const secret1 = String(enableRes.secret_1 || '').trim();
    const uri = String(enableRes.uri || '').trim();
    const serverTime = String(enableRes.server_time || '').trim();
    const deviceId = this._SteamTotp.getDeviceID(steamId64);

    // Register ALL new secrets in logger redaction BEFORE any disk write or log
    logger.addRedactedValues([sharedSecret, identitySecret, revocationCode, secret1, uri].filter(Boolean));

    const maFileRecord = {
      shared_secret: sharedSecret,
      serial_number: serialNumber,
      revocation_code: revocationCode,
      uri,
      server_time: serverTime,
      account_name: enableRes.account_name || s.username,
      token_gid: tokenGid,
      identity_secret: identitySecret,
      secret_1: secret1,
      status: Number(enableRes.status || 1),
      device_id: deviceId,
      fully_enrolled: false,
      Session: { SteamID: steamId64 },
    };

    // ATOMIC CRASH-SAFE COMMIT BEFORE SMS / FINALIZE:
    // 1. Save pending record into encrypted vault (with fsync + rolling backup)
    this.configStore.updateAccount(s.accountId, {
      sharedSecret,
      identitySecret,
      revocationCode,
      serialNumber,
      tokenGid,
      secret1,
      uri,
      serverTime,
      deviceId,
      steamId: steamId64,
      fullyEnrolled: false,
      sdaManaged: true,
      enrollmentState: 'awaiting_revocation_confirm',
    });

    // 2. Write vault-key-encrypted emergency recovery file (NEVER plaintext on disk!)
    const recovery = this._writeEmergencyRecoveryFile(steamId64, maFileRecord);

    s.pending = {
      sharedSecret,
      identitySecret,
      revocationCode,
      serialNumber,
      tokenGid,
      secret1,
      uri,
      serverTime,
      deviceId,
      steamId: steamId64,
    };
    s.hasRecoveryFile = true;
    s.recoveryFileName = recovery.fileName;
    s.revocationConfirmed = false;
    s.state = 'awaiting_revocation_confirm';
    s.lastError = null;
    this._touchSessionExpiry();

    logger.success(
      'sda',
      `Initiated Steam Mobile Authenticator for "${s.accountLabel}" and committed encrypted pending secrets + emergency recovery snapshot.`
    );
    this.emit('status', this.getState());

    return {
      state: 'awaiting_revocation_confirm',
      accountId: s.accountId,
      steamId: steamId64,
      revocationCode,
      hasRecoveryFile: true,
      recoveryFileName: recovery.fileName,
    };
  }

  /**
   * Step 1: Begin Built-in Steam Desktop Authenticator enrollment.
   */
  async startEnrollment({ accountId = null, password = null, acknowledgedHolds = false } = {}) {
    this._requireUnlockedVault();

    if (acknowledgedHolds !== true) {
      throw makeHttpError(
        'You must acknowledge Steam 7-day / 15-day Market & Trade hold rules before enabling Steam Guard Authenticator.',
        400
      );
    }

    if (this._session && this._session.state !== 'idle' && this._session.state !== 'completed' && this._session.state !== 'error') {
      throw makeHttpError('An authenticator enrollment session is already active. Cancel or finish it first.', 409);
    }

    const acc = this.configStore.getAccountRaw(accountId);
    if (!acc) {
      throw makeHttpError('Selected Steam account was not found in the vault.', 404);
    }
    if (!acc.username) {
      throw makeHttpError('Steam username must be saved on this account before enrolling SDA.', 400);
    }
    if (acc.fullyEnrolled && acc.sharedSecret) {
      throw makeHttpError('This account already has an enrolled Steam Guard Authenticator.', 409);
    }

    const effectivePassword = typeof password === 'string' && password.length > 0 ? password : acc.password;
    if (!effectivePassword) {
      throw makeHttpError('Steam account password is required to start Mobile Authenticator enrollment.', 400);
    }
    logger.addRedactedValues([effectivePassword]);

    await this._syncTimeOffset({ force: true });

    this._lastTerminalError = null;
    this._zeroizeSession();
    const sessionObj = {
      state: 'authenticating',
      accountId: acc.id,
      accountLabel: acc.label || acc.username,
      username: acc.username,
      steamId: acc.steamId || null,
      guardDomain: null,
      awaitingDeviceConfirm: false,
      acceptsGuardCode: false,
      remoteInteractionSeen: false,
      mobileSession: null,
      authPromise: null,
      _completionPromise: null,
      community: null,
      pending: null,
      hasRecoveryFile: false,
      recoveryFileName: null,
      revocationConfirmed: false,
      lastError: null,
      startedAt: new Date().toISOString(),
      expiresAt: Date.now() + ENROLLMENT_IDLE_TIMEOUT_MS,
    };
    this._session = sessionObj;
    this._touchSessionExpiry();
    this.emit('status', this.getState());

    try {
      const { mobileSession, startRes, authPromise } = await this._authenticateMobileSession({
        accountName: acc.username,
        password: effectivePassword,
      });

      sessionObj.mobileSession = mobileSession;
      sessionObj.authPromise = authPromise;

      if (typeof mobileSession.on === 'function') {
        mobileSession.on('remoteInteraction', () => {
          if (this._session !== sessionObj) return;
          sessionObj.remoteInteractionSeen = true;
          this._touchSessionExpiry();
          logger.info('sda', `Sign-in approval opened on Steam Mobile App for "${sessionObj.accountLabel}" — tap Approve to continue.`);
          this.emit('status', this.getState());
        });
      }

      if (startRes?.actionRequired) {
        const actions = Array.isArray(startRes.validActions) ? startRes.validActions : [];
        const emailAction = actions.find((a) => a.type === EAuthSessionGuardType.EmailCode);
        const hasDeviceCode = actions.some((a) => a.type === EAuthSessionGuardType.DeviceCode);
        const hasDeviceConfirm = actions.some((a) => a.type === EAuthSessionGuardType.DeviceConfirmation);
        const hasEmailConfirm = actions.some((a) => a.type === EAuthSessionGuardType.EmailConfirmation);
        const acceptsGuardCode = Boolean(emailAction || hasDeviceCode);
        const awaitingDeviceConfirm = Boolean(hasDeviceConfirm || hasEmailConfirm);

        sessionObj.state = 'awaiting_login_guard';
        sessionObj.awaitingDeviceConfirm = awaitingDeviceConfirm;
        sessionObj.acceptsGuardCode = acceptsGuardCode;
        sessionObj.guardDomain = emailAction?.detail
          ? `email (${emailAction.detail})`
          : hasEmailConfirm
          ? 'Email Confirmation Link'
          : hasDeviceConfirm
          ? 'Steam Mobile App'
          : hasDeviceCode
          ? 'Steam Guard Mobile Code'
          : 'Steam Guard Code';
        this._touchSessionExpiry();
        this.emit('status', this.getState());

        // CRITICAL: Watch authPromise in the background so 1-tap Mobile App Approve or Email Confirmation
        // advances enrollment automatically without requiring the user to type a code!
        this._attachBackgroundAuthWatcher(sessionObj);

        logger.info(
          'sda',
          awaitingDeviceConfirm && !acceptsGuardCode
            ? `SDA enrollment waiting for approval on ${sessionObj.guardDomain} (no code needed).`
            : `SDA enrollment waiting for login verification (${sessionObj.guardDomain}).`
        );
        return {
          state: 'awaiting_login_guard',
          accountId: acc.id,
          guardDomain: sessionObj.guardDomain,
          awaitingDeviceConfirm,
          acceptsGuardCode,
        };
      }

      await this._awaitAuthenticated(authPromise, 30_000);
      return await this._runCompletionOnce(sessionObj);
    } catch (err) {
      this._lastTerminalError = err.message;
      if (this._session === sessionObj) {
        sessionObj.lastError = err.message;
        sessionObj.state = 'error';
        this.emit('status', this.getState());
        this._zeroizeSession();
      }
      throw err;
    }
  }

  _runCompletionOnce(sessionObj) {
    if (sessionObj._completionPromise) {
      return sessionObj._completionPromise;
    }
    sessionObj._completionPromise = this._completeMobileAuthAndEnableTwoFactor();
    return sessionObj._completionPromise;
  }

  _attachBackgroundAuthWatcher(sessionObj) {
    if (!sessionObj?.authPromise) return;
    sessionObj.authPromise.then(
      async () => {
        if (this._session !== sessionObj) return;
        if (!this.configStore.isVaultUnlocked()) {
          this._lastTerminalError = 'Vault was locked before Steam sign-in approval completed.';
          this._zeroizeSession();
          this.emit('status', this.getState());
          return;
        }
        try {
          logger.success('sda', `Steam sign-in approved for "${sessionObj.accountLabel}" — enabling authenticator...`);
          await this._runCompletionOnce(sessionObj);
        } catch (err) {
          this._lastTerminalError = err.message;
          logger.error('sda', `SDA enrollment failed after sign-in approval: ${err.message}`);
          if (this._session === sessionObj) {
            sessionObj.lastError = err.message;
            sessionObj.state = 'error';
            this.emit('status', this.getState());
            this._zeroizeSession();
            this.emit('status', this.getState());
          }
        }
      },
      (err) => {
        if (this._session !== sessionObj) return;
        this._lastTerminalError = err?.message || 'Steam MobileApp login did not complete.';
        logger.warn('sda', `SDA login approval ended: ${this._lastTerminalError}`);
        sessionObj.lastError = this._lastTerminalError;
        sessionObj.state = 'error';
        this.emit('status', this.getState());
        this._zeroizeSession();
        this.emit('status', this.getState());
      }
    );
  }

  /**
   * Step 2 (if required): Feed Steam Guard login code (Email/Device) to MobileApp LoginSession.
   */
  async submitLoginGuardCode(code) {
    this._requireUnlockedVault();
    const s = this._session;
    if (!s || s.state !== 'awaiting_login_guard' || !s.mobileSession) {
      throw makeHttpError('SDA enrollment is not currently waiting for a login Guard code.', 400);
    }
    if (!s.acceptsGuardCode && s.awaitingDeviceConfirm) {
      throw makeHttpError(
        'Steam is waiting for you to tap "Approve" on your Steam Mobile App (or click the confirmation link in your email) — no code is needed.',
        400
      );
    }

    const trimmed = String(code ?? '').trim();
    if (!trimmed) {
      throw makeHttpError('Steam Guard code is required.', 400);
    }

    this._touchSessionExpiry();

    try {
      await s.mobileSession.submitSteamGuardCode(trimmed);
    } catch (err) {
      s.lastError = `Steam Guard code rejected: ${err.message}`;
      this.emit('status', this.getState());
      throw makeHttpError(s.lastError, 400);
    }

    try {
      await this._awaitAuthenticated(s.authPromise, 30_000);
      return await this._runCompletionOnce(s);
    } catch (err) {
      this._lastTerminalError = err.message;
      if (this._session === s) {
        s.lastError = err.message;
        s.state = 'error';
        this.emit('status', this.getState());
        this._zeroizeSession();
        this.emit('status', this.getState());
      }
      throw err;
    }
  }

  /**
   * Step 3: Verify user recorded the revocation code (Rxxxxx) before accepting SMS code.
   */
  confirmRevocationCode(typedCode) {
    this._requireUnlockedVault();
    const s = this._session;
    if (!s || !s.pending || !s.pending.revocationCode) {
      throw makeHttpError('No pending authenticator revocation code to confirm.', 400);
    }
    if (!['awaiting_revocation_confirm', 'awaiting_sms_code', 'uncertain'].includes(s.state)) {
      throw makeHttpError(`Cannot confirm revocation code in state "${s.state}".`, 400);
    }

    if (!timingSafeCodeEqual(typedCode, s.pending.revocationCode)) {
      throw makeHttpError(
        'Revocation code does not match. Carefully verify and re-type your Rxxxxx revocation code.',
        400
      );
    }

    s.revocationConfirmed = true;
    s.state = 'awaiting_sms_code';
    s.lastError = null;
    this._touchSessionExpiry();

    this.configStore.updateAccount(s.accountId, {
      enrollmentState: 'awaiting_sms_code',
    });

    this.emit('status', this.getState());
    return {
      state: 'awaiting_sms_code',
      accountId: s.accountId,
      steamId: s.steamId,
      revocationConfirmed: true,
    };
  }

  /**
   * Step 4: Finalize 2FA activation with SMS/Email activation code.
   * HARD REJECTS unless confirmedRevocationCode matches pending.revocationCode via timingSafeEqual!
   */
  async finalizeEnrollment({ activationCode, confirmedRevocationCode, password = null } = {}) {
    this._requireUnlockedVault();
    const s = this._session;
    if (!s || !s.pending || !s.pending.sharedSecret || !s.pending.revocationCode) {
      throw makeHttpError('No pending authenticator enrollment to finalize.', 400);
    }

    // Hard server-enforced revocation code backup gate
    if (!timingSafeCodeEqual(confirmedRevocationCode, s.pending.revocationCode)) {
      throw makeHttpError(
        'Cannot finalize 2FA: confirmedRevocationCode must match your saved Rxxxxx revocation code.',
        400
      );
    }

    const trimmedCode = String(activationCode ?? '').trim();
    if (!trimmedCode || trimmedCode.length < 3 || trimmedCode.length > 20) {
      throw makeHttpError('A valid SMS/Email activation code is required.', 400);
    }

    this._touchSessionExpiry();
    s.revocationConfirmed = true;

    // If resumed after crash/restart without an active community instance, re-authenticate MobileApp session
    if (!s.community) {
      const acc = this.configStore.getAccountRaw(s.accountId);
      const effectivePassword =
        typeof password === 'string' && password.length > 0 ? password : acc?.password || '';
      if (!acc?.username || !effectivePassword) {
        throw makeHttpError(
          'Re-authentication password is required to resume finalization after a restart.',
          400
        );
      }
      logger.addRedactedValues([effectivePassword]);
      const { mobileSession, startRes, authPromise } = await this._authenticateMobileSession({
        accountName: acc.username,
        password: effectivePassword,
      });
      if (startRes?.actionRequired) {
        try {
          mobileSession.cancelLoginAttempt?.();
        } catch {}
        throw makeHttpError(
          'Steam requires a fresh login Guard code to re-authenticate. Please verify TOTP or re-authenticate first.',
          400
        );
      }
      await this._awaitAuthenticated(authPromise, 30_000);
      const built = await this._buildCommunityFromMobileSession(mobileSession);
      s.community = built.community;
    }

    await this._syncTimeOffset();

    s.state = 'finalizing';
    s.lastError = null;
    this.emit('status', this.getState());

    const secretBuf = Buffer.from(s.pending.sharedSecret, 'base64');
    try {
      await new Promise((resolve, reject) => {
        s.community.finalizeTwoFactor(secretBuf, trimmedCode, (err) => {
          if (err) return reject(err);
          resolve();
        });
      });

      const enrolledAt = new Date().toISOString();
      const accountId = s.accountId;
      const steamId = s.steamId;
      const accountLabel = s.accountLabel;

      this.configStore.updateAccount(accountId, {
        fullyEnrolled: true,
        sdaManaged: true,
        enrolledAt,
        enrollmentState: 'enrolled',
      });

      // Automatically save OS-protected Emergency Unlink Token (zero-password lock-screen & uninstall safety!)
      this._syncEmergencyUnlinkTokenForAccount(accountId);

      logger.success(
        'sda',
        `Steam Guard Mobile Authenticator finalized and active for "${accountLabel}"!`
      );

      this._zeroizeSession();
      this.emit('status', this.getState());

      return {
        state: 'completed',
        accountId,
        steamId,
        fullyEnrolled: true,
        sdaManaged: true,
        enrolledAt,
      };
    } catch (err) {
      if (isBadActivationCodeError(err)) {
        // Keep pending secrets completely intact for retry!
        s.state = 'awaiting_sms_code';
        s.lastError = 'Invalid SMS/Email activation code (EResult 89). Please check the code and retry.';
        this._touchSessionExpiry();
        this.emit('status', this.getState());
        throw makeHttpError(s.lastError, 400, { eresult: 89, retryable: true });
      }

      if (isAmbiguousNetworkError(err)) {
        // NEVER delete pending secrets on ambiguous failure!
        s.state = 'uncertain';
        s.lastError = `Network error during finalization (${err.message}). Your authenticator secrets are safely preserved — test a live TOTP code or retry.`;
        this._touchSessionExpiry();
        this.configStore.updateAccount(s.accountId, {
          enrollmentState: 'uncertain',
        });
        this.emit('status', this.getState());
        throw makeHttpError(s.lastError, 502, { enrollmentState: 'uncertain', retryable: true });
      }

      // Preserve pending secrets on any unexpected error too
      s.state = 'awaiting_sms_code';
      s.lastError = `Finalize failed: ${err.message}`;
      this._touchSessionExpiry();
      this.emit('status', this.getState());
      throw makeHttpError(s.lastError, 400, { retryable: true });
    } finally {
      secretBuf.fill(0);
    }
  }

  /**
   * Recover an incomplete (fullyEnrolled === false) authenticator enrollment after crash/restart.
   */
  resumePendingEnrollment(accountId = null) {
    this._requireUnlockedVault();
    const acc = this.configStore.getAccountRaw(accountId);
    if (!acc) {
      throw makeHttpError('Account not found in vault.', 404);
    }
    if (acc.fullyEnrolled) {
      throw makeHttpError('This account authenticator is already fully enrolled.', 400);
    }
    if (!acc.sharedSecret || !acc.revocationCode) {
      throw makeHttpError('No pending incomplete authenticator secrets found for this account.', 404);
    }

    this._zeroizeSession();
    const recoveryFileName = this._findExistingRecoveryFile(acc.steamId);

    this._session = {
      state: 'awaiting_revocation_confirm',
      accountId: acc.id,
      accountLabel: acc.label || acc.username,
      username: acc.username,
      steamId: acc.steamId || null,
      guardDomain: null,
      awaitingDeviceConfirm: false,
      mobileSession: null,
      authPromise: null,
      community: null,
      pending: {
        sharedSecret: acc.sharedSecret,
        identitySecret: acc.identitySecret,
        revocationCode: acc.revocationCode,
        serialNumber: acc.serialNumber,
        tokenGid: acc.tokenGid,
        secret1: acc.secret1,
        uri: acc.uri,
        serverTime: acc.serverTime,
        deviceId: acc.deviceId,
        steamId: acc.steamId,
      },
      hasRecoveryFile: Boolean(recoveryFileName),
      recoveryFileName,
      revocationConfirmed: false,
      lastError: null,
      startedAt: new Date().toISOString(),
      expiresAt: Date.now() + ENROLLMENT_IDLE_TIMEOUT_MS,
    };
    this._touchSessionExpiry();
    this.emit('status', this.getState());

    return {
      state: 'awaiting_revocation_confirm',
      accountId: acc.id,
      steamId: acc.steamId || null,
      revocationCode: acc.revocationCode,
      hasRecoveryFile: Boolean(recoveryFileName),
      recoveryFileName,
      needsReauth: true,
    };
  }

  async _buildCommunityFromMobileRefreshToken(mobileRefreshToken) {
    const session = new this._LoginSession(EAuthTokenPlatformType.MobileApp);
    session.refreshToken = mobileRefreshToken;
    if (typeof session.refreshAccessToken !== 'function') {
      throw makeHttpError('Steam MobileApp session refresh is unavailable.', 500);
    }
    await session.refreshAccessToken();
    const cookies = await session.getWebCookies();
    const accessToken = session.accessToken;
    if (!accessToken) {
      throw makeHttpError('Steam did not return a MobileApp access token from refresh token.', 502);
    }
    logger.addRedactedValues([accessToken, session.refreshToken, ...(Array.isArray(cookies) ? cookies : [])].filter(Boolean));
    const community = new this._SteamCommunity();
    community.setCookies(cookies);
    community.setMobileAppAccessToken(accessToken);
    return { community, accessToken, rotatedRefreshToken: session.refreshToken || mobileRefreshToken };
  }

  _archiveAndClearAccountAuthenticator(acc, reason = 'disabled', fallbackRevCode = '') {
    if (!acc || !this.configStore?.isVaultUnlocked?.()) return 0;
    const archivedList = Array.isArray(acc.archivedAuthenticators) ? [...acc.archivedAuthenticators] : [];
    archivedList.push({
      archivedAt: new Date().toISOString(),
      reason,
      steamId: acc.steamId || '',
      username: acc.username || '',
      sharedSecret: acc.sharedSecret || '',
      identitySecret: acc.identitySecret || '',
      revocationCode: acc.revocationCode || fallbackRevCode,
      serialNumber: acc.serialNumber || '',
      tokenGid: acc.tokenGid || '',
      secret1: acc.secret1 || '',
      uri: acc.uri || '',
      serverTime: acc.serverTime || '',
      deviceId: acc.deviceId || '',
      enrolledAt: acc.enrolledAt || null,
    });

    this.configStore.updateAccount(acc.id, {
      archivedAuthenticators: archivedList,
      sharedSecret: '',
      identitySecret: '',
      revocationCode: '',
      serialNumber: '',
      tokenGid: '',
      secret1: '',
      uri: '',
      serverTime: '',
      mobileRefreshToken: '',
      fullyEnrolled: false,
      sdaManaged: false,
      enrolledAt: null,
      enrollmentState: null,
    });
    return archivedList.length;
  }

  /**
   * Disable Steam Guard Mobile Authenticator on Steam WITHOUT requiring Master Passphrase or Steam password.
   * Uses the account's saved MobileApp refresh token (or OS Emergency Unlink Token, or saved vault credentials),
   * and archives old authenticator secrets inside the vault BEFORE clearing!
   */
  async disableTwoFactor({
    accountId = null,
    revocationCode = null,
    password = null,
    confirmedHold = false,
  } = {}) {
    this._requireUnlockedVault();

    if (confirmedHold !== true) {
      throw makeHttpError(
        'Please confirm that you understand removing the authenticator triggers a 15-day Steam trade/market hold.',
        400
      );
    }

    const acc = this.configStore.getAccountRaw(accountId);
    if (!acc) {
      throw makeHttpError('Account not found in vault.', 404);
    }
    if (!acc.sharedSecret && !acc.revocationCode) {
      throw makeHttpError('This account does not have a Steam Guard Mobile Authenticator configured.', 400);
    }

    const emergencyTok = this.runnerTokenStore?.loadEmergencyUnlinkToken?.(acc.id) || null;
    const effectiveRev = String(revocationCode || acc.revocationCode || emergencyTok?.revocationCode || '')
      .trim()
      .toUpperCase();

    if (!/^R[0-9A-Z]{4,12}$/.test(effectiveRev)) {
      throw makeHttpError(
        'No stored revocation code (Rxxxxx) was found for this account. Enter your Rxxxxx revocation code to disable 2FA.',
        400
      );
    }
    if (acc.revocationCode && revocationCode && !timingSafeCodeEqual(effectiveRev, acc.revocationCode)) {
      throw makeHttpError('Provided revocation code does not match the stored revocation code for this account.', 400);
    }
    logger.addRedactedValues([effectiveRev]);

    let community = null;
    const mobileRefreshToken = acc.mobileRefreshToken || emergencyTok?.mobileRefreshToken || '';

    // 1. Prefer passwordless MobileApp refresh token!
    if (mobileRefreshToken) {
      try {
        const built = await this._buildCommunityFromMobileRefreshToken(mobileRefreshToken);
        community = built.community;
      } catch (err) {
        logger.warn('sda', `MobileApp refresh token could not be used to disable 2FA (${err.message}); trying saved credentials...`);
      }
    }

    // 2. Fallback to saved credentials + auto-generated TOTP code (still zero password typing if password is in vault!)
    if (!community) {
      const effectivePassword = typeof password === 'string' && password.length > 0 ? password : acc.password;
      if (!acc.username || !effectivePassword) {
        throw makeHttpError(
          'Could not refresh MobileApp session and no saved Steam password is available. Enter your Steam password to finish removing 2FA.',
          400
        );
      }
      logger.addRedactedValues([effectivePassword]);
      await this._syncTimeOffset({ force: true });
      const twoFactorCode = acc.sharedSecret
        ? this._SteamTotp.generateAuthCode(acc.sharedSecret, this._timeOffset)
        : undefined;

      const { mobileSession, startRes, authPromise } = await this._authenticateMobileSession({
        accountName: acc.username,
        password: effectivePassword,
        steamGuardCode: twoFactorCode,
      });

      if (startRes?.actionRequired) {
        try {
          mobileSession.cancelLoginAttempt?.();
        } catch {}
        throw makeHttpError(
          'Steam requested additional Guard verification during disableTwoFactor login. Verify your TOTP secret/clock and retry.',
          400
        );
      }

      await this._awaitAuthenticated(authPromise, 30_000);
      const built = await this._buildCommunityFromMobileSession(mobileSession);
      community = built.community;
    }

    await new Promise((resolve, reject) => {
      community.disableTwoFactor(effectiveRev, (err) => {
        if (err) return reject(makeHttpError(`Steam disableTwoFactor failed: ${err.message}`, 400));
        resolve();
      });
    });

    const archivedCount = this._archiveAndClearAccountAuthenticator(acc, 'disabled', effectiveRev);
    this._mobileTokenCache.delete(acc.id);
    this.runnerTokenStore?.deleteEmergencyUnlinkToken?.(acc.id);

    if (this._session?.accountId === acc.id) {
      this._zeroizeSession();
      this.emit('status', this.getState());
    }

    logger.warn(
      'sda',
      `Disabled Steam Guard Mobile Authenticator for "${acc.label || acc.username}" (passwordless). Old secrets were archived inside the encrypted vault.`
    );

    return {
      disabled: true,
      accountId: acc.id,
      steamId: acc.steamId || null,
      archivedCount,
    };
  }

  /**
   * Emergency passwordless 2FA removal that works EVEN WHEN THE MASTER VAULT IS LOCKED (or during uninstall!).
   * Uses the OS-protected (Windows DPAPI / Linux keyring) Emergency Unlink Token containing ONLY
   * mobileRefreshToken + revocationCode (zero passwords, zero shared_secret, zero identity_secret).
   */
  async emergencyDisableTwoFactor({ accountId, confirmedHold = false } = {}) {
    if (confirmedHold !== true) {
      throw makeHttpError(
        'Please confirm that removing the Steam Authenticator reverts the account to Email Guard and triggers a 15-day Steam hold.',
        400
      );
    }

    const token = this.runnerTokenStore?.loadEmergencyUnlinkToken?.(accountId);
    if (!token || !token.mobileRefreshToken || !token.revocationCode) {
      throw makeHttpError(
        'No OS-protected emergency unlink token was found for this account on this computer.',
        404
      );
    }

    logger.addRedactedValues([token.mobileRefreshToken, token.revocationCode]);

    const { community } = await this._buildCommunityFromMobileRefreshToken(token.mobileRefreshToken);

    await new Promise((resolve, reject) => {
      community.disableTwoFactor(token.revocationCode, (err) => {
        if (err) return reject(makeHttpError(`Steam disableTwoFactor failed: ${err.message}`, 400));
        resolve();
      });
    });

    this._mobileTokenCache.delete(token.accountId);
    this.runnerTokenStore.deleteEmergencyUnlinkToken(token.accountId);

    // If vault happens to be unlocked right now, also archive & clear active 2FA fields in vault
    let archivedCount = 0;
    if (this.configStore?.isVaultUnlocked?.()) {
      const acc = this.configStore.getAccountRaw(token.accountId);
      if (acc) {
        archivedCount = this._archiveAndClearAccountAuthenticator(
          acc,
          'emergency_disabled',
          token.revocationCode
        );
      }
    }

    logger.warn(
      'sda',
      `Emergency-removed Steam Guard Mobile Authenticator for "${token.label || token.username || token.accountId}" without password. You can now switch back to your phone authenticator.`
    );

    return {
      disabled: true,
      emergency: true,
      accountId: token.accountId,
      label: token.label || token.username || token.accountId,
      steamId: token.steamId || null,
      archivedCount,
    };
  }

  /**
   * Export account authenticator as encrypted (.sas-mafile.enc) or plaintext (.maFile) JSON.
   * Requires single-use step-up Master Passphrase token. NEVER writes export file to disk.
   */
  exportMaFile({ accountId = null, format = 'encrypted', exportPassphrase = '', stepUpToken } = {}) {
    this._requireUnlockedVault();

    if (!this.configStore.consumeStepUpToken(stepUpToken)) {
      throw makeHttpError(
        'Step-up Master Passphrase verification is required or has expired.',
        403,
        { code: 'STEP_UP_REQUIRED' }
      );
    }

    const acc = this.configStore.getAccountRaw(accountId);
    if (!acc) {
      throw makeHttpError('Account not found in vault.', 404);
    }
    if (!acc.sharedSecret && !acc.identitySecret) {
      throw makeHttpError('This account has no Steam Guard authenticator secrets to export.', 400);
    }

    const safeId = String(acc.steamId || acc.username || acc.id).replace(/[^0-9a-zA-Z_-]/g, '') || 'account';
    const maFileObj = {
      shared_secret: acc.sharedSecret || '',
      serial_number: acc.serialNumber || '',
      revocation_code: acc.revocationCode || '',
      uri: acc.uri || '',
      server_time: acc.serverTime || '',
      account_name: acc.username || '',
      token_gid: acc.tokenGid || '',
      identity_secret: acc.identitySecret || '',
      secret_1: acc.secret1 || '',
      status: 1,
      device_id: acc.deviceId || (acc.steamId ? this._SteamTotp.getDeviceID(acc.steamId) : ''),
      fully_enrolled: Boolean(acc.fullyEnrolled),
      Session: {
        SteamID: acc.steamId || '',
      },
    };

    if (format === 'plaintext') {
      logger.warn('sda', `Exported plaintext .maFile download for "${acc.label || acc.username}".`);
      return {
        format: 'plaintext',
        filename: `${safeId}.maFile`,
        contentType: 'application/json; charset=utf-8',
        content: JSON.stringify(maFileObj, null, 2),
      };
    }

    if (format !== 'encrypted') {
      throw makeHttpError('Invalid export format. Expected "encrypted" or "plaintext".', 400);
    }

    logger.addRedactedValues([exportPassphrase].filter(Boolean));
    const bundle = encryptExportedMaFile(maFileObj, exportPassphrase, this._scryptParams);
    logger.info('sda', `Exported encrypted .sas-mafile.enc backup for "${acc.label || acc.username}".`);
    return {
      format: 'encrypted',
      filename: `${safeId}.sas-mafile.enc`,
      contentType: 'application/json; charset=utf-8',
      content: JSON.stringify(bundle, null, 2),
    };
  }

  /**
   * Reveal stored revocation code (Rxxxxx) after step-up Master Passphrase verification.
   */
  revealRevocationCode({ accountId = null, stepUpToken } = {}) {
    this._requireUnlockedVault();

    if (!this.configStore.consumeStepUpToken(stepUpToken)) {
      throw makeHttpError(
        'Step-up Master Passphrase verification is required or has expired.',
        403,
        { code: 'STEP_UP_REQUIRED' }
      );
    }

    const acc = this.configStore.getAccountRaw(accountId);
    if (!acc) {
      throw makeHttpError('Account not found in vault.', 404);
    }
    if (!acc.revocationCode) {
      throw makeHttpError('No revocation code is stored for this account.', 404);
    }

    return {
      accountId: acc.id,
      steamId: acc.steamId || null,
      revocationCode: acc.revocationCode,
    };
  }

  // --- Built-in Authenticator Sign-In Approvals ("Did you just try to sign in?" / QR Approvals) ---

  _cacheMobileAccessToken(accountId, accessToken) {
    if (!accountId || !accessToken) return;
    let expiresAtMs = Date.now() + 10 * 60 * 1000;
    try {
      const parts = String(accessToken).split('.');
      if (parts.length >= 2) {
        const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
        if (Number.isFinite(Number(payload.exp))) {
          expiresAtMs = Number(payload.exp) * 1000;
        }
      }
    } catch {
      // Fallback 10m TTL
    }
    this._mobileTokenCache.set(accountId, { accessToken, expiresAtMs });
  }

  async _getMobileAccessToken(accountId = null, { forceRefresh = false } = {}) {
    this._requireUnlockedVault();
    const acc = this.configStore.getAccountRaw(accountId);
    if (!acc) {
      throw makeHttpError('Account not found in vault.', 404);
    }
    if (!acc.sharedSecret) {
      throw makeHttpError('This account does not have a Steam Guard shared_secret configured.', 400);
    }

    const cached = this._mobileTokenCache.get(acc.id);
    if (!forceRefresh && cached && cached.expiresAtMs - Date.now() > 60_000) {
      return { acc, accessToken: cached.accessToken };
    }

    // 1. Try refreshing from stored MobileApp refresh token (no password needed!)
    if (acc.mobileRefreshToken) {
      try {
        const session = new this._LoginSession(EAuthTokenPlatformType.MobileApp);
        session.refreshToken = acc.mobileRefreshToken;
        if (typeof session.refreshAccessToken === 'function') {
          await session.refreshAccessToken();
          if (session.accessToken) {
            logger.addRedactedValues([session.accessToken, session.refreshToken].filter(Boolean));
            this._cacheMobileAccessToken(acc.id, session.accessToken);
            if (session.refreshToken && session.refreshToken !== acc.mobileRefreshToken) {
              try {
                this.configStore.updateAccount(acc.id, { mobileRefreshToken: session.refreshToken });
                this._syncEmergencyUnlinkTokenForAccount(acc.id);
              } catch {}
            }
            return { acc, accessToken: session.accessToken };
          }
        }
      } catch (err) {
        logger.warn('sda', `Stored MobileApp token refresh failed (${err.message}); authenticating with saved 2FA secret...`);
      }
    }

    // 2. Authenticate a fresh MobileApp session automatically using saved credentials + built-in TOTP!
    if (!acc.username || !acc.password) {
      throw makeHttpError(
        'Saved Steam username and password (or a MobileApp session from SDA enrollment) are required to check Steam sign-in approvals.',
        400
      );
    }

    await this._syncTimeOffset();
    const twoFactorCode = this._SteamTotp.generateAuthCode(acc.sharedSecret, this._timeOffset);
    const { mobileSession, startRes, authPromise } = await this._authenticateMobileSession({
      accountName: acc.username,
      password: acc.password,
      steamGuardCode: twoFactorCode,
    });

    if (startRes?.actionRequired) {
      try {
        mobileSession.cancelLoginAttempt?.();
      } catch {}
      throw makeHttpError(
        'Steam requested extra verification while opening the MobileApp approver session. Ensure your clock and shared_secret are valid.',
        400
      );
    }

    await this._awaitAuthenticated(authPromise, 30_000);
    const accessToken = mobileSession.accessToken;
    const refreshToken = mobileSession.refreshToken;
    if (!accessToken) {
      throw makeHttpError('Steam did not return a MobileApp access token.', 502);
    }

    logger.addRedactedValues([accessToken, refreshToken].filter(Boolean));
    this._cacheMobileAccessToken(acc.id, accessToken);
    if (refreshToken) {
      try {
        this.configStore.updateAccount(acc.id, { mobileRefreshToken: refreshToken });
        this._syncEmergencyUnlinkTokenForAccount(acc.id);
      } catch {}
    }

    return { acc, accessToken };
  }

  /**
   * Fetch pending Steam Guard Mobile sign-in approval requests ("Did you just try to sign in?")
   * for an enrolled account so the user can Approve or Deny them right inside the dashboard.
   */
  async getPendingLoginApprovals(accountId = null) {
    const { acc, accessToken } = await this._getMobileAccessToken(accountId);
    const url = `https://api.steampowered.com/IAuthenticationService/GetAuthSessionsForAccount/v1/?access_token=${encodeURIComponent(
      accessToken
    )}`;

    const res = await this._fetch(url, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(15_000),
    });

    if (res.status === 401 || res.status === 403) {
      this._mobileTokenCache.delete(acc.id);
      throw makeHttpError('Steam MobileApp token expired. Click Check Sign-In Requests again to refresh.', 401);
    }
    if (!res.ok) {
      throw makeHttpError(`Steam returned HTTP ${res.status} checking pending sign-in approvals.`, 502);
    }

    const body = await res.json();
    const rawIds = Array.isArray(body?.response?.client_ids) ? body.response.client_ids : [];
    const approver = new this._LoginApprover(accessToken, acc.sharedSecret);
    const platformNames = {
      1: 'Steam Client',
      2: 'Web Browser',
      3: 'Steam Mobile App',
    };

    const sessions = [];
    for (const rawClientId of rawIds) {
      const clientId = String(rawClientId || '').trim();
      if (!/^\d+$/.test(clientId)) continue;
      try {
        const info = await approver.getAuthSessionInfo(`https://s.team/q/1/${clientId}`);
        sessions.push({
          accountId: acc.id,
          accountLabel: acc.label || acc.username,
          clientId,
          version: Number(info?.version || 1),
          deviceFriendlyName: info?.deviceFriendlyName || 'Steam Sign-In Request',
          platformType: info?.platformType ?? 0,
          platformLabel: platformNames[info?.platformType] || 'Steam',
          ip: info?.ip || '',
          city: info?.location?.city || '',
          state: info?.location?.state || '',
          geoloc: info?.location?.geoloc || '',
          locationMismatch: Boolean(info?.locationMismatch),
          highUsageLogin: Boolean(info?.highUsageLogin),
          requestedPersistence: info?.requestedPersistence ?? ESessionPersistence.Persistent,
        });
      } catch (err) {
        logger.warn('sda', `Could not load details for pending sign-in session ${clientId}: ${err.message}`);
      }
    }

    return {
      accountId: acc.id,
      accountLabel: acc.label || acc.username,
      checkedAt: new Date().toISOString(),
      sessions,
    };
  }

  /**
   * Approve or Deny a pending Steam sign-in request (either by clientId+version or a Steam QR challenge URL).
   */
  async respondToLoginApproval({
    accountId = null,
    clientId = null,
    version = 1,
    qrUrl = null,
    approve = true,
    persistence = ESessionPersistence.Persistent,
  } = {}) {
    const { acc, accessToken } = await this._getMobileAccessToken(accountId);
    let challengeUrl = '';
    if (typeof qrUrl === 'string' && qrUrl.trim()) {
      const trimmed = qrUrl.trim();
      if (!/^https?:\/\/s\.team\/q\/\d+\/\d+(\?.*)?$/i.test(trimmed)) {
        throw makeHttpError('Invalid Steam QR sign-in URL (expected https://s.team/q/...).', 400);
      }
      challengeUrl = trimmed;
    } else {
      const cleanClientId = String(clientId || '').trim();
      const cleanVersion = Math.max(1, Math.round(Number(version || 1)));
      if (!/^\d+$/.test(cleanClientId)) {
        throw makeHttpError('A valid sign-in session clientId (or Steam QR URL) is required.', 400);
      }
      challengeUrl = `https://s.team/q/${cleanVersion}/${cleanClientId}`;
    }

    const approver = new this._LoginApprover(accessToken, acc.sharedSecret);
    await approver.approveAuthSession({
      qrChallengeUrl: challengeUrl,
      approve: Boolean(approve),
      persistence: Number.isInteger(Number(persistence))
        ? Number(persistence)
        : ESessionPersistence.Persistent,
    });

    logger.success(
      'sda',
      `${approve ? 'Approved' : 'Denied'} Steam sign-in request for "${acc.label || acc.username}".`
    );

    return {
      accountId: acc.id,
      approved: Boolean(approve),
      clientId: clientId ? String(clientId) : null,
    };
  }
}
