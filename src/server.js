import crypto from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import express from 'express';
import { configStore } from './services/configStore.js';
import { logger } from './services/logger.js';
import { pluginManager } from './plugins/pluginManager.js';
import { SteamClientService } from './services/steamClient.js';
import { PricingEngine } from './services/pricingEngine.js';
import { ConfirmationManager } from './services/confirmationManager.js';
import { AutoSellerService } from './services/autoSeller.js';
import { UpdaterService } from './services/updater.js';
import { TimedSellManager, assertValidJobId } from './services/timedSellManager.js';
import { SdaManager } from './services/sdaManager.js';
import { runnerTokenStore } from './services/runnerTokenStore.js';
import { osAuthService } from './services/osAuthService.js';
import { ClusterCoordinator } from './services/clusterCoordinator.js';
import { FileVerifierService } from './services/fileVerifier.js';
import { generateQrDataUrl } from './utils/qrCode.js';
import { STEAM_CURRENCIES } from './utils/currencies.js';
import {
  isAllowedLocalHost,
  isAllowedLocalOrigin,
  isLoopbackHost,
  parseCookie,
  verifyCsrfToken,
} from './utils/security.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const PORT = Number(process.env.PORT || 3456);
const HOST = process.env.HOST || '127.0.0.1';

const MAX_SSE_CLIENTS = 20;
const SSE_MAX_BACKPRESSURE_BYTES = 524_288;
const SSE_HEARTBEAT_MS = 30_000;
const AUTO_LOCK_CHECK_MS = 30_000;
const PLUGIN_ITEMS_CACHE_TTL_MS = 10_000;
const MAX_ACTIVE_SESSIONS = 16;

const FORBIDDEN_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function parseCliRunJobId(argv = process.argv) {
  const idx = argv.indexOf('--run-job');
  if (idx !== -1 && argv[idx + 1]) {
    return String(argv[idx + 1]).trim();
  }
  return null;
}

function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function sanitizePlainObject(obj, depth = 0) {
  if (depth > 8 || !isPlainObject(obj)) return {};
  const clean = {};
  for (const [k, v] of Object.entries(obj)) {
    if (FORBIDDEN_OBJECT_KEYS.has(k)) continue;
    if (isPlainObject(v)) {
      clean[k] = sanitizePlainObject(v, depth + 1);
    } else if (Array.isArray(v)) {
      clean[k] = v.map((item) => (isPlainObject(item) ? sanitizePlainObject(item, depth + 1) : item));
    } else {
      clean[k] = v;
    }
  }
  return clean;
}

function isAllowedLocalReferer(refererHeader, port, expectedHost) {
  if (!refererHeader) return true;
  if (typeof refererHeader !== 'string') return false;
  try {
    const parsed = new URL(refererHeader);
    if (parsed.protocol !== 'http:') return false;
    return isAllowedLocalOrigin(parsed.origin, port, expectedHost);
  } catch {
    return false;
  }
}

function safeErrMsg(err) {
  return logger.redactText(err?.message || 'Unexpected error');
}

async function bootstrap() {
  if (!isLoopbackHost(HOST)) {
    throw new Error(
      `Refusing to bind to non-loopback host "${HOST}". Only 127.0.0.1, ::1, or localhost are permitted.`
    );
  }

  await pluginManager.loadAll(configStore);

  const startupJobId = parseCliRunJobId();
  let csrfToken = crypto.randomBytes(32).toString('hex');
  const activeSessions = new Set();
  logger.setRedactedValues([csrfToken]);

  const steamClient = new SteamClientService(configStore);
  const pricingEngine = new PricingEngine(steamClient, configStore);
  let autoSeller = null;
  let timedSellManager = null;
  const clusterCoordinator = new ClusterCoordinator({
    configStore,
    getRuntimeState: () => ({
      steamConnected: steamClient.isLoggedIn(),
      isSelling: Boolean(autoSeller?.isSelling || timedSellManager?.activeRun),
      activeJobId: timedSellManager?.activeRun?.jobId || null,
      sdaCount: configStore.isVaultUnlocked()
        ? (configStore.getAllSafeAccounts().accounts || []).filter((a) => a.hasSharedSecret).length
        : 0,
    }),
  });
  steamClient.clusterCoordinator = clusterCoordinator;
  const confirmationManager = new ConfirmationManager(steamClient, configStore, { clusterCoordinator });
  autoSeller = new AutoSellerService({
    steamClient,
    pricingEngine,
    confirmationManager,
    pluginManager,
    configStore,
    clusterCoordinator,
  });
  const sdaManager = new SdaManager({ configStore, runnerTokenStore, steamClient });
  const fileVerifier = new FileVerifierService();

  const pluginItemsCache = new Map(); // cacheKey -> { expiresAt, items }
  const sseClients = new Set(); // { res, authenticated }

  let server = null;
  let autoLockInterval = null;
  let sseHeartbeatInterval = null;
  let autoReconnectTimer = null;
  let lastClusterRole = null;
  let shuttingDown = false;

  function setCsrfCookie(res) {
    res.append('Set-Cookie', `sas_csrf=${csrfToken}; SameSite=Strict; Path=/`);
  }

  function setSessionCookie(res, token) {
    res.append('Set-Cookie', `sas_session=${token}; HttpOnly; SameSite=Strict; Path=/`);
  }

  function clearSessionCookie(res) {
    res.append('Set-Cookie', 'sas_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0');
  }

  function issueAuthenticatedSession(res) {
    csrfToken = crypto.randomBytes(32).toString('hex');
    const sessionToken = crypto.randomBytes(32).toString('hex');
    if (activeSessions.size >= MAX_ACTIVE_SESSIONS) {
      const oldest = activeSessions.values().next().value;
      if (oldest) activeSessions.delete(oldest);
    }
    activeSessions.add(sessionToken);
    logger.setRedactedValues([csrfToken, sessionToken]);
    setSessionCookie(res, sessionToken);
    setCsrfCookie(res);
    return { sessionToken, csrfToken };
  }

  function isRequestAuthenticated(req) {
    if (!configStore.isVaultUnlocked()) return false;
    const provided = parseCookie(req.headers.cookie, 'sas_session');
    if (!provided) return false;
    let matched = false;
    for (const candidate of activeSessions) {
      if (verifyCsrfToken(candidate, provided)) {
        matched = true;
      }
    }
    return matched;
  }

  function broadcast(event, payload) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    const isPublicVaultEvent = event === 'vaultStatus';
    const vaultUnlocked = configStore.isVaultUnlocked();

    for (const client of Array.from(sseClients)) {
      const { res } = client;
      if (res.writableEnded || res.destroyed || (res.writableLength || 0) > SSE_MAX_BACKPRESSURE_BYTES) {
        sseClients.delete(client);
        try {
          res.end();
        } catch {}
        continue;
      }
      if (!isPublicVaultEvent && (!client.authenticated || !vaultUnlocked)) {
        continue;
      }
      try {
        res.write(msg);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  timedSellManager = new TimedSellManager({
    configStore,
    steamClient,
    autoSeller,
    confirmationManager,
    runnerTokenStore,
    clusterCoordinator,
    onAutoShutdown: (job) => performCleanShutdown(`Timed sell job "${job.name}" completed`, 0),
  });

  function resetActiveAccountRuntime({ clearInventoryBroadcast = true } = {}) {
    autoSeller.stopSelling();
    autoSeller.stopPriceFetch();
    timedSellManager.cancelActiveRun();
    confirmationManager.stopPolling();
    confirmationManager.resetState();
    steamClient.disconnect();
    autoSeller.clearCachedViews();
    pluginItemsCache.clear();
    if (clearInventoryBroadcast) {
      broadcast('inventoryUpdated', null);
    }
  }

  function clearAutoReconnectTimer() {
    if (autoReconnectTimer) {
      clearTimeout(autoReconnectTimer);
      autoReconnectTimer = null;
    }
  }

  function performVaultLock(reason = 'Vault locked') {
    clearAutoReconnectTimer();
    lastClusterRole = null;
    activeSessions.clear();
    for (const client of sseClients) {
      client.authenticated = false;
    }
    clusterCoordinator.stop({ sendBye: true });
    sdaManager.cancelEnrollment();
    sdaManager.clearMobileSessions();
    resetActiveAccountRuntime({ clearInventoryBroadcast: true });
    const vaultStatus = configStore.lockVault();
    broadcast('vaultStatus', vaultStatus);
    logger.info('vault', reason);
    return vaultStatus;
  }

  function tryAutoReconnectActiveAccount({ force = false } = {}) {
    if (!configStore.isVaultUnlocked()) return;
    if (configStore.getConfig().general.demoMode) return;
    if (steamClient.isLoggedIn() || steamClient.status === 'connecting' || timedSellManager.activeRun) return;
    if (!force && clusterCoordinator && !clusterCoordinator.shouldRunAutomation()) {
      const leaderName = clusterCoordinator.getStatus().leaderName || 'Primary PC';
      logger.info(
        'steam',
        `Standby mode — skipping automatic Steam login while "${leaderName}" is Primary (live Guard codes still work; will connect automatically on failover).`
      );
      return;
    }
    const saved = configStore.getSecrets();
    const canAutoReconnect =
      Boolean(saved.refreshToken) || Boolean(saved.username && saved.password && saved.sharedSecret);
    if (canAutoReconnect && saved.id) {
      logger.info(
        'steam',
        `Saved Steam session found for "${saved.label || saved.username}" — reconnecting automatically...`
      );
      steamClient.connect({ accountId: saved.id }).catch((err) => {
        logger.warn('steam', `Auto-reconnect did not complete: ${safeErrMsg(err)}`);
      });
    }
  }

  function scheduleAutoReconnectAfterClusterDiscovery({ delayMs = 1800 } = {}) {
    clearAutoReconnectTimer();
    const clusterCfg = configStore.getConfig().cluster || {};
    if (clusterCfg.enabled === false) {
      tryAutoReconnectActiveAccount();
      return;
    }
    autoReconnectTimer = setTimeout(() => {
      autoReconnectTimer = null;
      tryAutoReconnectActiveAccount();
    }, delayMs);
    autoReconnectTimer.unref?.();
  }

  function performCleanShutdown(reason = 'Shutdown requested', exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    clearAutoReconnectTimer();
    logger.info('server', `${reason} — shutting down cleanly...`);

    if (autoLockInterval) {
      clearInterval(autoLockInterval);
      autoLockInterval = null;
    }
    if (sseHeartbeatInterval) {
      clearInterval(sseHeartbeatInterval);
      sseHeartbeatInterval = null;
    }

    timedSellManager.stopTicker();
    timedSellManager.cancelActiveRun();
    confirmationManager.stopPolling();
    clusterCoordinator.stop({ sendBye: true });
    sdaManager.cancelEnrollment();
    sdaManager.clearMobileSessions();
    activeSessions.clear();
    pricingEngine.flushToDisk();
    steamClient.disconnect();
    configStore.lockVault();

    for (const client of Array.from(sseClients)) {
      try {
        client.res.end();
      } catch {}
      sseClients.delete(client);
    }
    if (server) {
      try {
        server.close();
      } catch {}
    }

    const exitTimer = setTimeout(() => process.exit(exitCode), 350);
    exitTimer.unref?.();
  }

  const updater = new UpdaterService({
    onPostUpdate: async () => {
      await timedSellManager.syncAllWindowsTasks();
    },
  });

  // Only check for updates automatically when a Steam interface error occurs (not on startup/schedule)
  const STEAM_INTERFACE_CATEGORIES = new Set(['steam', 'confirm', 'scanner', 'seller', 'pricing']);
  logger.on('log', (entry) => {
    if (configStore.getConfig().general.demoMode) return;
    if (!STEAM_INTERFACE_CATEGORIES.has(entry.category)) return;
    const isError =
      entry.level === 'error' ||
      (entry.category === 'pricing' && entry.level === 'warn' && /failed|http\s+\d{3}/i.test(entry.message));
    if (isError) {
      updater.notifySteamError(entry.category, entry.message);
    }
  });

  steamClient.on('webSessionReady', () => {
    const secrets = configStore.getSecrets(steamClient.activeAccountId);
    if (secrets.identitySecret) {
      confirmationManager.startPolling();
      confirmationManager.checkAndProcess().catch(() => {});
    }
    // Pre-load full inventory automatically right after connecting (skip during timed job runs to avoid double scan)
    if (!configStore.getConfig().general.demoMode && !timedSellManager.activeRun) {
      autoSeller
        .loadFullInventory()
        .then((inv) => broadcast('inventoryUpdated', inv))
        .catch((err) => logger.warn('scanner', `Auto-load inventory failed: ${safeErrMsg(err)}`));
    }
  });

  if (configStore.getConfig().general.autoScheduleEnabled) {
    autoSeller.syncSchedule();
  }

  const app = express();
  app.disable('x-powered-by');

  // --- Hardened Localhost Security Middleware ---
  app.use((req, res, next) => {
    // 1. Block DNS rebinding via strict Host check
    if (!isAllowedLocalHost(req.headers.host, PORT)) {
      return res.status(403).json({ ok: false, error: 'Forbidden host header' });
    }

    // 2. Strict security response headers (XSS, Clickjacking, MIME sniffing, Referrer leaks)
    res.setHeader(
      'Content-Security-Policy',
      [
        "default-src 'self'",
        "script-src 'self'",
        "style-src 'self' 'unsafe-inline'",
        "img-src 'self' https://*.steamstatic.com https://*.akamaihd.net data:",
        "connect-src 'self'",
        "frame-ancestors 'none'",
        "base-uri 'self'",
        "form-action 'self'",
      ].join('; ')
    );
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(), payment=()');

    // Issue SameSite=Strict CSRF cookie on page loads (case-insensitive /api/ check)
    if (req.method === 'GET' && !req.path.toLowerCase().startsWith('/api/')) {
      setCsrfCookie(res);
    }

    next();
  });

  // Protect all /api/* routes against CSRF & cross-site browser requests
  app.use('/api', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Pragma', 'no-cache');

    const fetchSite = String(req.headers['sec-fetch-site'] || '').toLowerCase();
    if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
      return res.status(403).json({ ok: false, error: 'Cross-site API requests are blocked' });
    }

    if (req.headers.origin) {
      if (!isAllowedLocalOrigin(req.headers.origin, PORT, req.headers.host)) {
        return res.status(403).json({ ok: false, error: 'Forbidden origin' });
      }
    } else if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers.referer) {
      if (!isAllowedLocalReferer(req.headers.referer, PORT, req.headers.host)) {
        return res.status(403).json({ ok: false, error: 'Forbidden referer' });
      }
    }

    // Require X-CSRF-Token header AND matching sas_csrf double-submit cookie on every state-changing request
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const providedHeader = req.headers['x-csrf-token'];
      const providedCookie = parseCookie(req.headers.cookie, 'sas_csrf');
      if (!verifyCsrfToken(csrfToken, providedHeader) || !verifyCsrfToken(csrfToken, providedCookie)) {
        return res.status(403).json({ ok: false, error: 'Invalid or missing CSRF token. Reload the page.' });
      }
    }

    next();
  });

  app.use(express.json({ limit: '5mb' }));
  app.use(express.static(PUBLIC_DIR));

  // Gate for all authenticated + unlocked API endpoints
  function requireUnlockedSession(req, res, next) {
    if (!configStore.isVaultUnlocked()) {
      return res.status(423).json({
        ok: false,
        code: 'VAULT_LOCKED',
        error: 'Vault is locked. Unlock with your Master Passphrase first.',
        vault: configStore.getVaultStatus(),
      });
    }
    if (!isRequestAuthenticated(req)) {
      return res.status(401).json({
        ok: false,
        code: 'AUTH_REQUIRED',
        error: 'Authentication required. Unlock the dashboard with your Master Passphrase.',
        vault: configStore.getVaultStatus(),
      });
    }
    configStore.touchVaultActivity();
    next();
  }

  // --- SSE Real-time Event Stream ---
  logger.on('log', (entry) => broadcast('log', entry));
  steamClient.on('status', (st) => broadcast('steamStatus', st));
  steamClient.on('walletUpdated', (info) => {
    if (info.currencyChanged) {
      pricingEngine.clearCache();
    }
    broadcast('configUpdated', configStore.getConfig());
  });
  autoSeller.on('status', (st) => broadcast('sellerStatus', st));
  autoSeller.on('priceProgress', (ev) => broadcast('priceProgress', ev));
  autoSeller.on('inventoryUpdated', (inv) => broadcast('inventoryUpdated', inv));
  confirmationManager.on('updated', (st) => broadcast('confirmations', st));
  updater.on('status', (st) => broadcast('updateStatus', st));
  timedSellManager.on('updated', (st) => broadcast('timedSells', st));
  clusterCoordinator.on('updated', (st) => {
    broadcast('clusterStatus', st);
    const prevRole = lastClusterRole;
    lastClusterRole = st?.role || null;
    if (st?.enabled && configStore.isVaultUnlocked()) {
      // Automatic failover: Standby promoted to Primary -> connect to Steam automatically!
      if (prevRole === 'standby' && st.role === 'primary') {
        if (!steamClient.isLoggedIn() && steamClient.status !== 'connecting' && !timedSellManager.activeRun) {
          logger.info('cluster', 'Failover promoted this PC to Primary — connecting to Steam automatically...');
          tryAutoReconnectActiveAccount({ force: true });
        }
      }
    }
  });
  steamClient.on('status', () => clusterCoordinator.sendHeartbeat('heartbeat'));
  sdaManager.on('status', (st) => broadcast('sdaStatus', st));

  sseHeartbeatInterval = setInterval(() => {
    for (const client of Array.from(sseClients)) {
      const { res } = client;
      if (res.writableEnded || res.destroyed || (res.writableLength || 0) > SSE_MAX_BACKPRESSURE_BYTES) {
        sseClients.delete(client);
        try {
          res.end();
        } catch {}
        continue;
      }
      try {
        res.write(': keepalive\n\n');
      } catch {
        sseClients.delete(client);
      }
    }
  }, SSE_HEARTBEAT_MS);
  sseHeartbeatInterval.unref?.();

  autoLockInterval = setInterval(() => {
    const sdaState = sdaManager.getState();
    const busy = Boolean(
      autoSeller.isSelling ||
        autoSeller.isScanning ||
        timedSellManager.activeRun ||
        (sdaState && sdaState.state && sdaState.state !== 'idle')
    );
    if (configStore.checkAutoLock({ busy })) {
      performVaultLock('Vault auto-locked due to inactivity.');
    }
  }, AUTO_LOCK_CHECK_MS);
  autoLockInterval.unref?.();

  app.get('/api/events', (req, res) => {
    if (sseClients.size >= MAX_SSE_CLIENTS) {
      return res.status(503).json({ ok: false, error: 'Too many active event stream connections.' });
    }
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const authenticated = isRequestAuthenticated(req);
    const client = { res, authenticated };
    sseClients.add(client);
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true, authenticated })}\n\n`);
    req.on('close', () => sseClients.delete(client));
  });

  // --- Public-while-locked Vault Lifecycle Routes ---
  app.get('/api/vault/status', (req, res) => {
    if (!parseCookie(req.headers.cookie, 'sas_csrf')) {
      setCsrfCookie(res);
    }
    res.json({
      ok: true,
      vault: configStore.getVaultStatus(),
      authenticated: isRequestAuthenticated(req),
      csrfToken,
      runnerTokenSupport: runnerTokenStore.getSupportInfo(),
      emergencyUnlinkAccounts: sdaManager.listEmergencyUnlinkAccounts(),
    });
  });

  // Emergency passwordless 2FA removal (works even when the Master Vault is LOCKED / forgotten!)
  // Protected by localhost Host, Origin, Sec-Fetch-Site, and double-submit CSRF cookie + header.
  app.post('/api/sda/emergency-disable', async (req, res) => {
    try {
      const result = await sdaManager.emergencyDisableTwoFactor({
        accountId: req.body?.accountId,
        confirmedHold: req.body?.confirmedHold === true,
      });
      if (configStore.isVaultUnlocked()) {
        broadcast('accountsUpdated', configStore.getAllSafeAccounts());
      }
      res.json({
        ok: true,
        ...result,
        emergencyUnlinkAccounts: sdaManager.listEmergencyUnlinkAccounts(),
      });
    } catch (err) {
      res.status(err.statusCode || 400).json({
        ok: false,
        error: safeErrMsg(err),
        emergencyUnlinkAccounts: sdaManager.listEmergencyUnlinkAccounts(),
      });
    }
  });

  app.post('/api/vault/setup', (req, res) => {
    try {
      const vault = configStore.setupVault(req.body?.passphrase);
      issueAuthenticatedSession(res);
      broadcast('vaultStatus', vault);
      sdaManager.syncAllEmergencyUnlinkTokens();
      steamClient.syncSteamTimeOffset().catch(() => {});
      clusterCoordinator.start();
      scheduleAutoReconnectAfterClusterDiscovery();
      logger.success('vault', 'Master Passphrase vault initialized and unlocked.');
      res.json({ ok: true, vault, csrfToken });
    } catch (err) {
      res.status(err.statusCode || 400).json({
        ok: false,
        code: err.code,
        error: safeErrMsg(err),
        vault: configStore.getVaultStatus(),
      });
    }
  });

  let osAuthInFlight = false;

  app.post('/api/vault/unlock', (req, res) => {
    try {
      const vault = configStore.unlockVault(req.body?.passphrase, {
        twoFactorCode: req.body?.twoFactorCode || null,
      });
      issueAuthenticatedSession(res);
      broadcast('vaultStatus', vault);
      sdaManager.syncAllEmergencyUnlinkTokens();
      steamClient.syncSteamTimeOffset().catch(() => {});
      clusterCoordinator.start();
      scheduleAutoReconnectAfterClusterDiscovery();
      logger.success('vault', 'Vault unlocked.');
      res.json({ ok: true, vault, csrfToken });
    } catch (err) {
      res.status(err.statusCode || 400).json({
        ok: false,
        code: err.code,
        retryAfterMs: err.retryAfterMs,
        error: safeErrMsg(err),
        vault: configStore.getVaultStatus(),
      });
    }
  });

  app.post('/api/vault/unlock-os', async (_req, res) => {
    if (osAuthInFlight) {
      return res.status(409).json({
        ok: false,
        code: 'OS_AUTH_BUSY',
        error: 'A computer sign-in prompt is already open. Complete or cancel it first.',
        vault: configStore.getVaultStatus(),
      });
    }
    osAuthInFlight = true;
    try {
      const statusBefore = configStore.getVaultStatus();
      if (statusBefore.machineChanged) {
        return res.status(403).json({
          ok: false,
          code: 'MACHINE_CHANGED',
          error: 'New computer detected. Unlock with your Master Passphrase and 2FA code first to trust this computer.',
          vault: statusBefore,
        });
      }
      if (!statusBefore.osUnlockReady) {
        return res.status(400).json({
          ok: false,
          code: 'OS_UNLOCK_UNAVAILABLE',
          error: 'Computer Face / PIN unlock is not enabled yet. Unlock once with your Master Passphrase to enable it.',
          vault: statusBefore,
        });
      }

      const verified = await osAuthService.verifyUser('Unlock Steam Auto-Seller Vault');
      const vault = configStore.unlockVaultWithOsAuth(verified);
      issueAuthenticatedSession(res);
      broadcast('vaultStatus', vault);
      sdaManager.syncAllEmergencyUnlinkTokens();
      steamClient.syncSteamTimeOffset().catch(() => {});
      clusterCoordinator.start();
      scheduleAutoReconnectAfterClusterDiscovery();
      logger.success('vault', `Vault unlocked via ${verified.method || 'OS authentication'}.`);
      res.json({ ok: true, vault, csrfToken });
    } catch (err) {
      res.status(err.statusCode || 401).json({
        ok: false,
        code: err.code,
        error: safeErrMsg(err),
        vault: configStore.getVaultStatus(),
      });
    } finally {
      osAuthInFlight = false;
    }
  });

  // Cross-Computer / Cross-OS Full Encrypted Transfer Import (works on First-Run / Lock Screen OR while unlocked!)
  // Enforces 2FA (6-digit Vault TOTP or 6-digit Transfer Code) before decrypting/committing anything.
  app.post('/api/vault/transfer/import', async (req, res) => {
    try {
      const result = configStore.importTransferBundle({
        bundle: req.body?.bundle,
        transferPassphrase: req.body?.transferPassphrase,
        twoFactorCode: req.body?.twoFactorCode,
        newMasterPassphrase: req.body?.newMasterPassphrase || '',
      });

      resetActiveAccountRuntime({ clearInventoryBroadcast: true });
      // Ensure plugin defaults merge cleanly without re-enabling transferred disabledPlugins
      configStore.ensurePluginDefaults(pluginManager.getAll());
      autoSeller.syncSchedule();
      sdaManager.syncAllEmergencyUnlinkTokens();
      steamClient.syncSteamTimeOffset().catch(() => {});
      timedSellManager.syncAllWindowsTasks().catch(() => {});

      issueAuthenticatedSession(res);
      broadcast('vaultStatus', result.vault);
      broadcast('configUpdated', configStore.getConfig());
      broadcast('accountsUpdated', configStore.getAllSafeAccounts());
      broadcast('timedSells', timedSellManager.getState());

      logger.success(
        'vault',
        `Imported cross-computer transfer (${result.summary.accountCount} account(s), ${result.summary.sdaCount} authenticator(s), ${result.summary.timedSellCount} timed sell(s)) from ${result.summary.sourcePlatform}.`
      );
      clusterCoordinator.restart();
      broadcast('clusterStatus', clusterCoordinator.getStatus());
      scheduleAutoReconnectAfterClusterDiscovery();

      res.json({
        ok: true,
        vault: result.vault,
        summary: result.summary,
        csrfToken,
      });
    } catch (err) {
      res.status(err.statusCode || 400).json({
        ok: false,
        code: err.code,
        error: safeErrMsg(err),
        vault: configStore.getVaultStatus(),
      });
    }
  });

  app.post('/api/vault/lock', (_req, res) => {
    const vault = performVaultLock('Vault locked.');
    clearSessionCookie(res);
    res.json({ ok: true, vault, csrfToken });
  });

  app.post('/api/vault/restore-backup', (_req, res) => {
    try {
      activeSessions.clear();
      for (const client of sseClients) {
        client.authenticated = false;
      }
      const vault = configStore.restoreFromBackup();
      clearSessionCookie(res);
      broadcast('vaultStatus', vault);
      logger.warn('vault', 'Restored vault from vault.json.bak. Enter Master Passphrase to unlock.');
      res.json({ ok: true, vault });
    } catch (err) {
      res.status(err.statusCode || 400).json({
        ok: false,
        error: safeErrMsg(err),
        vault: configStore.getVaultStatus(),
      });
    }
  });

  // --- Full Dashboard State (safe minimal payload when locked/unauthenticated) ---
  app.get('/api/state', (req, res) => {
    if (!parseCookie(req.headers.cookie, 'sas_csrf')) {
      setCsrfCookie(res);
    }

    const vaultUnlocked = configStore.isVaultUnlocked();
    const authenticated = isRequestAuthenticated(req);

    if (!vaultUnlocked || !authenticated) {
      return res.json({
        ok: true,
        locked: true,
        authRequired: vaultUnlocked,
        vault: configStore.getVaultStatus(),
        csrfToken,
        config: {
          general: {
            dryRun: true,
            demoMode: false,
            currency: 1,
            currencyCode: 'USD',
            currencySymbol: '$',
            currencyDecimals: 2,
            currencySuffix: false,
          },
        },
        currencies: Object.values(STEAM_CURRENCIES),
        runnerTokenSupport: runnerTokenStore.getSupportInfo(),
        emergencyUnlinkAccounts: sdaManager.listEmergencyUnlinkAccounts(),
        timedSells: {
          activeRun: timedSellManager.activeRun ? { phase: timedSellManager.activeRun.phase } : null,
        },
      });
    }

    configStore.touchVaultActivity();
    res.json({
      ok: true,
      locked: false,
      authRequired: false,
      vault: configStore.getVaultStatus(),
      sda: sdaManager.getState(),
      runnerTokenSupport: runnerTokenStore.getSupportInfo(),
      emergencyUnlinkAccounts: sdaManager.listEmergencyUnlinkAccounts(),
      csrfToken,
      config: configStore.getConfig(),
      currencies: Object.values(STEAM_CURRENCIES),
      account: configStore.getSafeAccountInfo(),
      accounts: configStore.getAllSafeAccounts(),
      steam: steamClient.getStatus(),
      seller: autoSeller.getStatus(),
      confirmations: confirmationManager.getState(),
      plugins: pluginManager.getMetadataList(configStore),
      lastScan: autoSeller.lastScanResult,
      lastFullInventory: autoSeller.lastFullInventory,
      history: configStore.getHistory(),
      timedSells: timedSellManager.getState(),
      cluster: clusterCoordinator.getStatus(),
      update: updater.getState(),
      logs: logger.getRecent(120),
    });
  });

  // System shutdown (allowed from tray & browser; CSRF + double-submit cookie + Origin already enforced)
  app.post('/api/system/shutdown', (_req, res) => {
    res.json({ ok: true, message: 'Shutting down Steam Auto-Seller...' });
    performCleanShutdown('Shutdown requested from dashboard', 0);
  });

  // --- Authenticated + Unlocked Vault Operations ---
  app.post('/api/vault/change-passphrase', requireUnlockedSession, (req, res) => {
    try {
      const vault = configStore.changePassphrase(req.body?.oldPassphrase, req.body?.newPassphrase);
      broadcast('vaultStatus', vault);
      logger.success('vault', 'Master Passphrase updated.');
      res.json({ ok: true, vault });
    } catch (err) {
      res.status(err.statusCode || 400).json({
        ok: false,
        code: err.code,
        retryAfterMs: err.retryAfterMs,
        error: safeErrMsg(err),
        vault: configStore.getVaultStatus(),
      });
    }
  });

  app.post('/api/vault/step-up', requireUnlockedSession, (req, res) => {
    try {
      const stepUp = configStore.createStepUpToken(req.body?.passphrase);
      res.json({
        ok: true,
        stepUpToken: stepUp.token,
        expiresAt: stepUp.expiresAt,
        ttlSeconds: stepUp.ttlSeconds,
      });
    } catch (err) {
      res.status(err.statusCode || 400).json({
        ok: false,
        code: err.code,
        retryAfterMs: err.retryAfterMs,
        error: safeErrMsg(err),
      });
    }
  });

  app.post('/api/vault/os-unlock', requireUnlockedSession, (req, res) => {
    try {
      const vault = configStore.setOsUnlockEnabled(Boolean(req.body?.enabled));
      broadcast('vaultStatus', vault);
      broadcast('configUpdated', configStore.getConfig());
      logger.info('vault', `OS Biometric / PIN Quick-Unlock ${vault.osUnlockEnabled ? 'enabled' : 'disabled'}.`);
      res.json({ ok: true, vault });
    } catch (err) {
      res.status(err.statusCode || 400).json({
        ok: false,
        error: safeErrMsg(err),
        vault: configStore.getVaultStatus(),
      });
    }
  });

  app.post('/api/vault/2fa/start', requireUnlockedSession, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    try {
      const setup = configStore.beginVault2faSetup();
      const qrDataUrl = generateQrDataUrl(setup.otpauthUri);
      res.json({ ok: true, ...setup, qrDataUrl });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: safeErrMsg(err) });
    }
  });

  app.post('/api/vault/2fa/confirm', requireUnlockedSession, (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    try {
      const result = configStore.confirmVault2faSetup(req.body?.code);
      broadcast('vaultStatus', result.vault);
      logger.success('vault', 'Enabled Vault 2FA (required when unlocking on a new computer).');
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: safeErrMsg(err) });
    }
  });

  app.post('/api/vault/2fa/disable', requireUnlockedSession, (req, res) => {
    try {
      const result = configStore.disableVault2fa({ stepUpToken: req.body?.stepUpToken });
      broadcast('vaultStatus', result.vault);
      logger.warn('vault', 'Disabled Vault 2FA.');
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, code: err.code, error: safeErrMsg(err) });
    }
  });

  app.post('/api/vault/transfer/export', requireUnlockedSession, (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    try {
      const result = configStore.exportTransferBundle({
        stepUpToken: req.body?.stepUpToken,
        transferPassphrase: req.body?.transferPassphrase,
        includeHistory: req.body?.includeHistory !== false,
      });
      logger.info(
        'vault',
        `Exported encrypted transfer bundle (${result.summary.accountCount} account(s), 2FA mode: ${result.twoFactorMode}).`
      );
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, code: err.code, error: safeErrMsg(err) });
    }
  });

  // --- Multi-Device LAN Sync & Priority Failover Cluster Routes ---
  app.get('/api/cluster/status', requireUnlockedSession, (_req, res) => {
    res.json({ ok: true, cluster: clusterCoordinator.getStatus() });
  });

  app.post('/api/cluster/config', requireUnlockedSession, (req, res) => {
    try {
      if (!isPlainObject(req.body)) {
        return res.status(400).json({ ok: false, error: 'Cluster config payload must be a JSON object.' });
      }
      const existing = configStore.getConfig().cluster || {};
      const nextPatch = {};
      if (req.body.enabled !== undefined) nextPatch.enabled = Boolean(req.body.enabled);
      if (req.body.nodeName !== undefined) nextPatch.nodeName = String(req.body.nodeName || '').trim().slice(0, 64);
      if (req.body.priority !== undefined) nextPatch.priority = Number(req.body.priority);
      if (req.body.roleMode !== undefined) {
        nextPatch.roleMode = req.body.roleMode === 'standby_only' ? 'standby_only' : 'auto';
      }
      if (req.body.failoverTimeoutSec !== undefined) {
        nextPatch.failoverTimeoutSec = Number(req.body.failoverTimeoutSec);
      }
      if (req.body.udpPort !== undefined) {
        nextPatch.udpPort = Number(req.body.udpPort);
      }
      if (req.body.peerIps !== undefined) {
        nextPatch.peerIps = Array.isArray(req.body.peerIps)
          ? req.body.peerIps
          : String(req.body.peerIps || '')
              .split(/[\s,]+/)
              .map((s) => s.trim())
              .filter(Boolean);
      }

      const updated = configStore.updateConfig({ cluster: nextPatch });
      const portOrEnableChanged =
        updated.cluster.enabled !== existing.enabled || updated.cluster.udpPort !== existing.udpPort;
      if (!updated.cluster.enabled) {
        clusterCoordinator.stop({ sendBye: true });
      } else if (portOrEnableChanged || !clusterCoordinator._running) {
        clusterCoordinator.restart();
      } else {
        clusterCoordinator.sendHeartbeat('heartbeat');
      }
      const cluster = clusterCoordinator.getStatus();
      broadcast('configUpdated', updated);
      broadcast('clusterStatus', cluster);
      logger.info(
        'cluster',
        `Updated Multi-Device LAN settings (enabled: ${updated.cluster.enabled}, priority: ${updated.cluster.priority}, mode: ${updated.cluster.roleMode}).`
      );
      res.json({ ok: true, config: updated, cluster });
    } catch (err) {
      res.status(400).json({ ok: false, error: safeErrMsg(err) });
    }
  });

  app.post('/api/cluster/pairing-key/reveal', requireUnlockedSession, (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    try {
      const clusterKey = configStore.revealClusterKey({ stepUpToken: req.body?.stepUpToken });
      const cluster = clusterCoordinator.getStatus();
      res.json({ ok: true, clusterKey, clusterId: cluster.clusterId });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, code: err.code, error: safeErrMsg(err) });
    }
  });

  app.post('/api/cluster/pairing-key/set', requireUnlockedSession, (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    try {
      configStore.setClusterKey(req.body?.clusterKey, { stepUpToken: req.body?.stepUpToken });
      clusterCoordinator.restart();
      const cluster = clusterCoordinator.getStatus();
      broadcast('clusterStatus', cluster);
      logger.success('cluster', `Updated LAN Cluster Pairing Key (Cluster ID: ${cluster.clusterId}).`);
      res.json({ ok: true, cluster });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, code: err.code, error: safeErrMsg(err) });
    }
  });

  app.post('/api/cluster/ping', requireUnlockedSession, (_req, res) => {
    if (!clusterCoordinator._running) {
      clusterCoordinator.start();
    } else {
      clusterCoordinator.sendHeartbeat('heartbeat');
    }
    const cluster = clusterCoordinator.getStatus();
    broadcast('clusterStatus', cluster);
    res.json({ ok: true, cluster });
  });

  // --- Built-in SDA Authenticator Routes (Authenticated + Unlocked) ---
  app.get('/api/sda/status', requireUnlockedSession, (_req, res) => {
    res.json({ ok: true, sda: sdaManager.getState() });
  });

  app.post('/api/sda/enroll/start', requireUnlockedSession, async (req, res) => {
    try {
      const result = await sdaManager.startEnrollment(req.body || {});
      res.json({ ok: true, ...result, sda: sdaManager.getState() });
    } catch (err) {
      res.status(err.statusCode || 400).json({
        ok: false,
        code: err.code,
        error: safeErrMsg(err),
        sda: sdaManager.getState(),
      });
    }
  });

  app.post('/api/sda/enroll/guard-code', requireUnlockedSession, async (req, res) => {
    try {
      const result = await sdaManager.submitLoginGuardCode(req.body?.code);
      res.json({ ok: true, ...result, sda: sdaManager.getState() });
    } catch (err) {
      res.status(err.statusCode || 400).json({
        ok: false,
        code: err.code,
        error: safeErrMsg(err),
        sda: sdaManager.getState(),
      });
    }
  });

  app.post('/api/sda/enroll/confirm-revocation', requireUnlockedSession, (req, res) => {
    try {
      const result = sdaManager.confirmRevocationCode(req.body?.revocationCode);
      res.json({ ok: true, ...result, sda: sdaManager.getState() });
    } catch (err) {
      res.status(err.statusCode || 400).json({
        ok: false,
        code: err.code,
        error: safeErrMsg(err),
        sda: sdaManager.getState(),
      });
    }
  });

  app.get('/api/sda/enroll/pending-revocation', requireUnlockedSession, (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    try {
      const result = sdaManager.getPendingRevocationCode();
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(err.statusCode || 404).json({
        ok: false,
        error: safeErrMsg(err),
      });
    }
  });

  app.post('/api/sda/enroll/finalize', requireUnlockedSession, async (req, res) => {
    try {
      const result = await sdaManager.finalizeEnrollment(req.body || {});
      const accounts = configStore.getAllSafeAccounts();
      broadcast('accountsUpdated', accounts);
      // Immediately enable mobile confirmation polling if Steam is already connected on this account
      if (steamClient.isLoggedIn() && steamClient.activeAccountId === result.accountId) {
        confirmationManager.startPolling();
        confirmationManager.checkAndProcess().catch(() => {});
      }
      res.json({ ok: true, ...result, accounts, sda: sdaManager.getState() });
    } catch (err) {
      res.status(err.statusCode || 400).json({
        ok: false,
        code: err.code,
        retryable: err.retryable,
        enrollmentState: err.enrollmentState,
        error: safeErrMsg(err),
        sda: sdaManager.getState(),
      });
    }
  });

  app.get('/api/sda/login-approvals', requireUnlockedSession, async (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    try {
      const accountId =
        typeof req.query?.accountId === 'string' && req.query.accountId.trim()
          ? req.query.accountId.trim()
          : null;
      const result = await sdaManager.getPendingLoginApprovals(accountId);
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(err.statusCode || 400).json({
        ok: false,
        error: safeErrMsg(err),
      });
    }
  });

  app.post('/api/sda/login-approvals/respond', requireUnlockedSession, async (req, res) => {
    try {
      const result = await sdaManager.respondToLoginApproval(req.body || {});
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(err.statusCode || 400).json({
        ok: false,
        error: safeErrMsg(err),
      });
    }
  });

  app.post('/api/sda/enroll/resume', requireUnlockedSession, (req, res) => {
    try {
      const result = sdaManager.resumePendingEnrollment(req.body?.accountId || null);
      res.json({ ok: true, ...result, sda: sdaManager.getState() });
    } catch (err) {
      res.status(err.statusCode || 400).json({
        ok: false,
        code: err.code,
        error: safeErrMsg(err),
        sda: sdaManager.getState(),
      });
    }
  });

  app.post('/api/sda/enroll/cancel', requireUnlockedSession, (_req, res) => {
    const sda = sdaManager.cancelEnrollment();
    res.json({ ok: true, sda });
  });

  app.post('/api/sda/:accountId/disable', requireUnlockedSession, async (req, res) => {
    try {
      const result = await sdaManager.disableTwoFactor({
        ...(req.body || {}),
        accountId: req.params.accountId,
      });
      const accounts = configStore.getAllSafeAccounts();
      broadcast('accountsUpdated', accounts);
      res.json({ ok: true, ...result, accounts, sda: sdaManager.getState() });
    } catch (err) {
      res.status(err.statusCode || 400).json({
        ok: false,
        code: err.code,
        error: safeErrMsg(err),
        sda: sdaManager.getState(),
      });
    }
  });

  app.post('/api/sda/:accountId/export-mafile', requireUnlockedSession, (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    try {
      const result = sdaManager.exportMaFile({
        ...(req.body || {}),
        accountId: req.params.accountId,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(err.statusCode || 400).json({
        ok: false,
        code: err.code,
        error: safeErrMsg(err),
      });
    }
  });

  app.post('/api/sda/:accountId/reveal-revocation', requireUnlockedSession, (req, res) => {
    res.setHeader('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    try {
      const result = sdaManager.revealRevocationCode({
        accountId: req.params.accountId,
        stepUpToken: req.body?.stepUpToken,
      });
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(err.statusCode || 400).json({
        ok: false,
        code: err.code,
        error: safeErrMsg(err),
      });
    }
  });

  // --- Config Updates ---
  app.post('/api/config', requireUnlockedSession, (req, res) => {
    try {
      const prevCurrency = configStore.getConfig().general.currency;
      const prevDemo = configStore.getConfig().general.demoMode;
      const updated = configStore.updateConfig(req.body || {});
      autoSeller.syncSchedule();
      if (prevCurrency !== updated.general.currency) {
        pricingEngine.clearCache();
      }
      if (prevDemo !== updated.general.demoMode) {
        autoSeller.lastScanResult = null;
        autoSeller.lastFullInventory = null;
        pluginItemsCache.clear();
      }
      if (steamClient.isLoggedIn() && configStore.getSecrets(steamClient.activeAccountId).identitySecret) {
        confirmationManager.startPolling();
      }
      logger.info('config', 'Updated global settings.');
      res.json({ ok: true, config: updated, seller: autoSeller.getStatus() });
    } catch (err) {
      res.status(400).json({ ok: false, error: safeErrMsg(err) });
    }
  });

  // --- Plugin Config & Presets ---
  app.post('/api/plugins/:id/config', requireUnlockedSession, (req, res) => {
    const plugin = pluginManager.get(req.params.id);
    if (!plugin) return res.status(404).json({ ok: false, error: 'Plugin not found' });

    if (req.body !== undefined && !isPlainObject(req.body)) {
      return res.status(400).json({ ok: false, error: 'Plugin config body must be a JSON object.' });
    }
    if (req.body?.criteria !== undefined && !isPlainObject(req.body.criteria)) {
      return res.status(400).json({ ok: false, error: 'Plugin criteria must be a JSON object.' });
    }

    const existing = configStore.getConfig().plugins[plugin.id] || plugin.defaultConfig;
    const incoming = sanitizePlainObject(req.body || {});
    const merged = {
      ...existing,
      ...incoming,
      criteria: {
        ...(existing.criteria || {}),
        ...(incoming.criteria || {}),
      },
    };
    const saved = configStore.updatePluginConfig(plugin.id, merged);
    logger.info('plugins', `Saved settings for ${plugin.name}.`);
    res.json({ ok: true, pluginId: plugin.id, config: saved });
  });

  app.post('/api/plugins/:id/toggle', requireUnlockedSession, (req, res) => {
    const plugin = pluginManager.get(req.params.id);
    if (!plugin) return res.status(404).json({ ok: false, error: 'Plugin not found' });

    const existing = configStore.getConfig().plugins[plugin.id] || plugin.defaultConfig;
    const nextEnabled =
      typeof req.body?.enabled === 'boolean' ? req.body.enabled : existing.enabled === false;
    const saved = configStore.updatePluginConfig(plugin.id, { enabled: nextEnabled });
    broadcast('configUpdated', configStore.getConfig());
    logger.info('plugins', `${nextEnabled ? 'Enabled' : 'Disabled'} ${plugin.name} plugin.`);
    res.json({
      ok: true,
      pluginId: plugin.id,
      enabled: nextEnabled,
      config: saved,
      plugins: pluginManager.getMetadataList(configStore),
    });
  });

  app.post('/api/plugins/:id/preset/:presetId', requireUnlockedSession, (req, res) => {
    const plugin = pluginManager.get(req.params.id);
    if (!plugin) return res.status(404).json({ ok: false, error: 'Plugin not found' });

    const preset = (plugin.presets || []).find((p) => p.id === req.params.presetId);
    if (!preset) return res.status(404).json({ ok: false, error: 'Preset not found' });

    const existing = configStore.getConfig().plugins[plugin.id] || plugin.defaultConfig;
    const merged = {
      ...existing,
      ...preset.patch,
      criteria: {
        ...(existing.criteria || {}),
        ...(preset.patch?.criteria || {}),
      },
    };
    const saved = configStore.updatePluginConfig(plugin.id, merged);
    logger.info('plugins', `Applied preset "${preset.label}" to ${plugin.name}.`);
    res.json({ ok: true, pluginId: plugin.id, config: saved });
  });

  // --- Multi-Account & .maFile Setup ---
  app.get('/api/accounts', requireUnlockedSession, (_req, res) => {
    res.json({ ok: true, accounts: configStore.getAllSafeAccounts() });
  });

  app.post('/api/accounts', requireUnlockedSession, (req, res) => {
    try {
      const prevActiveId = configStore.getActiveAccountId();
      const created = configStore.addAccount(req.body || {}, {
        setActive: req.body?.setActive !== false,
      });
      const newActiveId = configStore.getActiveAccountId();
      if (newActiveId !== prevActiveId) {
        resetActiveAccountRuntime();
      }
      const accounts = configStore.getAllSafeAccounts();
      broadcast('accountsUpdated', accounts);
      logger.success('account', `Added Steam account "${created.label}" (encrypted locally).`);
      res.json({ ok: true, account: created, accounts });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: safeErrMsg(err) });
    }
  });

  app.post('/api/accounts/:id/select', requireUnlockedSession, async (req, res) => {
    try {
      const prevId = configStore.getActiveAccountId();
      const accounts = configStore.setActiveAccount(req.params.id);
      if (prevId !== req.params.id || steamClient.activeAccountId !== req.params.id) {
        resetActiveAccountRuntime();
      }
      broadcast('accountsUpdated', accounts);
      logger.info('account', `Switched active Steam account to "${configStore.getSafeAccountInfo().label}".`);

      if (req.body?.autoConnect !== false && !configStore.getConfig().general.demoMode) {
        const secrets = configStore.getSecrets(req.params.id);
        if (secrets.refreshToken || (secrets.username && secrets.password)) {
          steamClient.connect({ accountId: req.params.id }).catch((err) => {
            logger.warn('steam', `Could not connect switched account: ${safeErrMsg(err)}`);
          });
        }
      }
      res.json({ ok: true, account: configStore.getSafeAccountInfo(), accounts, steam: steamClient.getStatus() });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: safeErrMsg(err) });
    }
  });

  app.post('/api/accounts/:id', requireUnlockedSession, (req, res) => {
    try {
      const updated = configStore.updateAccount(req.params.id, req.body || {});
      const isConnectedAccount = steamClient.isLoggedIn() && steamClient.activeAccountId === req.params.id;
      const credentialChanged = Boolean(
        req.body &&
          (req.body.username !== undefined ||
            req.body.password !== undefined ||
            req.body.sharedSecret !== undefined ||
            req.body.identitySecret !== undefined ||
            req.body.refreshToken !== undefined)
      );
      if (isConnectedAccount && credentialChanged) {
        resetActiveAccountRuntime();
      }
      const accounts = configStore.getAllSafeAccounts();
      broadcast('accountsUpdated', accounts);
      logger.info('account', `Updated credentials for "${updated.label}".`);
      res.json({ ok: true, account: updated, accounts });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: safeErrMsg(err) });
    }
  });

  app.delete('/api/accounts/:id', requireUnlockedSession, (req, res) => {
    try {
      const wasActive =
        configStore.getActiveAccountId() === req.params.id || steamClient.activeAccountId === req.params.id;
      const accounts = configStore.deleteAccount(req.params.id);
      pricingEngine.deleteAccountCache(req.params.id);
      runnerTokenStore.deleteEmergencyUnlinkToken(req.params.id);
      if (wasActive) {
        resetActiveAccountRuntime();
      }
      broadcast('accountsUpdated', accounts);
      logger.warn('account', 'Removed Steam account from local encrypted vault.');
      res.json({ ok: true, account: configStore.getSafeAccountInfo(), accounts });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: safeErrMsg(err) });
    }
  });

  app.post('/api/account/credentials', requireUnlockedSession, (req, res) => {
    try {
      const prevActiveId = configStore.getActiveAccountId();
      const accountId = req.body?.accountId || null;
      const safe = configStore.updateSecrets(req.body || {}, accountId);
      const targetId = accountId || safe.id;
      const activeChanged = configStore.getActiveAccountId() !== prevActiveId;
      const isConnectedAccount = steamClient.isLoggedIn() && steamClient.activeAccountId === targetId;
      if (activeChanged || isConnectedAccount) {
        resetActiveAccountRuntime();
      }
      const accounts = configStore.getAllSafeAccounts();
      broadcast('accountsUpdated', accounts);
      logger.info('account', `Saved encrypted Steam credentials locally for "${safe.label}".`);
      res.json({ ok: true, account: safe, accounts });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: safeErrMsg(err) });
    }
  });

  app.post('/api/account/mafile', requireUnlockedSession, (req, res) => {
    try {
      const prevActiveId = configStore.getActiveAccountId();
      const safe = configStore.importMaFile(req.body?.maFile ?? req.body, {
        accountId: req.body?.accountId || null,
        createNew: Boolean(req.body?.createNew),
        label: req.body?.label || '',
      });
      if (configStore.getActiveAccountId() !== prevActiveId) {
        resetActiveAccountRuntime();
      }
      const accounts = configStore.getAllSafeAccounts();
      broadcast('accountsUpdated', accounts);
      logger.success('account', `Imported Steam Guard .maFile for "${safe.label}" (encrypted locally).`);
      res.json({ ok: true, account: safe, accounts });
    } catch (err) {
      res.status(err.statusCode || 400).json({ ok: false, error: safeErrMsg(err) });
    }
  });

  app.delete('/api/account/secrets', requireUnlockedSession, (_req, res) => {
    resetActiveAccountRuntime();
    pricingEngine.clearCache('__all__');
    runnerTokenStore.deleteAllScopedTokens();
    runnerTokenStore.deleteAllEmergencyUnlinkTokens();
    const accounts = configStore.clearSecrets();
    broadcast('accountsUpdated', accounts);
    logger.warn('account', 'Cleared all locally stored Steam accounts and secrets.');
    res.json({ ok: true, account: configStore.getSafeAccountInfo(), accounts });
  });

  // --- Steam Connection & Wallet ---
  app.post('/api/steam/connect', requireUnlockedSession, async (req, res) => {
    try {
      await steamClient.connect({ manualAuthCode: req.body?.authCode || null });
      res.json({ ok: true, steam: steamClient.getStatus() });
    } catch (err) {
      res.status(400).json({ ok: false, error: safeErrMsg(err), steam: steamClient.getStatus() });
    }
  });

  app.post('/api/steam/guard-code', requireUnlockedSession, (req, res) => {
    try {
      steamClient.submitGuardCode(req.body?.code || '');
      res.json({ ok: true, steam: steamClient.getStatus() });
    } catch (err) {
      res.status(400).json({ ok: false, error: safeErrMsg(err) });
    }
  });

  app.post('/api/steam/disconnect', requireUnlockedSession, (_req, res) => {
    confirmationManager.stopPolling();
    steamClient.disconnect();
    res.json({ ok: true, steam: steamClient.getStatus() });
  });

  app.post('/api/steam/refresh-wallet', requireUnlockedSession, async (_req, res) => {
    try {
      const steam = await steamClient.refreshWalletInfo();
      res.json({ ok: true, steam, config: configStore.getConfig() });
    } catch (err) {
      res.status(400).json({ ok: false, error: safeErrMsg(err) });
    }
  });

  app.get('/api/steam/auth-code', requireUnlockedSession, (req, res) => {
    const accountId =
      typeof req.query?.accountId === 'string' && req.query.accountId.trim()
        ? req.query.accountId.trim()
        : null;
    const code = accountId
      ? steamClient.getAuthCodeForAccount(accountId)
      : steamClient.generateCurrentAuthCode();
    if (!code) {
      return res.status(404).json({ ok: false, error: 'No shared_secret configured.' });
    }
    res.json({ ok: true, ...code });
  });

  // --- Scanning & Selling ---
  app.post('/api/scan', requireUnlockedSession, async (req, res) => {
    try {
      const pluginIds = Array.isArray(req.body?.pluginIds) ? req.body.pluginIds : null;
      const result = await autoSeller.scanInventory(pluginIds);
      res.json({ ok: true, scan: result });
    } catch (err) {
      res.status(400).json({ ok: false, error: safeErrMsg(err) });
    }
  });

  app.post('/api/sell', requireUnlockedSession, async (req, res) => {
    try {
      const lastScan = autoSeller.lastScanResult;
      if (!lastScan || !Array.isArray(lastScan.matched) || lastScan.matched.length === 0) {
        return res.status(400).json({ ok: false, error: 'Run an inventory scan first before selling.' });
      }

      const selectedAssetIds = Array.isArray(req.body?.assetIds) ? new Set(req.body.assetIds.map(String)) : null;
      const itemsToSell = selectedAssetIds
        ? lastScan.matched.filter((item) => selectedAssetIds.has(String(item.assetId)))
        : lastScan.matched;

      const result = await autoSeller.sellItems(itemsToSell);
      res.json({
        ok: true,
        result,
        history: configStore.getHistory(),
        confirmations: confirmationManager.getState(),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: safeErrMsg(err) });
    }
  });

  app.post('/api/sell/stop', requireUnlockedSession, (_req, res) => {
    autoSeller.stopSelling();
    res.json({ ok: true });
  });

  // --- Full Inventory Explorer & Price History Graphs ---
  app.post('/api/inventory/load', requireUnlockedSession, async (req, res) => {
    try {
      const pluginIds = Array.isArray(req.body?.pluginIds) ? req.body.pluginIds : null;
      const inventory = await autoSeller.loadFullInventory(pluginIds);
      res.json({ ok: true, inventory });
    } catch (err) {
      res.status(400).json({ ok: false, error: safeErrMsg(err) });
    }
  });

  app.post('/api/inventory/fetch-prices', requireUnlockedSession, async (req, res) => {
    try {
      const items = Array.isArray(req.body?.items) ? req.body.items : null;
      const summary = await autoSeller.fetchPricesForInventory(items);
      res.json({ ok: true, summary, inventory: autoSeller.lastFullInventory });
    } catch (err) {
      res.status(400).json({ ok: false, error: safeErrMsg(err) });
    }
  });

  app.post('/api/inventory/fetch-prices/stop', requireUnlockedSession, (_req, res) => {
    autoSeller.stopPriceFetch();
    res.json({ ok: true });
  });

  app.post('/api/inventory/sell', requireUnlockedSession, async (req, res) => {
    try {
      const items = Array.isArray(req.body?.items) ? req.body.items : [];
      const result = await autoSeller.sellFromInventory(items);
      res.json({
        ok: true,
        result,
        inventory: autoSeller.lastFullInventory,
        history: configStore.getHistory(),
        confirmations: confirmationManager.getState(),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: safeErrMsg(err) });
    }
  });

  app.post('/api/market/history', requireUnlockedSession, async (req, res) => {
    try {
      const appId = Number(req.body?.appId);
      const marketHashName = String(req.body?.marketHashName || '').trim();
      if (!appId || !marketHashName) {
        return res.status(400).json({ ok: false, error: 'appId and marketHashName are required.' });
      }

      const invMatch = (autoSeller.lastFullInventory?.items || []).find(
        (i) => Number(i.appId) === appId && i.marketHashName === marketHashName
      );
      const plugin = invMatch
        ? pluginManager.get(invMatch.pluginId)
        : pluginManager.getAll().find((p) => Number(p.appId) === appId);
      const pluginConfig = plugin ? configStore.getConfig().plugins[plugin.id] : null;
      const lookbackDays = pluginConfig?.lookbackDays ?? configStore.getConfig().pricing.lookbackDays ?? 7;

      const detailed = await pricingEngine.getDetailedHistory(appId, marketHashName, {
        demoPriceHint: invMatch?.demoPriceHint || req.body?.demoPriceHint || null,
        publisherFeeRate: plugin?.publisherFeeRate ?? 0.10,
        lookbackDays,
      });

      if (autoSeller.lastFullInventory?.items) {
        const cached = pricingEngine.getCachedSummary(appId, marketHashName, lookbackDays);
        if (cached) {
          for (const item of autoSeller.lastFullInventory.items) {
            if (Number(item.appId) === appId && item.marketHashName === marketHashName) {
              item.marketSummary = cached;
            }
          }
        }
      }

      res.json({ ok: true, chart: detailed });
    } catch (err) {
      res.status(400).json({ ok: false, error: safeErrMsg(err) });
    }
  });

  // --- Confirmations (Safety Cap Queue) ---
  app.post('/api/confirmations/check', requireUnlockedSession, async (_req, res) => {
    try {
      const state = await confirmationManager.checkAndProcess();
      res.json({ ok: true, confirmations: state, history: configStore.getHistory() });
    } catch (err) {
      res.status(400).json({ ok: false, error: safeErrMsg(err) });
    }
  });

  app.post('/api/confirmations/:id/respond', requireUnlockedSession, async (req, res) => {
    try {
      const accept = Boolean(req.body?.accept);
      const outcome = await confirmationManager.manualRespond(req.params.id, accept);
      res.json({
        ok: true,
        outcome,
        confirmations: confirmationManager.getState(),
        history: configStore.getHistory(),
      });
    } catch (err) {
      res.status(400).json({ ok: false, error: safeErrMsg(err) });
    }
  });

  // --- History ---
  app.get('/api/history', requireUnlockedSession, (_req, res) => {
    res.json({ ok: true, history: configStore.getHistory() });
  });

  app.delete('/api/history', requireUnlockedSession, (_req, res) => {
    const history = configStore.clearHistory();
    logger.info('history', 'Cleared listing and confirmation history.');
    res.json({ ok: true, history });
  });

  // --- Timed Sell Jobs (auto-start at warmup time, sell N items, auto-shutdown) ---
  app.get('/api/timed-sells', requireUnlockedSession, (_req, res) => {
    res.json({ ok: true, timedSells: timedSellManager.getState() });
  });

  app.post('/api/timed-sells', requireUnlockedSession, async (req, res) => {
    try {
      const saved = configStore.upsertTimedSell(req.body || {});
      await timedSellManager.syncWindowsTask(saved);

      const shouldStoreScoped =
        Boolean(saved.enabled) &&
        Boolean(saved.autoStartWithWindowsTask) &&
        saved.unattendedMode &&
        saved.unattendedMode !== 'none';

      if (shouldStoreScoped) {
        if (saved.accountId === 'all') {
          runnerTokenStore.deleteScopedToken(saved.id);
          throw new Error(
            'Unattended scoped runner tokens require a specific or active Steam account (not "All Accounts").'
          );
        }
        const targetAcc =
          saved.accountId && saved.accountId !== 'active'
            ? configStore.getAccountRaw(saved.accountId)
            : configStore.getAccountRaw() || configStore.getAllAccountsRaw()[0] || null;
        if (!targetAcc) {
          runnerTokenStore.deleteScopedToken(saved.id);
          throw new Error('No Steam account found in the vault to create an unattended runner token.');
        }
        runnerTokenStore.saveScopedToken(saved.id, {
          accountId: targetAcc.id,
          label: targetAcc.label || targetAcc.username || '',
          steamId: targetAcc.steamId || '',
          refreshToken: targetAcc.refreshToken || '',
          identitySecret:
            saved.unattendedMode === 'list_and_confirm' ? targetAcc.identitySecret || '' : '',
          deviceId: targetAcc.deviceId || '',
          mode: saved.unattendedMode,
        });
      } else {
        runnerTokenStore.deleteScopedToken(saved.id);
      }

      const updatedCfg = configStore.getConfig();
      const timedState = timedSellManager.getState();
      broadcast('timedSells', timedState);
      broadcast('configUpdated', updatedCfg);
      res.json({ ok: true, job: saved, config: updatedCfg, timedSells: timedState });
    } catch (err) {
      res.status(400).json({ ok: false, error: safeErrMsg(err) });
    }
  });

  app.get('/api/plugins/:id/items', requireUnlockedSession, async (req, res) => {
    try {
      const pluginId = String(req.params.id || '').trim();
      const targetPlugins =
        pluginId === 'all'
          ? pluginManager.getAll()
          : [pluginManager.get(pluginId)].filter(Boolean);
      if (targetPlugins.length === 0) {
        return res.status(404).json({ ok: false, error: 'Game plugin not found.' });
      }

      const config = configStore.getConfig();
      if (!config.general.demoMode && !steamClient.isLoggedIn()) {
        return res.json({ ok: true, items: [] });
      }

      const accountKey = config.general.demoMode
        ? 'demo'
        : steamClient.activeAccountId || configStore.getActiveAccountId() || 'active';
      const cacheKey = `${accountKey}:${pluginId}`;
      const now = Date.now();
      const cached = pluginItemsCache.get(cacheKey);
      if (cached && cached.expiresAt > now) {
        return res.json({ ok: true, items: cached.items, cached: true });
      }

      // Reuse fresh autoSeller.lastFullInventory when loaded within the last 10s
      // Only reuse when requesting 'all' or when lastFullInventory actually contains items for targetPlugins
      const inv = autoSeller.lastFullInventory;
      const invLoadedAt = inv?.loadedAt ? Date.parse(inv.loadedAt) : 0;
      const allowedPluginIds = new Set(targetPlugins.map((p) => p.id));
      const invCoversTarget =
        inv &&
        Array.isArray(inv.items) &&
        (pluginId === 'all' || inv.items.some((i) => allowedPluginIds.has(i.pluginId)));
      if (
        invCoversTarget &&
        invLoadedAt > 0 &&
        now - invLoadedAt <= PLUGIN_ITEMS_CACHE_TTL_MS &&
        Boolean(inv.demoMode) === Boolean(config.general.demoMode)
      ) {
        const grouped = new Map();
        for (const item of inv.items) {
          if (!item.marketable || !allowedPluginIds.has(item.pluginId) || !item.marketHashName) continue;
          const key = `${item.pluginId}:${item.marketHashName}`;
          const amt = Math.max(1, Number(item.amount || 1));
          if (!grouped.has(key)) {
            grouped.set(key, {
              pluginId: item.pluginId,
              appId: item.appId,
              marketHashName: item.marketHashName,
              qty: amt,
            });
          } else {
            grouped.get(key).qty += amt;
          }
        }
        const items = Array.from(grouped.values()).sort(
          (a, b) => b.qty - a.qty || a.marketHashName.localeCompare(b.marketHashName)
        );
        pluginItemsCache.set(cacheKey, { expiresAt: now + PLUGIN_ITEMS_CACHE_TTL_MS, items });
        return res.json({ ok: true, items, cached: true });
      }

      const grouped = new Map();
      for (const plugin of targetPlugins) {
        let rawItems = [];
        try {
          if (config.general.demoMode) {
            rawItems = typeof plugin.getDemoInventory === 'function' ? plugin.getDemoInventory() : [];
          } else {
            rawItems = await steamClient.getInventory(plugin.appId, plugin.contextId);
          }
        } catch {
          continue;
        }
        for (const raw of rawItems) {
          const parsed = plugin.parseItem(raw);
          if (!parsed.marketable || !parsed.marketHashName) continue;
          const key = `${plugin.id}:${parsed.marketHashName}`;
          const amt = Math.max(1, Number(parsed.amount || 1));
          if (!grouped.has(key)) {
            grouped.set(key, {
              pluginId: plugin.id,
              appId: plugin.appId,
              marketHashName: parsed.marketHashName,
              qty: amt,
            });
          } else {
            grouped.get(key).qty += amt;
          }
        }
      }

      const items = Array.from(grouped.values()).sort(
        (a, b) => b.qty - a.qty || a.marketHashName.localeCompare(b.marketHashName)
      );
      pluginItemsCache.set(cacheKey, { expiresAt: now + PLUGIN_ITEMS_CACHE_TTL_MS, items });
      res.json({ ok: true, items });
    } catch (err) {
      res.status(400).json({ ok: false, error: safeErrMsg(err) });
    }
  });

  app.delete('/api/timed-sells/:id', requireUnlockedSession, async (req, res) => {
    try {
      const safeId = assertValidJobId(req.params.id);
      const existing = configStore.getTimedSellById(safeId);
      if (!existing) {
        return res.status(404).json({ ok: false, error: 'Timed sell job not found.' });
      }
      await timedSellManager.deleteWindowsTask(safeId);
      runnerTokenStore.deleteScopedToken(safeId);
      configStore.deleteTimedSell(safeId);
      const timedState = timedSellManager.getState();
      broadcast('timedSells', timedState);
      broadcast('configUpdated', configStore.getConfig());
      res.json({ ok: true, timedSells: timedState });
    } catch (err) {
      res.status(400).json({ ok: false, error: safeErrMsg(err) });
    }
  });

  app.post('/api/timed-sells/:id/run-now', requireUnlockedSession, (req, res) => {
    const job = configStore.getTimedSellById(req.params.id);
    if (!job) return res.status(404).json({ ok: false, error: 'Timed sell job not found.' });
    if (timedSellManager.activeRun) {
      return res.status(400).json({ ok: false, error: 'Another timed sell job is already running.' });
    }
    // Kick off asynchronously and stream live progress via SSE (manual: true always runs on this PC)
    timedSellManager
      .executeJob(job.id, { launchedForJob: false, skipWarmupWait: true, manual: true })
      .catch(() => {});
    res.json({ ok: true, timedSells: timedSellManager.getState() });
  });

  app.post('/api/timed-sells/cancel', requireUnlockedSession, (_req, res) => {
    timedSellManager.cancelActiveRun();
    res.json({ ok: true, timedSells: timedSellManager.getState() });
  });

  // --- Updates (manual button + automatic only on Steam interface errors) ---
  app.get('/api/updates/status', requireUnlockedSession, (_req, res) => {
    res.json({ ok: true, update: updater.getState() });
  });

  app.post('/api/updates/check', requireUnlockedSession, async (_req, res) => {
    try {
      const update = await updater.checkForUpdates({ triggerReason: 'manual' });
      res.json({ ok: true, update });
    } catch (err) {
      res.status(400).json({ ok: false, error: safeErrMsg(err), update: updater.getState() });
    }
  });

  app.post('/api/updates/apply', requireUnlockedSession, async (_req, res) => {
    try {
      const update = await updater.applyUpdate();
      res.json({ ok: true, update });
    } catch (err) {
      res.status(400).json({ ok: false, error: safeErrMsg(err), update: updater.getState() });
    }
  });

  app.post('/api/updates/restart', requireUnlockedSession, (_req, res) => {
    res.json({ ok: true, message: 'Restarting server...' });
    performCleanShutdown('Restarting server to load updated files', 42);
  });

  // --- Installation File Verification & Safe Repair ---
  app.post('/api/system/verify-files', requireUnlockedSession, async (_req, res) => {
    try {
      const report = await fileVerifier.verifyInstallation();
      if (report.overallStatus === 'ok') {
        logger.success('system', `Verified installed files (${report.checks.length} checks passed in ${report.durationMs}ms).`);
      } else {
        logger.warn('system', `File verification found ${report.issues.length} issue(s): ${report.issues.slice(0, 2).join(' | ')}`);
      }
      res.json({ ok: true, report });
    } catch (err) {
      res.status(500).json({ ok: false, error: safeErrMsg(err) });
    }
  });

  app.post('/api/system/repair-files', requireUnlockedSession, async (_req, res) => {
    try {
      const result = await fileVerifier.repairInstallation();
      res.json({ ok: true, ...result });
    } catch (err) {
      res.status(500).json({ ok: false, error: safeErrMsg(err) });
    }
  });

  process.on('SIGINT', () => {
    performCleanShutdown('Received SIGINT', 0);
  });
  process.on('SIGTERM', () => {
    performCleanShutdown('Received SIGTERM', 0);
  });

  // API 404 JSON fallback (before SPA HTML catch-all)
  app.all('/api/*', (_req, res) => {
    res.status(404).json({ ok: false, error: 'API endpoint not found.' });
  });

  // Fallback to Dashboard SPA
  app.get('*', (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });

  // Terminal 4-argument Express JSON error handler (never leaks HTML stack traces or secrets)
  app.use((err, _req, res, _next) => {
    const status =
      err?.type === 'entity.parse.failed'
        ? 400
        : err?.type === 'entity.too.large'
        ? 413
        : Number.isInteger(err?.statusCode) && err.statusCode >= 400 && err.statusCode < 600
        ? err.statusCode
        : 500;
    const message =
      err?.type === 'entity.parse.failed'
        ? 'Malformed JSON request body.'
        : err?.type === 'entity.too.large'
        ? 'Request payload too large.'
        : safeErrMsg(err);
    if (status >= 500) {
      logger.error('server', `Unhandled HTTP error (${status}): ${message}`);
    }
    if (res.headersSent) return;
    res.status(status).json({ ok: false, error: message });
  });

  server = app.listen(PORT, HOST, () => {
    const vaultStatus = configStore.getVaultStatus();
    logger.success('server', `Steam Auto-Seller Dashboard running at http://${HOST}:${PORT}`);
    logger.info(
      'server',
      `Vault: ${vaultStatus.state} | Mode: ${
        configStore.getConfig().general.dryRun ? 'DRY-RUN (Preview)' : 'LIVE SELLING'
      } | Currency: ${configStore.getConfig().general.currencyCode} | Safety Cap: ${
        configStore.getConfig().general.currencySymbol
      }${Number(configStore.getConfig().confirmation.autoConfirmMaxUsd).toFixed(2)}`
    );

    if (startupJobId) {
      logger.info(
        'timed-sell',
        `Server auto-started by OS scheduler for job "${startupJobId}" (web UI remains locked)...`
      );
      timedSellManager
        .executeJob(startupJobId, { launchedForJob: true, skipWarmupWait: false })
        .catch((err) => logger.error('timed-sell', `Startup timed job failed: ${safeErrMsg(err)}`));
      return;
    }

    // Start in-process timed-sell ticker & ensure OS scheduled tasks are synced
    timedSellManager.startTicker();
    timedSellManager.syncAllWindowsTasks().catch(() => {});
  });

  server.on('error', (err) => {
    if (err?.code === 'EADDRINUSE') {
      logger.error('server', `Port ${PORT} on ${HOST} is already in use by another process.`);
    } else {
      logger.error('server', `HTTP server error: ${safeErrMsg(err)}`);
    }
    process.exit(1);
  });
}

// Allow importing pure security helpers in unit tests without starting the server
const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  bootstrap().catch((err) => {
    console.error('Fatal startup error:', logger.redactText(err?.message || String(err)));
    process.exit(1);
  });
}
