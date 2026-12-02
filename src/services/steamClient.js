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
  constructor(configStore) {
    super();
    this.configStore = configStore;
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
    this._pendingGuardCallback = null;
    this._pendingGuardDomain = null;
    this._awaitingDeviceConfirm = false;
    this._activeLoginSession = null;
    this._inventoryCache = new Map();
    this._inventoryInFlight = new Map();
  }

  isLoggedIn() {
    return this.status === 'connected' && Boolean(this.steamId) && this.cookies.length > 0;
  }

  getStatus() {
    const secrets = this.configStore.getSafeAccountInfo(this.activeAccountId);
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
      guardDomain: this._pendingGuardDomain,
      hasSharedSecret: secrets.hasSharedSecret,
      hasIdentitySecret: secrets.hasIdentitySecret,
      username: secrets.username,
    };
  }

  async syncSteamTimeOffset() {
    return new Promise((resolve) => {
      SteamTotp.getTimeOffset((err, offset) => {
        if (!err && Number.isFinite(offset)) {
          this.timeOffset = offset;
          logger.info('steam', `Synced Steam server time offset: ${offset}s`);
        }
        resolve(this.timeOffset);
      });
    });
  }

  generateCurrentAuthCode(accountId = null) {
    const { sharedSecret } = this.configStore.getSecrets(accountId || this.activeAccountId);
    if (!sharedSecret) return null;
    return {
      code: SteamTotp.generateAuthCode(sharedSecret, this.timeOffset),
      secondsRemaining: 30 - (Math.floor(Date.now() / 1000 + this.timeOffset) % 30),
    };
  }

  async connect({ manualAuthCode = null, accountId = null } = {}) {
    if (accountId) {
      this.configStore.setActiveAccount(accountId);
    }
    const secrets = this.configStore.getSecrets(accountId);
    if (!secrets.username && !secrets.refreshToken) {
      throw new Error('Steam username/password or .maFile must be configured first.');
    }

    if (this.client) {
      this.disconnect();
    }

    const targetAccountId = secrets.id || this.configStore.getActiveAccountId();
    this.activeAccountId = targetAccountId;

    await this.syncSteamTimeOffset();

    this.status = 'connecting';
    this.lastError = null;
    this._pendingGuardCallback = null;
    this.emit('status', this.getStatus());

    this.client = new SteamUser({ autoRelogin: true });

    this.client.on('loggedOn', () => {
      this.steamId = this.client.steamID?.getSteamID64() || null;
      if (this.steamId && targetAccountId) {
        this.configStore.updateSecrets({ steamId: this.steamId }, targetAccountId);
      }
      logger.success('steam', `Logged into Steam (${secrets.label || secrets.username || targetAccountId})`);
    });

    this.client.on('accountInfo', (name, country) => {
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

    this.client.on('wallet', (hasWallet, currency, balance) => {
      this.hasWallet = Boolean(hasWallet);
      const info = currency
        ? getCurrencyInfo(currency)
        : this.walletCurrency || getCurrencyByCountry(this.accountCountry);
      this.walletCurrency = info;
      this.walletBalance = Number.isFinite(Number(balance)) ? Number(balance) : 0;
      this.walletUpdatedAt = new Date().toISOString();
      const changed = this.configStore.applyDetectedCurrency(info.id);
      logger.info(
        'steam',
        `Detected Steam Wallet: ${formatCurrencyAmount(this.walletBalance, info)} (${info.code}${
          this.hasWallet ? '' : ', unfunded'
        })`
      );
      this.emit('walletUpdated', { currency: info, balance: this.walletBalance, currencyChanged: changed });
      this.emit('status', this.getStatus());
    });

    // Also read raw ClientWalletInfoUpdate (EMsg 5528) so 64-bit balances & pending market funds aren't missed
    if (this.client._handlerManager?.add) {
      this.client._handlerManager.add(5528, (body) => {
        if (!body) return;
        const info = body.currency
          ? getCurrencyInfo(body.currency)
          : this.walletCurrency || getCurrencyByCountry(this.accountCountry);
        const divisor = info.decimals === 0 ? 1 : 100;
        const rawBal = Number(body.balance64 ?? body.balance ?? 0);
        const rawPending = Number(body.balance64_delayed ?? body.balance_delayed ?? 0);
        if (Number.isFinite(rawBal)) {
          this.walletBalance = Number((rawBal / divisor).toFixed(info.decimals));
        }
        if (Number.isFinite(rawPending)) {
          this.walletPendingBalance = Number((rawPending / divisor).toFixed(info.decimals));
        }
        if (body.has_wallet) this.hasWallet = true;
        this.walletCurrency = info;
        this.walletUpdatedAt = new Date().toISOString();
        const changed = this.configStore.applyDetectedCurrency(info.id);
        this.emit('walletUpdated', { currency: info, balance: this.walletBalance, currencyChanged: changed });
        this.emit('status', this.getStatus());
      });
    }

    this.client.on('refreshToken', (token) => {
      this.configStore.updateSecrets({ refreshToken: token }, targetAccountId);
      logger.info('steam', 'Saved Steam refresh token locally for automatic re-login.');
    });

    this.client.on('steamGuard', (domain, callback, lastCodeWrong) => {
      const currentSecrets = this.configStore.getSecrets(targetAccountId);
      if (currentSecrets.sharedSecret && !lastCodeWrong) {
        const code = SteamTotp.generateAuthCode(currentSecrets.sharedSecret, this.timeOffset);
        logger.info('steam', 'Auto-generated Steam Guard 2FA login code from shared_secret.');
        callback(code);
        return;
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

    this.client.on('webSession', (sessionID, cookies) => {
      this.sessionId = sessionID;
      this.cookies = cookies;
      this.community.setCookies(cookies);
      this.status = 'connected';
      this.lastError = null;
      this._pendingGuardCallback = null;

      // Sync wallet immediately if steam-user already populated client.wallet before webSession
      if (this.client?.wallet) {
        this.hasWallet = Boolean(this.client.wallet.hasWallet);
        const info = this.client.wallet.currency
          ? getCurrencyInfo(this.client.wallet.currency)
          : this.walletCurrency || getCurrencyByCountry(this.accountCountry);
        this.walletCurrency = info;
        this.walletBalance = Number.isFinite(Number(this.client.wallet.balance))
          ? Number(this.client.wallet.balance)
          : 0;
        this.walletUpdatedAt = new Date().toISOString();
        const changed = this.configStore.applyDetectedCurrency(info.id);
        this.emit('walletUpdated', { currency: info, balance: this.walletBalance, currencyChanged: changed });
      }

      logger.success('steam', 'Steam web session ready — inventory, pricing, and market listing enabled.');
      this.emit('status', this.getStatus());
      this.emit('webSessionReady');
      this.refreshWalletInfo().catch((err) => {
        logger.warn('steam', `Could not refresh wallet page: ${err.message}`);
      });
    });

    this.client.on('disconnected', (eresult, msg) => {
      logger.warn('steam', `Disconnected from Steam (${eresult}: ${msg || 'no reason'})`);
      if (this.status !== 'disconnected') {
        this.status = 'disconnected';
        this.emit('status', this.getStatus());
      }
    });

    this.client.on('error', (err) => {
      if (this._usedRefreshToken && /InvalidPassword|Expired|AccessDenied|LogonDenied|Revoked/i.test(err.message)) {
        this.configStore.updateSecrets({ refreshToken: '' }, targetAccountId);
        logger.warn('steam', 'Saved Steam session token expired — please reconnect in Steam & .maFile Setup.');
      }
      this.status = 'error';
      this.lastError = err.message;
      logger.error('steam', `Steam client error: ${err.message}`);
      this.emit('status', this.getStatus());
    });

    const logOnOptions = {};
    this._usedRefreshToken = false;
    if (secrets.refreshToken && !manualAuthCode) {
      logOnOptions.refreshToken = secrets.refreshToken;
      this._usedRefreshToken = true;
      logger.info('steam', `Connecting to Steam as "${secrets.username || 'saved token'}"...`);
      this.client.logOn(logOnOptions);
      return;
    }

    if (!secrets.username || !secrets.password) {
      this.status = 'error';
      this.lastError = 'Username and password are required to sign in.';
      this.emit('status', this.getStatus());
      throw new Error(this.lastError);
    }

    // If shared_secret is available, sign in directly using auto-generated TOTP code
    if (secrets.sharedSecret) {
      logOnOptions.accountName = secrets.username;
      logOnOptions.password = secrets.password;
      logOnOptions.twoFactorCode = SteamTotp.generateAuthCode(secrets.sharedSecret, this.timeOffset);
      logger.info('steam', `Connecting to Steam as "${secrets.username}" with 2FA secret...`);
      this.client.logOn(logOnOptions);
      return;
    }

    // Modern interactive Steam Mobile App approval + optional 5-char Guard code via steam-session!
    // (steam-user cancels LoginSession immediately on actionRequired, breaking 1-tap phone Approve.)
    logger.info('steam', `Starting interactive Steam sign-in for "${secrets.username}"...`);
    const session = new LoginSession(EAuthTokenPlatformType.SteamClient);
    session.loginTimeout = 120000;
    this._activeLoginSession = session;

    session.on('remoteInteraction', () => {
      if (this._activeLoginSession !== session) return;
      logger.info('steam', 'Sign-in prompt opened on your Steam Mobile app — tap Approve to finish signing in.');
    });

    session.on('authenticated', () => {
      if (this._activeLoginSession !== session) return;
      const token = session.refreshToken;
      this._activeLoginSession = null;
      this._pendingGuardCallback = null;
      this._awaitingDeviceConfirm = false;
      this._pendingGuardDomain = null;
      this.status = 'connecting';
      this.lastError = null;
      this.configStore.updateSecrets({ refreshToken: token }, targetAccountId);
      logger.success('steam', 'Steam sign-in approved! Connecting session...');
      this.emit('status', this.getStatus());
      this._usedRefreshToken = true;
      this.client?.logOn({ refreshToken: token });
    });

    session.on('timeout', () => {
      if (this._activeLoginSession !== session) return;
      this._activeLoginSession = null;
      this._pendingGuardCallback = null;
      this._awaitingDeviceConfirm = false;
      this.status = 'error';
      this.lastError = 'Steam sign-in approval timed out. Click Connect to try again.';
      logger.warn('steam', this.lastError);
      this.emit('status', this.getStatus());
    });

    session.on('error', (err) => {
      if (this._activeLoginSession !== session) return;
      this._activeLoginSession = null;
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

      if (startRes.actionRequired) {
        const actions = Array.isArray(startRes.validActions) ? startRes.validActions : [];
        const hasDeviceConfirm = actions.some((a) => a.type === EAuthSessionGuardType.DeviceConfirmation);
        const hasDeviceCode = actions.some((a) => a.type === EAuthSessionGuardType.DeviceCode);
        const emailAction = actions.find((a) => a.type === EAuthSessionGuardType.EmailCode);

        this.status = 'awaiting_guard';
        this._awaitingDeviceConfirm = hasDeviceConfirm;
        this._pendingGuardDomain = emailAction?.detail
          ? `email (${emailAction.detail})`
          : hasDeviceConfirm
          ? 'Steam Mobile App (tap Approve on your phone, or enter code)'
          : 'Steam Mobile Authenticator';

        if (hasDeviceCode || emailAction) {
          this._pendingGuardCallback = async (code) => {
            try {
              await session.submitSteamGuardCode(code);
            } catch (err) {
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
            : `Waiting for Steam Guard code (${this._pendingGuardDomain})...`
        );
        this.emit('status', this.getStatus());
      }
    } catch (err) {
      if (this._activeLoginSession === session) {
        this._activeLoginSession = null;
      }
      try {
        session.cancelLoginAttempt();
      } catch {
        // Ignore cancel errors
      }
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
   * Connect to a specific account (or active account) and wait until webSession is ready.
   */
  async connectAndWait({ accountId = null, timeoutMs = 30000 } = {}) {
    const targetId = accountId || this.configStore.getActiveAccountId();
    if (this.isLoggedIn() && this.activeAccountId === targetId) {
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

      this.connect({ accountId: targetId }).catch((err) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      });
    });
  }

  disconnect() {
    if (this._activeLoginSession) {
      try {
        this._activeLoginSession.cancelLoginAttempt();
      } catch {
        // Ignore cancel errors
      }
      this._activeLoginSession = null;
    }
    if (this.client) {
      try {
        this.client.logOff();
      } catch {
        // Ignore shutdown errors
      }
      this.client.removeAllListeners();
      this.client = null;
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

    let parsedInv = null;
    let parsedStore = null;

    try {
      const invHtml = await this._httpGetText(
        `https://steamcommunity.com/profiles/${this.steamId}/inventory/`
      );
      parsedInv = parseSteamWalletInfoHtml(invHtml);
    } catch {
      // Fall through to store account page
    }

    try {
      const storeHtml = await this._httpGetText('https://store.steampowered.com/account/');
      parsedStore = parseStoreAccountWalletHtml(storeHtml);
    } catch {
      // Keep inventory / CM wallet values
    }

    if (!parsedInv && !parsedStore) {
      return this.getStatus();
    }

    const currencyId = parsedInv?.currencyId || parsedStore?.currencyId || null;
    const info = currencyId
      ? getCurrencyInfo(currencyId)
      : this.walletCurrency || getCurrencyByCountry(this.accountCountry);

    // Prefer non-null inventory balance, or higher of store/inv if one shows actual funds
    const balCandidates = [parsedInv?.balance, parsedStore?.balance].filter(
      (v) => v !== null && v !== undefined && Number.isFinite(v)
    );
    const pendCandidates = [parsedInv?.pendingBalance, parsedStore?.pendingBalance].filter(
      (v) => v !== null && v !== undefined && Number.isFinite(v)
    );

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

    const cacheKey = `${this.steamId}:${appId}:${contextId}`;
    const cached = this._inventoryCache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < 10_000) {
      return cached.items;
    }

    if (this._inventoryInFlight.has(cacheKey)) {
      return this._inventoryInFlight.get(cacheKey);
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
              Date.now() - cached.fetchedAt < 300_000
            ) {
              return resolve(cached.items);
            }
            return reject(err);
          }
          const items = inventory || [];
          this._inventoryCache.set(cacheKey, { fetchedAt: Date.now(), items });
          resolve(items);
        }
      );
    }).finally(() => {
      if (this._inventoryInFlight.get(cacheKey) === reqPromise) {
        this._inventoryInFlight.delete(cacheKey);
      }
    });

    this._inventoryInFlight.set(cacheKey, reqPromise);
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
   * List a single item on the Steam Community Market.
   * NOTE: `sellerReceivesCents` is what YOU receive (excluding Steam & game fees).
   */
  async sellMarketItem({ appId, contextId, assetId, amount = 1, sellerReceivesCents }) {
    if (!this.isLoggedIn()) {
      throw new Error('Not logged into Steam.');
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
          if (err) return reject(err);
          if (response.statusCode === 429) {
            return reject(new Error('Steam rate limited listing request (HTTP 429).'));
          }
          if (!body || !body.success) {
            const msg = body?.message || `Steam rejected listing (HTTP ${response.statusCode})`;
            return reject(new Error(msg));
          }
          this._inventoryCache.clear();
          resolve({
            success: true,
            requiresConfirmation: Boolean(
              body.requires_confirmation || body.needs_mobile_confirmation || body.needs_email_confirmation
            ),
            needsMobileConfirmation: Boolean(body.needs_mobile_confirmation),
            raw: body,
          });
        }
      );
    });
  }

  /**
   * Fetch pending Steam Mobile Authenticator confirmations using identity_secret.
   */
  async getConfirmations() {
    const { identitySecret } = this.configStore.getSecrets();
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
  async respondToConfirmation(confId, confKey, accept = true) {
    const { identitySecret } = this.configStore.getSecrets();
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
