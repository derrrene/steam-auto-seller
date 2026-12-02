import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import SteamUser from 'steam-user';
import SteamCommunity from 'steamcommunity';
import SteamTotp from 'steam-totp';
import { EAuthSessionGuardType, EAuthTokenPlatformType, LoginSession } from 'steam-session';
import {
  formatCurrencyAmount,
  getCurrencyByCountry,
  getCurrencyInfo,
  parseSteamWalletInfoHtml,
  parseStoreAccountWalletHtml,
} from '../utils/currencies.js';
import { logger } from './logger.js';

export class SteamClientService extends EventEmitter {
  constructor(configStore, { clusterCoordinator = null } = {}) {
    super();
    this.configStore = configStore;
    this.clusterCoordinator = clusterCoordinator;
    this.client = null;
    this.community = new SteamCommunity();
    this.status = 'disconnected'; // disconnected | connecting | awaiting_guard | connected | error
    this.lastError = null;
    this.activeAccountId = null;
    this.steamId = null;
    this.personaName = null;
    this.accountCountry = null;
    this.hasWallet = false;
    this.walletBalance = null;
    this.walletPendingBalance = 0;
    this.walletCurrency = null;
    this.walletUpdatedAt = null;
    this.sessionId = null;
    this.cookies = [];
    this.timeOffset = 0;
    this._connectGen = 0;
    this._inventoryCacheEpoch = 0;
    this._lastWebLogOnAt = 0;
    this._usedRefreshToken = false;
    this._scopedCredentials = null;
    this._onScopedRefreshTokenUpdated = null;
    this._pendingGuardCallback = null;
    this._pendingGuardDomain = null;
    this._awaitingDeviceConfirm = false;
    this._activeLoginSession = null;
    this._inventoryCache = new Map();
    this._inventoryInFlight = new Map();

    // Automatically refresh expired web cookies when CM client is still connected (debounced)
    this.community.on('sessionExpired', (err) => {
      if (!this.client || this.status !== 'connected') return;
      const now = Date.now();
      if (now - this._lastWebLogOnAt < 5000) return;
      this._lastWebLogOnAt = now;
      logger.warn(
        'steam',
        `Steam web session expired${err?.message ? ` (${err.message})` : ''} — requesting fresh web cookies...`
      );
      try {
        this.client.webLogOn();
      } catch (reErr) {
        logger.error('steam', `Failed to refresh Steam web session: ${reErr.message}`);
      }
    });
  }

  isLoggedIn() {
    return (
      this.status === 'connected' &&
      Boolean(this.steamId) &&
      Boolean(this.sessionId) &&
      this.cookies.length > 0
    );
  }

  _getUniqueLogonId() {
    try {
      const nodeId = this.configStore?.getLocalNodeId?.() || '';
      if (!nodeId) return 1;
      const hash = crypto.createHash('sha256').update(`sas-logon-id:${nodeId}`).digest();
      return (hash.readUInt32BE(0) & 0x7fffffff) || 1;
    } catch {
      return 1;
    }
  }

  _handleLogonSessionReplaced(client = null) {
    if (client) {
      try {
        client.removeAllListeners?.();
        client.logOff?.();
      } catch {
        // Ignore cleanup errors on already-dropped session
      }
    }
    this.client = null;
    this.cookies = [];
    this.sessionId = null;
    this._pendingGuardCallback = null;
    this._awaitingDeviceConfirm = false;

    const isStandby = Boolean(this.clusterCoordinator && !this.clusterCoordinator.shouldRunAutomation());
    if (isStandby) {
      const leaderName = this.clusterCoordinator.getStatus?.().leaderName || 'Primary PC';
      this.status = 'disconnected';
      this.lastError = null;
      logger.info(
        'steam',
        `Steam session is active on Primary PC "${leaderName}" — staying in Standby mode (live 2FA Guard codes still work; will reconnect automatically on failover).`
      );
      this.emit('status', this.getStatus());
      return;
    }

    this.status = 'disconnected';
    this.lastError =
      'Another PC or Steam client signed into this account (LogonSessionReplaced). Click Reconnect to take back the session.';
    logger.warn(
      'steam',
      'Disconnected by Steam (LogonSessionReplaced): another PC or client signed into the same Steam account.'
    );
    this.emit('status', this.getStatus());
  }

  getStatus() {
    let secrets = {};
    if (this._scopedCredentials) {
      secrets = {
        id: this._scopedCredentials.accountId || this.activeAccountId || null,
        label: this._scopedCredentials.label || 'Scheduled Runner',
        steamId: this._scopedCredentials.steamId || null,
        username: this._scopedCredentials.username || '',
        hasSharedSecret: false,
        hasIdentitySecret: Boolean(
          this._scopedCredentials.mode === 'list_and_confirm' && this._scopedCredentials.identitySecret
        ),
      };
    } else {
      try {
        secrets = this.configStore.getSafeAccountInfo(this.activeAccountId) || {};
      } catch {
        secrets = {};
      }
    }
    const cfg = this.configStore.getConfig().general;
    const activeCurrency = this.walletCurrency || getCurrencyInfo(cfg.currency || 1);
    return {
      status: this.status,
      lastError: this.lastError,
      accountId: this.activeAccountId || secrets.id || null,
      accountLabel: secrets.label || secrets.username || '',
      steamId: this.steamId || secrets.steamId || null,
      personaName: this.personaName,
      accountCountry: this.accountCountry,
      hasWallet: this.hasWallet,
      walletBalance: this.walletBalance,
      walletPendingBalance: this.walletPendingBalance || 0,
      walletCurrency: activeCurrency,
      walletFormatted:
        this.walletBalance !== null ? formatCurrencyAmount(this.walletBalance, activeCurrency) : null,
      walletPendingFormatted:
        this.walletPendingBalance > 0
          ? formatCurrencyAmount(this.walletPendingBalance, activeCurrency)
          : null,
      walletUpdatedAt: this.walletUpdatedAt,
      awaitingGuardCode: Boolean(this._pendingGuardCallback || this._awaitingDeviceConfirm),
      awaitingDeviceConfirm: Boolean(this._awaitingDeviceConfirm),
      acceptsGuardCode: Boolean(this._pendingGuardCallback),
      guardDomain: this._pendingGuardDomain,
      hasSharedSecret: Boolean(secrets.hasSharedSecret),
      hasIdentitySecret: Boolean(secrets.hasIdentitySecret),
      username: secrets.username || '',
      scopedSession: Boolean(this._scopedCredentials),
    };
  }

  async syncSteamTimeOffset(timeoutMs = 10_000) {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        logger.warn(
          'steam',
          `Steam time offset sync timed out after ${timeoutMs}ms — using cached offset (${this.timeOffset}s).`
        );
        resolve(this.timeOffset);
      }, timeoutMs);
      timer.unref?.();

      try {
        SteamTotp.getTimeOffset((err, offset) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (!err && Number.isFinite(offset)) {
            this.timeOffset = offset;
            logger.info('steam', `Synced Steam server time offset: ${offset}s`);
          }
          resolve(this.timeOffset);
        });
      } catch {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(this.timeOffset);
        }
      }
    });
  }

  /**
   * Generate a live Steam Guard TOTP code for any specified account without switching active session.
   */
  getAuthCodeForAccount(accountId) {
    if (!accountId) return null;
    try {
      const secrets = this.configStore.getSecrets(accountId);
      if (!secrets?.sharedSecret) return null;
      return {
        accountId,
        code: SteamTotp.generateAuthCode(secrets.sharedSecret, this.timeOffset),
        secondsRemaining: 30 - (Math.floor(Date.now() / 1000 + this.timeOffset) % 30),
      };
    } catch {
      return null;
    }
  }

  generateCurrentAuthCode(accountId = null) {
    const targetId = accountId || this.activeAccountId || this.configStore.getActiveAccountId?.();
    if (!targetId) {
      try {
        const { sharedSecret } = this.configStore.getSecrets();
        if (!sharedSecret) return null;
        return {
          code: SteamTotp.generateAuthCode(sharedSecret, this.timeOffset),
          secondsRemaining: 30 - (Math.floor(Date.now() / 1000 + this.timeOffset) % 30),
        };
      } catch {
        return null;
      }
    }
    return this.getAuthCodeForAccount(targetId);
  }

  async connect({
    manualAuthCode = null,
    accountId = null,
    scopedCredentials = null,
    onScopedRefreshTokenUpdated = null,
    _skipRefreshToken = false,
  } = {}) {
    const isScoped = Boolean(scopedCredentials && typeof scopedCredentials === 'object');
    let secrets = null;
    let targetAccountId = null;

    if (isScoped) {
      if (!scopedCredentials.refreshToken || typeof scopedCredentials.refreshToken !== 'string') {
        throw new Error('Scoped runner credentials are missing a valid Steam refreshToken.');
      }
      secrets = {
        id: scopedCredentials.accountId || accountId || null,
        label: scopedCredentials.label || 'Scheduled Runner',
        username: scopedCredentials.username || '',
        password: '',
        sharedSecret: '',
        identitySecret:
          scopedCredentials.mode === 'list_and_confirm' ? scopedCredentials.identitySecret || '' : '',
        refreshToken: scopedCredentials.refreshToken,
        steamId: scopedCredentials.steamId || null,
      };
      targetAccountId = secrets.id;
    } else {
      if (accountId) {
        this.configStore.setActiveAccount(accountId);
      }
      secrets = this.configStore.getSecrets(accountId);
      const canUseRefresh = Boolean(!_skipRefreshToken && secrets.refreshToken && !manualAuthCode);
      const canUsePassword = Boolean(secrets.username && secrets.password);
      if (!canUseRefresh && !canUsePassword) {
        throw new Error(
          secrets.username || secrets.refreshToken
            ? 'Username and password are required to sign in.'
            : 'Steam username/password or .maFile must be configured first.'
        );
      }
      targetAccountId = secrets.id || this.configStore.getActiveAccountId();
    }

    // Tear down any previous connection / login session and advance generation BEFORE awaiting
    if (this.client || this._activeLoginSession || this.status !== 'disconnected') {
      this.disconnect();
    }
    const gen = ++this._connectGen;

    this.activeAccountId = targetAccountId;
    this._scopedCredentials = isScoped ? { ...scopedCredentials } : null;
    this._onScopedRefreshTokenUpdated =
      isScoped && typeof onScopedRefreshTokenUpdated === 'function' ? onScopedRefreshTokenUpdated : null;

    this.status = 'connecting';
    this.lastError = null;
    this._pendingGuardCallback = null;
    this._awaitingDeviceConfirm = false;
    this._pendingGuardDomain = null;
    this.emit('status', this.getStatus());

    await this.syncSteamTimeOffset();

    // Another connect() or disconnect() happened while syncing time offset — abort cleanly!
    if (gen !== this._connectGen) {
      return;
    }

    const client = new SteamUser({ autoRelogin: true });
    this.client = client;

    client.on('loggedOn', () => {
      if (gen !== this._connectGen || this.client !== client) return;
      this.steamId = client.steamID?.getSteamID64() || null;
      if (this.steamId && targetAccountId && !isScoped) {
        try {
          this.configStore.updateSecrets({ steamId: this.steamId }, targetAccountId);
        } catch {
          // Vault may have locked mid-connect
        }
      }
      logger.success('steam', `Logged into Steam (${secrets.label || secrets.username || targetAccountId || 'scoped'})`);
    });

    client.on('accountInfo', (name, country) => {
      if (gen !== this._connectGen || this.client !== client) return;
      this.personaName = name;
      if (country) {
        this.accountCountry = country;
        if (!this.walletCurrency) {
          const info = getCurrencyByCountry(country);
          this.walletCurrency = info;
          const changed = this.configStore.applyDetectedCurrency(info.id);
          if (this.walletBalance === null) this.walletBalance = 0;
          this.walletUpdatedAt = new Date().toISOString();
          logger.info(
            'steam',
            `Detected Steam region (${country}): ${info.code} | Wallet ${formatCurrencyAmount(this.walletBalance, info)}`
          );
          this.emit('walletUpdated', { currency: info, balance: this.walletBalance, currencyChanged: changed });
        }
      }
      this.emit('status', this.getStatus());
    });

    client.on('wallet', (hasWallet, currency, balance) => {
      if (gen !== this._connectGen || this.client !== client) return;
      this.hasWallet = Boolean(hasWallet);
      const info = currency
        ? getCurrencyInfo(currency)
        : this.walletCurrency || getCurrencyByCountry(this.accountCountry);
      this.walletCurrency = {
        ...info,
        walletFeeMinimum: this.walletCurrency?.id === info.id ? this.walletCurrency.walletFeeMinimum ?? null : null,
        walletCurrencyIncrement:
          this.walletCurrency?.id === info.id ? this.walletCurrency.walletCurrencyIncrement ?? null : null,
      };
      this.walletBalance = Number.isFinite(Number(balance)) ? Number(balance) : 0;
      this.walletUpdatedAt = new Date().toISOString();
      const changed = this.configStore.applyDetectedCurrency(info.id);
      logger.info(
        'steam',
        `Detected Steam Wallet: ${formatCurrencyAmount(this.walletBalance, info)} (${info.code}${
          this.hasWallet ? '' : ', unfunded'
        })`
      );
      this.emit('walletUpdated', { currency: this.walletCurrency, balance: this.walletBalance, currencyChanged: changed });
      this.emit('status', this.getStatus());
    });

    // Also read raw ClientWalletInfoUpdate (EMsg 5528) so 64-bit balances & pending market funds aren't missed
    if (client._handlerManager?.add) {
      client._handlerManager.add(5528, (body) => {
        if (gen !== this._connectGen || this.client !== client || !body) return;
        const info = body.currency
          ? getCurrencyInfo(body.currency)
          : this.walletCurrency || getCurrencyByCountry(this.accountCountry);
        // Steam ALWAYS encodes EMsg 5528 balance64 / balance64_delayed in hundredths (minor units),
        // even for zero-decimal currencies (JPY/KRW/VND/IDR/CLP).
        const divisor = 100;
        const rawBal = Number(body.balance64 ?? body.balance ?? 0);
        const rawPending = Number(body.balance64_delayed ?? body.balance_delayed ?? 0);
        if (Number.isFinite(rawBal)) {
          this.walletBalance = Number((rawBal / divisor).toFixed(info.decimals));
        }
        if (Number.isFinite(rawPending)) {
          this.walletPendingBalance = Number((rawPending / divisor).toFixed(info.decimals));
        }
        if (body.has_wallet) this.hasWallet = true;
        this.walletCurrency = {
          ...info,
          walletFeeMinimum: this.walletCurrency?.id === info.id ? this.walletCurrency.walletFeeMinimum ?? null : null,
          walletCurrencyIncrement:
            this.walletCurrency?.id === info.id ? this.walletCurrency.walletCurrencyIncrement ?? null : null,
        };
        this.walletUpdatedAt = new Date().toISOString();
        const changed = this.configStore.applyDetectedCurrency(info.id);
        this.emit('walletUpdated', {
          currency: this.walletCurrency,
          balance: this.walletBalance,
          currencyChanged: changed,
        });
        this.emit('status', this.getStatus());
      });
    }

    client.on('refreshToken', (token) => {
      if (gen !== this._connectGen || this.client !== client) return;
      if (isScoped) {
        if (this._scopedCredentials) {
          this._scopedCredentials.refreshToken = token;
        }
        if (this._onScopedRefreshTokenUpdated) {
          Promise.resolve(this._onScopedRefreshTokenUpdated(token)).catch((err) => {
            logger.warn('steam', `Could not persist rotated scoped refresh token: ${err.message}`);
          });
        }
        logger.info('steam', 'Rotated scoped Steam refresh token for scheduled runner.');
        return;
      }
      try {
        this.configStore.updateSecrets({ refreshToken: token }, targetAccountId);
        logger.info('steam', 'Saved Steam refresh token locally for automatic re-login.');
      } catch (err) {
        logger.warn('steam', `Could not save refreshed token (vault locked?): ${err.message}`);
      }
    });

    let retriedTotpDrift = false;
    client.on('steamGuard', (domain, callback, lastCodeWrong) => {
      if (gen !== this._connectGen || this.client !== client) return;
      if (!isScoped) {
        try {
          const currentSecrets = this.configStore.getSecrets(targetAccountId);
          if (currentSecrets.sharedSecret && !lastCodeWrong) {
            const code = SteamTotp.generateAuthCode(currentSecrets.sharedSecret, this.timeOffset);
            logger.info('steam', 'Auto-generated Steam Guard 2FA login code from shared_secret.');
            callback(code);
            return;
          }
          if (currentSecrets.sharedSecret && lastCodeWrong && !retriedTotpDrift) {
            retriedTotpDrift = true;
            logger.warn('steam', 'Steam rejected 2FA code — re-syncing Steam clock offset and retrying once...');
            this.syncSteamTimeOffset()
              .then(() => {
                if (gen !== this._connectGen || this.client !== client) return;
                const retryCode = SteamTotp.generateAuthCode(currentSecrets.sharedSecret, this.timeOffset);
                callback(retryCode);
              })
              .catch(() => {
                if (gen !== this._connectGen || this.client !== client) return;
                this.status = 'awaiting_guard';
                this._pendingGuardCallback = callback;
                this._pendingGuardDomain = domain || 'Steam Mobile Authenticator';
                this.lastError = 'Auto-generated 2FA code was rejected. Enter a fresh code manually.';
                this.emit('status', this.getStatus());
              });
            return;
          }
        } catch {
          // Fall through to manual guard code
        }
      }

      if (manualAuthCode && !lastCodeWrong) {
        const code = manualAuthCode;
        manualAuthCode = null;
        callback(code);
        return;
      }

      this.status = 'awaiting_guard';
      this._pendingGuardCallback = callback;
      this._pendingGuardDomain = domain || 'Steam Mobile Authenticator';
      this.lastError = lastCodeWrong ? 'Previous Steam Guard code was rejected. Please enter a fresh code.' : null;
      logger.warn('steam', `Waiting for manual Steam Guard code (${this._pendingGuardDomain})...`);
      this.emit('status', this.getStatus());
    });

    client.on('webSession', (sessionID, cookies) => {
      if (gen !== this._connectGen || this.client !== client) return;
      this.sessionId = sessionID;
      this.cookies = cookies;
      this.community.setCookies(cookies);
      this.status = 'connected';
      this.lastError = null;
      this._pendingGuardCallback = null;
      this._awaitingDeviceConfirm = false;

      // Sync wallet immediately if steam-user already populated client.wallet before webSession
      if (client.wallet) {
        this.hasWallet = Boolean(client.wallet.hasWallet);
        const info = client.wallet.currency
          ? getCurrencyInfo(client.wallet.currency)
          : this.walletCurrency || getCurrencyByCountry(this.accountCountry);
        this.walletCurrency = {
          ...info,
          walletFeeMinimum: this.walletCurrency?.id === info.id ? this.walletCurrency.walletFeeMinimum ?? null : null,
          walletCurrencyIncrement:
            this.walletCurrency?.id === info.id ? this.walletCurrency.walletCurrencyIncrement ?? null : null,
        };
        this.walletBalance = Number.isFinite(Number(client.wallet.balance))
          ? Number(client.wallet.balance)
          : 0;
        this.walletUpdatedAt = new Date().toISOString();
        const changed = this.configStore.applyDetectedCurrency(info.id);
        this.emit('walletUpdated', {
          currency: this.walletCurrency,
          balance: this.walletBalance,
          currencyChanged: changed,
        });
      }

      logger.success('steam', 'Steam web session ready — inventory, pricing, and market listing enabled.');
      this.emit('status', this.getStatus());
      this.emit('webSessionReady');
      this.refreshWalletInfo().catch((err) => {
        logger.warn('steam', `Could not refresh wallet page: ${err.message}`);
      });
    });

    client.on('disconnected', (eresult, msg) => {
      if (gen !== this._connectGen || this.client !== client) return;
      logger.warn('steam', `Disconnected from Steam (${eresult}: ${msg || 'no reason'})`);
      if (this.status !== 'disconnected') {
        this.status = 'disconnected';
        this.emit('status', this.getStatus());
      }
    });

    client.on('error', (err) => {
      if (gen !== this._connectGen || this.client !== client) return;

      // Multi-PC / multi-session conflict: another PC (e.g. Primary) or Steam client took the session
      if (/LogonSessionReplaced/i.test(err?.message || '')) {
        this._handleLogonSessionReplaced(client);
        return;
      }

      const isTokenRejected =
        this._usedRefreshToken &&
        /InvalidPassword|Expired|AccessDenied|LogonDenied|Revoked|InvalidLoginAuthCode/i.test(err.message);

      if (isTokenRejected && !isScoped) {
        try {
          this.configStore.updateSecrets({ refreshToken: '' }, targetAccountId);
        } catch {
          // Ignore if vault locked
        }

        // Automatically fall back to saved username + password + sharedSecret if available!
        try {
          const freshSecrets = this.configStore.getSecrets(targetAccountId);
          if (!_skipRefreshToken && freshSecrets.username && freshSecrets.password && freshSecrets.sharedSecret) {
            logger.warn(
              'steam',
              'Saved Steam session token expired — automatically re-authenticating with saved credentials + 2FA secret...'
            );
            this.connect({ accountId: targetAccountId, _skipRefreshToken: true }).catch((fallbackErr) => {
              if (gen === this._connectGen) {
                this.status = 'error';
                this.lastError = fallbackErr.message;
                logger.error('steam', `Fallback Steam re-authentication failed: ${fallbackErr.message}`);
                this.emit('status', this.getStatus());
              }
            });
            return;
          }
        } catch {
          // Vault locked — fall through to error state
        }

        logger.warn('steam', 'Saved Steam session token expired — please reconnect in Steam & .maFile Setup.');
      }

      this.status = 'error';
      this.lastError = err.message;
      logger.error('steam', `Steam client error: ${err.message}`);
      this.emit('status', this.getStatus());
    });

    const uniqueLogonId = this._getUniqueLogonId();
    const logOnOptions = { logonID: uniqueLogonId };
    this._usedRefreshToken = false;
    if (!_skipRefreshToken && secrets.refreshToken && !manualAuthCode) {
      logOnOptions.refreshToken = secrets.refreshToken;
      this._usedRefreshToken = true;
      logger.info('steam', `Connecting to Steam as "${secrets.username || secrets.label || 'saved token'}"...`);
      client.logOn(logOnOptions);
      return;
    }

    // If shared_secret is available, sign in directly using auto-generated TOTP code
    if (secrets.sharedSecret) {
      logOnOptions.accountName = secrets.username;
      logOnOptions.password = secrets.password;
      logOnOptions.twoFactorCode = SteamTotp.generateAuthCode(secrets.sharedSecret, this.timeOffset);
      logger.info('steam', `Connecting to Steam as "${secrets.username}" with 2FA secret...`);
      client.logOn(logOnOptions);
      return;
    }

    // Modern interactive Steam Mobile App approval + optional 5-char Guard code via steam-session!
    // (steam-user cancels LoginSession immediately on actionRequired, breaking 1-tap phone Approve.)
    logger.info('steam', `Starting interactive Steam sign-in for "${secrets.username}"...`);
    const session = new LoginSession(EAuthTokenPlatformType.SteamClient);
    session.loginTimeout = 120000;
    this._activeLoginSession = session;

    const cleanupSession = (cancel = false) => {
      if (this._activeLoginSession === session) {
        this._activeLoginSession = null;
      }
      if (cancel) {
        try {
          session.cancelLoginAttempt();
        } catch {
          // Ignore cancel errors
        }
      }
      try {
        session.removeAllListeners();
      } catch {
        // Ignore
      }
    };

    session.on('remoteInteraction', () => {
      if (gen !== this._connectGen || this._activeLoginSession !== session) return;
      logger.info('steam', 'Sign-in prompt opened on your Steam Mobile app — tap Approve to finish signing in.');
    });

    session.on('authenticated', () => {
      if (gen !== this._connectGen || this._activeLoginSession !== session) {
        cleanupSession(false);
        return;
      }
      const token = session.refreshToken;
      cleanupSession(false);
      this._pendingGuardCallback = null;
      this._awaitingDeviceConfirm = false;
      this._pendingGuardDomain = null;
      this.status = 'connecting';
      this.lastError = null;
      try {
        this.configStore.updateSecrets({ refreshToken: token }, targetAccountId);
      } catch {
        // Ignore if vault locked
      }
      logger.success('steam', 'Steam sign-in approved! Connecting session...');
      this.emit('status', this.getStatus());
      this._usedRefreshToken = true;
      if (this.client === client) {
        client.logOn({ refreshToken: token, logonID: uniqueLogonId });
      }
    });

    session.on('timeout', () => {
      if (gen !== this._connectGen || this._activeLoginSession !== session) {
        cleanupSession(false);
        return;
      }
      cleanupSession(false);
      this._pendingGuardCallback = null;
      this._awaitingDeviceConfirm = false;
      this.status = 'error';
      this.lastError = 'Steam sign-in approval timed out. Click Connect to try again.';
      logger.warn('steam', this.lastError);
      this.emit('status', this.getStatus());
    });

    session.on('error', (err) => {
      if (gen !== this._connectGen || this._activeLoginSession !== session) {
        cleanupSession(false);
        return;
      }
      cleanupSession(false);
      this._pendingGuardCallback = null;
      this._awaitingDeviceConfirm = false;
      this.status = 'error';
      this.lastError = err.message;
      logger.error('steam', `Steam sign-in error: ${err.message}`);
      this.emit('status', this.getStatus());
    });

    try {
      const startRes = await session.startWithCredentials({
        accountName: secrets.username,
        password: secrets.password,
        steamGuardCode: manualAuthCode || undefined,
      });

      // Discard continuation if disconnect() or a newer connect() occurred mid-request!
      if (gen !== this._connectGen || this._activeLoginSession !== session) {
        cleanupSession(true);
        return;
      }

      if (startRes.actionRequired) {
        const actions = Array.isArray(startRes.validActions) ? startRes.validActions : [];
        const hasDeviceConfirm = actions.some((a) => a.type === EAuthSessionGuardType.DeviceConfirmation);
        const hasEmailConfirm = actions.some((a) => a.type === EAuthSessionGuardType.EmailConfirmation);
        const hasDeviceCode = actions.some((a) => a.type === EAuthSessionGuardType.DeviceCode);
        const emailAction = actions.find((a) => a.type === EAuthSessionGuardType.EmailCode);

        this.status = 'awaiting_guard';
        this._awaitingDeviceConfirm = hasDeviceConfirm || hasEmailConfirm;
        this._pendingGuardDomain = emailAction?.detail
          ? `email (${emailAction.detail})`
          : hasEmailConfirm
          ? 'Steam Email Confirmation (click the approval link sent to your email)'
          : hasDeviceConfirm
          ? 'Steam Mobile App (tap Approve on your phone, or enter code)'
          : 'Steam Mobile Authenticator';

        if (hasDeviceCode || emailAction) {
          this._pendingGuardCallback = async (code) => {
            if (gen !== this._connectGen || this._activeLoginSession !== session) return;
            try {
              await session.submitSteamGuardCode(code);
            } catch (err) {
              if (gen !== this._connectGen || this._activeLoginSession !== session) return;
              this.status = 'awaiting_guard';
              this.lastError = `Steam Guard code rejected (${err.message}). Try again or tap Approve on your phone.`;
              logger.warn('steam', this.lastError);
              this.emit('status', this.getStatus());
            }
          };
        }

        logger.warn(
          'steam',
          hasDeviceConfirm
            ? 'Steam sent a sign-in approval notification to your phone — tap Approve (or enter a 5-character Guard code).'
            : hasEmailConfirm
            ? 'Steam sent a sign-in confirmation email — click Approve in your email to finish signing in.'
            : `Waiting for Steam Guard code (${this._pendingGuardDomain})...`
        );
        this.emit('status', this.getStatus());
      }
    } catch (err) {
      cleanupSession(true);
      if (gen !== this._connectGen) return;
      this.status = 'error';
      this.lastError = err.message;
      logger.error('steam', `Steam login failed: ${err.message}`);
      this.emit('status', this.getStatus());
      throw err;
    }
  }

  submitGuardCode(code) {
    if (!this._pendingGuardCallback) {
      throw new Error('Steam is not currently waiting for a guard code.');
    }
    const cb = this._pendingGuardCallback;
    // Keep callback available in case steam-session rejects an invalid code so user can retry
    if (!this._activeLoginSession) {
      this._pendingGuardCallback = null;
    }
    this.status = 'connecting';
    this.lastError = null;
    this.emit('status', this.getStatus());
    Promise.resolve(cb(String(code).trim())).catch(() => {});
  }

  /**
   * Connect to a specific account (or active account, or scoped runner credentials)
   * and wait until webSession is ready.
   */
  async connectAndWait({
    accountId = null,
    timeoutMs = 30000,
    scopedCredentials = null,
    onScopedRefreshTokenUpdated = null,
  } = {}) {
    const isScoped = Boolean(scopedCredentials && typeof scopedCredentials === 'object');
    const targetId = isScoped
      ? scopedCredentials.accountId || accountId || null
      : accountId || this.configStore.getActiveAccountId();

    if (!isScoped && this.isLoggedIn() && this.activeAccountId === targetId && !this._scopedCredentials) {
      return this.getStatus();
    }

    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('Timed out waiting for Steam login/web session.'));
      }, timeoutMs);

      const onReady = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(this.getStatus());
      };

      const onStatus = (st) => {
        if (settled) return;
        if (st.status === 'error') {
          settled = true;
          cleanup();
          reject(new Error(st.lastError || 'Steam connection error'));
        } else if (st.status === 'awaiting_guard') {
          settled = true;
          cleanup();
          reject(
            new Error(
              'Account requires a manual Steam Guard code. Sign in once (to save a session token) or import its .maFile for unattended timed sells.'
            )
          );
        }
      };

      const cleanup = () => {
        clearTimeout(timer);
        this.off('webSessionReady', onReady);
        this.off('status', onStatus);
      };

      this.on('webSessionReady', onReady);
      this.on('status', onStatus);

      this.connect({
        accountId: targetId,
        scopedCredentials,
        onScopedRefreshTokenUpdated,
      }).catch((err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      });
    });
  }

  disconnect() {
    this._connectGen += 1;
    this._inventoryCacheEpoch += 1;

    if (this._activeLoginSession) {
      const sess = this._activeLoginSession;
      this._activeLoginSession = null;
      try {
        sess.cancelLoginAttempt();
      } catch {
        // Ignore cancel errors
      }
      try {
        sess.removeAllListeners();
      } catch {
        // Ignore
      }
    }
    if (this.client) {
      const cli = this.client;
      this.client = null;
      try {
        cli.logOff();
      } catch {
        // Ignore shutdown errors
      }
      try {
        cli.removeAllListeners();
      } catch {
        // Ignore
      }
    }
    this.status = 'disconnected';
    this.sessionId = null;
    this.cookies = [];
    this.steamId = null;
    this.personaName = null;
    this.accountCountry = null;
    this.hasWallet = false;
    this.walletBalance = null;
    this.walletPendingBalance = 0;
    this.walletCurrency = null;
    this.walletUpdatedAt = null;
    this._usedRefreshToken = false;
    this._scopedCredentials = null;
    this._onScopedRefreshTokenUpdated = null;
    this._pendingGuardCallback = null;
    this._awaitingDeviceConfirm = false;
    this._pendingGuardDomain = null;
    this._inventoryCache.clear();
    this._inventoryInFlight.clear();
    this.emit('status', this.getStatus());
    logger.info('steam', 'Disconnected from Steam.');
  }

  _httpGetText(uri) {
    return new Promise((resolve, reject) => {
      this.community.httpRequestGet({ uri }, (err, response, body) => {
        if (err) return reject(err);
        if (response.statusCode !== 200) {
          return reject(new Error(`HTTP ${response.statusCode} fetching ${uri}`));
        }
        resolve(String(body || ''));
      });
    });
  }

  /**
   * Fetch current Steam Wallet currency, available balance, and pending funds from
   * Steam inventory (`g_rgWalletInfo`) and `store.steampowered.com/account/` fallback.
   */
  async refreshWalletInfo() {
    if (!this.isLoggedIn()) {
      throw new Error('Not logged into Steam.');
    }

    const reqGen = this._connectGen;
    const reqSteamId = this.steamId;
    let parsedInv = null;
    let parsedStore = null;

    try {
      const invHtml = await this._httpGetText(
        `https://steamcommunity.com/profiles/${reqSteamId}/inventory/`
      );
      if (reqGen !== this._connectGen || reqSteamId !== this.steamId || !this.isLoggedIn()) {
        return this.getStatus();
      }
      parsedInv = parseSteamWalletInfoHtml(invHtml);
    } catch {
      // Fall through to store account page
    }

    try {
      const storeHtml = await this._httpGetText('https://store.steampowered.com/account/');
      if (reqGen !== this._connectGen || reqSteamId !== this.steamId || !this.isLoggedIn()) {
        return this.getStatus();
      }
      const countryHint = parsedInv?.country || this.accountCountry;
      parsedStore = parseStoreAccountWalletHtml(storeHtml, countryHint);
    } catch {
      // Keep inventory / CM wallet values
    }

    if (reqGen !== this._connectGen || reqSteamId !== this.steamId || !this.isLoggedIn()) {
      return this.getStatus();
    }

    if (!parsedInv && !parsedStore) {
      return this.getStatus();
    }

    const currencyId = parsedInv?.currencyId || parsedStore?.currencyId || null;
    const baseInfo = currencyId
      ? getCurrencyInfo(currencyId)
      : this.walletCurrency || getCurrencyByCountry(parsedInv?.country || this.accountCountry);

    const info = {
      ...baseInfo,
      walletFeeMinimum: parsedInv?.walletFeeMinimum ?? this.walletCurrency?.walletFeeMinimum ?? null,
      walletCurrencyIncrement:
        parsedInv?.walletCurrencyIncrement ?? this.walletCurrency?.walletCurrencyIncrement ?? null,
    };

    // Prefer non-null inventory balance, or higher of store/inv if one shows actual funds
    const balCandidates = [parsedInv?.balance, parsedStore?.balance].filter(
      (v) => v !== null && v !== undefined && Number.isFinite(v)
    );
    const pendCandidates = [parsedInv?.pendingBalance, parsedStore?.pendingBalance].filter(
      (v) => v !== null && v !== undefined && Number.isFinite(v)
    );

    if (parsedInv?.country) {
      this.accountCountry = parsedInv.country;
    }
    this.walletCurrency = info;
    if (balCandidates.length > 0) {
      const bestBal = parsedInv?.balance ?? parsedStore?.balance;
      this.walletBalance = bestBal === 0 && Math.max(...balCandidates) > 0 ? Math.max(...balCandidates) : bestBal;
      if (this.walletBalance > 0) this.hasWallet = true;
    }
    if (pendCandidates.length > 0) {
      this.walletPendingBalance = Math.max(...pendCandidates);
    }

    this.walletUpdatedAt = new Date().toISOString();
    const changed = this.configStore.applyDetectedCurrency(info.id);

    const pendingSuffix =
      this.walletPendingBalance > 0
        ? ` (+${formatCurrencyAmount(this.walletPendingBalance, info)} pending)`
        : '';
    logger.info(
      'steam',
      `Wallet synced: ${formatCurrencyAmount(this.walletBalance, info)}${pendingSuffix} (${info.code})`
    );
    this.emit('walletUpdated', {
      currency: info,
      balance: this.walletBalance,
      pendingBalance: this.walletPendingBalance,
      currencyChanged: changed,
    });
    this.emit('status', this.getStatus());
    return this.getStatus();
  }

  /**
   * Fetch user's inventory for a specific appId/contextId.
   * Deduplicates concurrent fetches and briefly caches responses (10s) to avoid
   * Steam's "The request is a duplicate and the action has already occurred in the past" throttle.
   */
  async getInventory(appId, contextId) {
    if (!this.isLoggedIn()) {
      throw new Error('Not logged into Steam. Connect your account or enable Demo Mode.');
    }

    const reqEpoch = this._inventoryCacheEpoch;
    const reqGen = this._connectGen;
    const cacheKey = `${this.steamId}:${appId}:${contextId}`;
    const cached = this._inventoryCache.get(cacheKey);
    if (cached && cached.epoch === reqEpoch && Date.now() - cached.fetchedAt < 10_000) {
      return cached.items;
    }

    const inFlight = this._inventoryInFlight.get(cacheKey);
    if (inFlight && inFlight.epoch === reqEpoch) {
      return inFlight.promise;
    }

    const reqPromise = new Promise((resolve, reject) => {
      this.community.getUserInventoryContents(
        this.steamId,
        appId,
        contextId,
        false, // include non-tradable/marketable so we can report accurate skip reasons
        'english',
        (err, inventory) => {
          if (err) {
            const msg = String(err.message || '').toLowerCase();
            if (
              msg.includes('already occurred in the past') &&
              cached &&
              cached.epoch === this._inventoryCacheEpoch &&
              Date.now() - cached.fetchedAt < 300_000
            ) {
              return resolve(cached.items);
            }
            return reject(err);
          }
          const items = inventory || [];
          // Only populate cache if no sale or disconnect invalidated the cache epoch mid-request!
          if (reqEpoch === this._inventoryCacheEpoch && reqGen === this._connectGen) {
            this._inventoryCache.set(cacheKey, { fetchedAt: Date.now(), epoch: reqEpoch, items });
          }
          resolve(items);
        }
      );
    }).finally(() => {
      const current = this._inventoryInFlight.get(cacheKey);
      if (current && current.promise === reqPromise) {
        this._inventoryInFlight.delete(cacheKey);
      }
    });

    this._inventoryInFlight.set(cacheKey, { epoch: reqEpoch, promise: reqPromise });
    return reqPromise;
  }

  /**
   * Fetch Steam Market price history (requires logged-in web session cookies).
   */
  async fetchPriceHistory(appId, marketHashName) {
    const url = `https://steamcommunity.com/market/pricehistory/?appid=${encodeURIComponent(
      appId
    )}&market_hash_name=${encodeURIComponent(marketHashName)}`;

    return new Promise((resolve, reject) => {
      this.community.httpRequestGet(
        {
          uri: url,
          json: true,
        },
        (err, response, body) => {
          if (err) return reject(err);
          if (response.statusCode === 429) {
            return reject(new Error('Steam rate limited (HTTP 429). Try increasing lookup delay.'));
          }
          if (response.statusCode !== 200) {
            return reject(new Error(`HTTP ${response.statusCode} fetching price history`));
          }
          resolve(body);
        }
      );
    });
  }

  /**
   * Fetch Steam Market price overview (lowest_price, median_price, volume).
   */
  async fetchPriceOverview(appId, marketHashName, currency = 1) {
    const url = `https://steamcommunity.com/market/priceoverview/?appid=${encodeURIComponent(
      appId
    )}&currency=${encodeURIComponent(currency)}&market_hash_name=${encodeURIComponent(marketHashName)}`;

    return new Promise((resolve, reject) => {
      this.community.httpRequestGet(
        {
          uri: url,
          json: true,
        },
        (err, response, body) => {
          if (err) return reject(err);
          if (response.statusCode === 429) {
            return reject(new Error('Steam rate limited (HTTP 429).'));
          }
          if (response.statusCode !== 200) {
            return reject(new Error(`HTTP ${response.statusCode} fetching price overview`));
          }
          resolve(body);
        }
      );
    });
  }

  /**
   * List an item on the Steam Community Market.
   * NOTE: `sellerReceivesCents` is what YOU receive (excluding Steam & game fees).
   */
  async sellMarketItem({ appId, contextId, assetId, amount = 1, sellerReceivesCents }) {
    if (!this.isLoggedIn()) {
      throw new Error('Not logged into Steam.');
    }
    if (!this.sessionId) {
      throw new Error('Steam web session ID is not ready. Reconnect and try again.');
    }

    const form = {
      sessionid: this.sessionId,
      appid: String(appId),
      contextid: String(contextId),
      assetid: String(assetId),
      amount: String(amount),
      price: String(Math.max(1, Math.round(sellerReceivesCents))),
    };

    return new Promise((resolve, reject) => {
      this.community.httpRequestPost(
        {
          uri: 'https://steamcommunity.com/market/sellitem/',
          headers: {
            Referer: `https://steamcommunity.com/profiles/${this.steamId}/inventory/`,
            Origin: 'https://steamcommunity.com',
          },
          form,
          json: true,
        },
        (err, response, body) => {
          if (err) {
            return reject(new Error(`Network error communicating with Steam Market: ${err.message}`));
          }
          const statusCode = response?.statusCode || 0;
          if (statusCode === 429) {
            return reject(
              new Error('Steam rate limited your listing request (HTTP 429). Wait a minute or increase listing delay.')
            );
          }

          // Parse JSON body if Steam returned a JSON string on non-200 status codes
          let parsedBody = body;
          if (typeof body === 'string') {
            try {
              parsedBody = JSON.parse(body);
            } catch {
              parsedBody = null;
            }
          }

          if (!parsedBody || !parsedBody.success) {
            const rawMsg =
              parsedBody && typeof parsedBody.message === 'string'
                ? parsedBody.message
                    .replace(/<[^>]*>/g, ' ')
                    .replace(/&nbsp;/gi, ' ')
                    .replace(/&amp;/gi, '&')
                    .replace(/&quot;/gi, '"')
                    .replace(/&#39;/gi, "'")
                    .replace(/\s+/g, ' ')
                    .trim()
                : '';

            let msg = rawMsg;
            if (!msg) {
              if (statusCode === 401 || statusCode === 403) {
                msg =
                  `Steam rejected listing (HTTP ${statusCode} — your Steam web session expired or is not logged in). Reconnect your Steam account and try again.`;
              } else if (statusCode === 400) {
                msg =
                  'Steam rejected listing (HTTP 400 — invalid price, quantity, or item is no longer marketable / already listed). Refresh your inventory and try again.';
              } else if (statusCode >= 500) {
                msg = `Steam Market servers returned an error (HTTP ${statusCode}). Steam may be temporarily down — try again in a moment.`;
              } else {
                msg = `Steam rejected listing (HTTP ${statusCode || 'unknown'}). Check that the item is still in your inventory and your account can use the Community Market.`;
              }
            }
            return reject(new Error(msg));
          }
          this._inventoryCacheEpoch += 1;
          this._inventoryCache.clear();
          this._inventoryInFlight.clear();
          resolve({
            success: true,
            listingId: parsedBody.listingid ? String(parsedBody.listingid) : null,
            requiresConfirmation: Boolean(
              parsedBody.requires_confirmation ||
                parsedBody.needs_mobile_confirmation ||
                parsedBody.needs_email_confirmation
            ),
            needsMobileConfirmation: Boolean(parsedBody.needs_mobile_confirmation),
            raw: parsedBody,
          });
        }
      );
    });
  }

  _resolveIdentitySecret(scopedCredentials = null) {
    if (scopedCredentials && typeof scopedCredentials === 'object') {
      if (scopedCredentials.identitySecret && (!scopedCredentials.mode || scopedCredentials.mode === 'list_and_confirm')) {
        return scopedCredentials.identitySecret;
      }
      return '';
    }
    if (this._scopedCredentials) {
      if (this._scopedCredentials.mode === 'list_and_confirm' && this._scopedCredentials.identitySecret) {
        return this._scopedCredentials.identitySecret;
      }
      return '';
    }
    if (!this.activeAccountId) return '';
    const secrets = this.configStore.getSecrets(this.activeAccountId);
    return secrets?.identitySecret || '';
  }

  /**
   * Fetch pending Steam Mobile Authenticator confirmations using identity_secret.
   */
  async getConfirmations({ scopedCredentials = null } = {}) {
    const identitySecret = this._resolveIdentitySecret(scopedCredentials);
    if (!identitySecret) {
      throw new Error('identity_secret is required to check mobile confirmations. Import your .maFile in Setup.');
    }
    if (!this.isLoggedIn()) {
      throw new Error('Not logged into Steam.');
    }

    const time = Math.floor(Date.now() / 1000) + this.timeOffset;
    const confKey = SteamTotp.getConfirmationKey(identitySecret, time, 'conf');

    return new Promise((resolve, reject) => {
      this.community.getConfirmations(time, confKey, (err, confirmations) => {
        if (err) return reject(err);
        resolve(confirmations || []);
      });
    });
  }

  /**
   * Accept (confirm) or Cancel (reject) a Steam Mobile confirmation.
   */
  async respondToConfirmation(confId, confKey, accept = true, { scopedCredentials = null } = {}) {
    const identitySecret = this._resolveIdentitySecret(scopedCredentials);
    if (!identitySecret) {
      throw new Error('identity_secret is required to respond to confirmations.');
    }
    if (!this.isLoggedIn()) {
      throw new Error('Not logged into Steam.');
    }

    const time = Math.floor(Date.now() / 1000) + this.timeOffset;
    const tag = accept ? 'allow' : 'cancel';
    const key = SteamTotp.getConfirmationKey(identitySecret, time, tag);

    return new Promise((resolve, reject) => {
      this.community.respondToConfirmation(confId, confKey, time, key, accept, (err) => {
        if (err) return reject(err);
        resolve({ success: true, confId, accepted: accept });
      });
    });
  }
}
