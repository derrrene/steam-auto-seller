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
import { TimedSellManager } from './services/timedSellManager.js';
import { STEAM_CURRENCIES } from './utils/currencies.js';
import { isAllowedLocalHost, isAllowedLocalOrigin, verifyCsrfToken } from './utils/security.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const PORT = Number(process.env.PORT || 3456);
const HOST = process.env.HOST || '127.0.0.1';

function parseCliRunJobId(argv = process.argv) {
  const idx = argv.indexOf('--run-job');
  if (idx !== -1 && argv[idx + 1]) {
    return String(argv[idx + 1]).trim();
  }
  return null;
}

async function bootstrap() {
  await pluginManager.loadAll(configStore);

  const startupJobId = parseCliRunJobId();
  const csrfToken = crypto.randomBytes(32).toString('hex');
  const steamClient = new SteamClientService(configStore);
  const pricingEngine = new PricingEngine(steamClient, configStore);
  const confirmationManager = new ConfirmationManager(steamClient, configStore);
  const autoSeller = new AutoSellerService({
    steamClient,
    pricingEngine,
    confirmationManager,
    pluginManager,
    configStore,
  });

  const performCleanShutdown = (reason = 'Shutdown requested') => {
    logger.info('server', `${reason} — shutting down cleanly...`);
    timedSellManager.stopTicker();
    confirmationManager.stopPolling();
    pricingEngine.flushToDisk();
    steamClient.disconnect();
    setTimeout(() => process.exit(0), 400);
  };

  const timedSellManager = new TimedSellManager({
    configStore,
    steamClient,
    autoSeller,
    confirmationManager,
    onAutoShutdown: (job) => performCleanShutdown(`Timed sell job "${job.name}" completed`),
  });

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
        .catch((err) => logger.warn('scanner', `Auto-load inventory failed: ${err.message}`));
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

    // Issue SameSite=Strict CSRF cookie on page loads
    if (req.method === 'GET' && !req.path.startsWith('/api/')) {
      res.setHeader('Set-Cookie', `sas_csrf=${csrfToken}; SameSite=Strict; Path=/`);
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

    if (!isAllowedLocalOrigin(req.headers.origin, PORT)) {
      return res.status(403).json({ ok: false, error: 'Forbidden origin' });
    }

    // Require X-CSRF-Token header on every state-changing request
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const provided = req.headers['x-csrf-token'];
      if (!verifyCsrfToken(csrfToken, provided)) {
        return res.status(403).json({ ok: false, error: 'Invalid or missing CSRF token. Reload the page.' });
      }
    }

    next();
  });

  app.use(express.json({ limit: '1mb' }));
  app.use(express.static(PUBLIC_DIR));

  // --- SSE Real-time Event Stream ---
  const sseClients = new Set();

  function broadcast(event, payload) {
    const msg = `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of sseClients) {
      try {
        res.write(msg);
      } catch {
        sseClients.delete(res);
      }
    }
  }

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

  app.get('/api/events', (req, res) => {
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    res.write(`event: connected\ndata: ${JSON.stringify({ ok: true })}\n\n`);
    sseClients.add(res);
    req.on('close', () => sseClients.delete(res));
  });

  // --- Full Dashboard State ---
  app.get('/api/state', (_req, res) => {
    res.json({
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
      update: updater.getState(),
      logs: logger.getRecent(120),
    });
  });

  // --- Config Updates ---
  app.post('/api/config', (req, res) => {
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
      }
      if (steamClient.isLoggedIn() && configStore.getSecrets().identitySecret) {
        confirmationManager.startPolling();
      }
      logger.info('config', 'Updated global settings.');
      res.json({ ok: true, config: updated, seller: autoSeller.getStatus() });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  // --- Plugin Config & Presets ---
  app.post('/api/plugins/:id/config', (req, res) => {
    const plugin = pluginManager.get(req.params.id);
    if (!plugin) return res.status(404).json({ ok: false, error: 'Plugin not found' });

    const existing = configStore.getConfig().plugins[plugin.id] || plugin.defaultConfig;
    const incoming = req.body || {};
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

  app.post('/api/plugins/:id/toggle', (req, res) => {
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

  app.post('/api/plugins/:id/preset/:presetId', (req, res) => {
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
  app.get('/api/accounts', (_req, res) => {
    res.json({ ok: true, accounts: configStore.getAllSafeAccounts() });
  });

  app.post('/api/accounts', (req, res) => {
    try {
      const created = configStore.addAccount(req.body || {}, {
        setActive: req.body?.setActive !== false,
      });
      const accounts = configStore.getAllSafeAccounts();
      broadcast('accountsUpdated', accounts);
      logger.success('account', `Added Steam account "${created.label}" (encrypted locally).`);
      res.json({ ok: true, account: created, accounts });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/accounts/:id/select', async (req, res) => {
    try {
      const prevId = configStore.getActiveAccountId();
      const accounts = configStore.setActiveAccount(req.params.id);
      if (prevId !== req.params.id || steamClient.activeAccountId !== req.params.id) {
        confirmationManager.stopPolling();
        steamClient.disconnect();
        autoSeller.clearCachedViews();
        broadcast('inventoryUpdated', null);
      }
      broadcast('accountsUpdated', accounts);
      logger.info('account', `Switched active Steam account to "${configStore.getSafeAccountInfo().label}".`);

      if (req.body?.autoConnect !== false && !configStore.getConfig().general.demoMode) {
        const secrets = configStore.getSecrets(req.params.id);
        if (secrets.refreshToken || (secrets.username && secrets.password)) {
          steamClient.connect({ accountId: req.params.id }).catch((err) => {
            logger.warn('steam', `Could not connect switched account: ${err.message}`);
          });
        }
      }
      res.json({ ok: true, account: configStore.getSafeAccountInfo(), accounts, steam: steamClient.getStatus() });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/accounts/:id', (req, res) => {
    try {
      const updated = configStore.updateAccount(req.params.id, req.body || {});
      const accounts = configStore.getAllSafeAccounts();
      broadcast('accountsUpdated', accounts);
      logger.info('account', `Updated credentials for "${updated.label}".`);
      res.json({ ok: true, account: updated, accounts });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.delete('/api/accounts/:id', (req, res) => {
    try {
      const wasActive = configStore.getActiveAccountId() === req.params.id;
      const accounts = configStore.deleteAccount(req.params.id);
      pricingEngine.deleteAccountCache(req.params.id);
      if (wasActive) {
        confirmationManager.stopPolling();
        steamClient.disconnect();
        autoSeller.clearCachedViews();
        broadcast('inventoryUpdated', null);
      }
      broadcast('accountsUpdated', accounts);
      logger.warn('account', 'Removed Steam account from local encrypted vault.');
      res.json({ ok: true, account: configStore.getSafeAccountInfo(), accounts });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/account/credentials', (req, res) => {
    try {
      const accountId = req.body?.accountId || null;
      const safe = configStore.updateSecrets(req.body || {}, accountId);
      const accounts = configStore.getAllSafeAccounts();
      broadcast('accountsUpdated', accounts);
      logger.info('account', `Saved encrypted Steam credentials locally for "${safe.label}".`);
      res.json({ ok: true, account: safe, accounts });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/account/mafile', (req, res) => {
    try {
      const safe = configStore.importMaFile(req.body?.maFile ?? req.body, {
        accountId: req.body?.accountId || null,
        createNew: Boolean(req.body?.createNew),
        label: req.body?.label || '',
      });
      const accounts = configStore.getAllSafeAccounts();
      broadcast('accountsUpdated', accounts);
      logger.success('account', `Imported Steam Guard .maFile for "${safe.label}" (encrypted locally).`);
      res.json({ ok: true, account: safe, accounts });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.delete('/api/account/secrets', (_req, res) => {
    steamClient.disconnect();
    confirmationManager.stopPolling();
    autoSeller.clearCachedViews();
    pricingEngine.clearCache('__all__');
    const accounts = configStore.clearSecrets();
    broadcast('accountsUpdated', accounts);
    broadcast('inventoryUpdated', null);
    logger.warn('account', 'Cleared all locally stored Steam accounts and secrets.');
    res.json({ ok: true, account: configStore.getSafeAccountInfo(), accounts });
  });

  // --- Steam Connection & Wallet ---
  app.post('/api/steam/connect', async (req, res) => {
    try {
      await steamClient.connect({ manualAuthCode: req.body?.authCode || null });
      res.json({ ok: true, steam: steamClient.getStatus() });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message, steam: steamClient.getStatus() });
    }
  });

  app.post('/api/steam/guard-code', (req, res) => {
    try {
      steamClient.submitGuardCode(req.body?.code || '');
      res.json({ ok: true, steam: steamClient.getStatus() });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/steam/disconnect', (_req, res) => {
    confirmationManager.stopPolling();
    steamClient.disconnect();
    res.json({ ok: true, steam: steamClient.getStatus() });
  });

  app.post('/api/steam/refresh-wallet', async (_req, res) => {
    try {
      const steam = await steamClient.refreshWalletInfo();
      res.json({ ok: true, steam, config: configStore.getConfig() });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/steam/auth-code', (_req, res) => {
    const code = steamClient.generateCurrentAuthCode();
    if (!code) {
      return res.status(404).json({ ok: false, error: 'No shared_secret configured.' });
    }
    res.json({ ok: true, ...code });
  });

  // --- Scanning & Selling ---
  app.post('/api/scan', async (req, res) => {
    try {
      const pluginIds = Array.isArray(req.body?.pluginIds) ? req.body.pluginIds : null;
      const result = await autoSeller.scanInventory(pluginIds);
      res.json({ ok: true, scan: result });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/sell', async (req, res) => {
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
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/sell/stop', (_req, res) => {
    autoSeller.stopSelling();
    res.json({ ok: true });
  });

  // --- Full Inventory Explorer & Price History Graphs ---
  app.post('/api/inventory/load', async (req, res) => {
    try {
      const pluginIds = Array.isArray(req.body?.pluginIds) ? req.body.pluginIds : null;
      const inventory = await autoSeller.loadFullInventory(pluginIds);
      res.json({ ok: true, inventory });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/inventory/fetch-prices', async (req, res) => {
    try {
      const items = Array.isArray(req.body?.items) ? req.body.items : null;
      const summary = await autoSeller.fetchPricesForInventory(items);
      res.json({ ok: true, summary, inventory: autoSeller.lastFullInventory });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/inventory/fetch-prices/stop', (_req, res) => {
    autoSeller.stopPriceFetch();
    res.json({ ok: true });
  });

  app.post('/api/inventory/sell', async (req, res) => {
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
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/market/history', async (req, res) => {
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
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  // --- Confirmations (Safety Cap Queue) ---
  app.post('/api/confirmations/check', async (_req, res) => {
    try {
      const state = await confirmationManager.checkAndProcess();
      res.json({ ok: true, confirmations: state, history: configStore.getHistory() });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/confirmations/:id/respond', async (req, res) => {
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
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  // --- History ---
  app.get('/api/history', (_req, res) => {
    res.json({ ok: true, history: configStore.getHistory() });
  });

  app.delete('/api/history', (_req, res) => {
    const history = configStore.clearHistory();
    logger.info('history', 'Cleared listing and confirmation history.');
    res.json({ ok: true, history });
  });

  // --- Timed Sell Jobs (auto-start at warmup time, sell N items, auto-shutdown) ---
  app.get('/api/timed-sells', (_req, res) => {
    res.json({ ok: true, timedSells: timedSellManager.getState() });
  });

  app.post('/api/timed-sells', async (req, res) => {
    try {
      const saved = configStore.upsertTimedSell(req.body || {});
      await timedSellManager.syncWindowsTask(saved);
      const updatedCfg = configStore.getConfig();
      broadcast('configUpdated', updatedCfg);
      res.json({ ok: true, job: saved, config: updatedCfg, timedSells: timedSellManager.getState() });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.get('/api/plugins/:id/items', async (req, res) => {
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
      res.json({ ok: true, items });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.delete('/api/timed-sells/:id', async (req, res) => {
    try {
      await timedSellManager.deleteWindowsTask(req.params.id);
      configStore.deleteTimedSell(req.params.id);
      res.json({ ok: true, timedSells: timedSellManager.getState() });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/timed-sells/:id/run-now', (req, res) => {
    const job = configStore.getTimedSellById(req.params.id);
    if (!job) return res.status(404).json({ ok: false, error: 'Timed sell job not found.' });
    if (timedSellManager.activeRun) {
      return res.status(400).json({ ok: false, error: 'Another timed sell job is already running.' });
    }
    // Kick off asynchronously and stream live progress via SSE
    timedSellManager
      .executeJob(job.id, { launchedForJob: false, skipWarmupWait: true })
      .catch(() => {});
    res.json({ ok: true, timedSells: timedSellManager.getState() });
  });

  app.post('/api/timed-sells/cancel', (_req, res) => {
    timedSellManager.cancelActiveRun();
    res.json({ ok: true, timedSells: timedSellManager.getState() });
  });

  // --- Updates (manual button + automatic only on Steam interface errors) ---
  app.get('/api/updates/status', (_req, res) => {
    res.json({ ok: true, update: updater.getState() });
  });

  app.post('/api/updates/check', async (_req, res) => {
    try {
      const update = await updater.checkForUpdates({ triggerReason: 'manual' });
      res.json({ ok: true, update });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message, update: updater.getState() });
    }
  });

  app.post('/api/updates/apply', async (_req, res) => {
    try {
      const update = await updater.applyUpdate();
      res.json({ ok: true, update });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message, update: updater.getState() });
    }
  });

  app.post('/api/updates/restart', (_req, res) => {
    res.json({ ok: true, message: 'Restarting server...' });
    logger.info('updater', 'Restarting server to load updated files...');
    setTimeout(() => {
      pricingEngine.flushToDisk();
      steamClient.disconnect();
      process.exit(42);
    }, 350);
  });

  process.on('SIGINT', () => {
    pricingEngine.flushToDisk();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    pricingEngine.flushToDisk();
    process.exit(0);
  });

  app.post('/api/system/shutdown', (_req, res) => {
    res.json({ ok: true, message: 'Shutting down Steam Auto-Seller...' });
    performCleanShutdown('Shutdown requested from dashboard');
  });

  // Fallback to Dashboard SPA
  app.get('*', (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });

  app.listen(PORT, HOST, () => {
    logger.success('server', `Steam Auto-Seller Dashboard running at http://${HOST}:${PORT}`);
    logger.info(
      'server',
      `Mode: ${configStore.getConfig().general.dryRun ? 'DRY-RUN (Preview)' : 'LIVE SELLING'} | Currency: ${
        configStore.getConfig().general.currencyCode
      } | Safety Cap: ${configStore.getConfig().general.currencySymbol}${Number(
        configStore.getConfig().confirmation.autoConfirmMaxUsd
      ).toFixed(2)}`
    );

    if (startupJobId) {
      logger.info('timed-sell', `Server auto-started by Windows Task Scheduler for job "${startupJobId}"...`);
      timedSellManager
        .executeJob(startupJobId, { launchedForJob: true, skipWarmupWait: false })
        .catch((err) => logger.error('timed-sell', `Startup timed job failed: ${err.message}`));
      return;
    }

    // Start in-process timed-sell ticker & ensure Windows scheduled tasks are synced
    timedSellManager.startTicker();
    timedSellManager.syncAllWindowsTasks().catch(() => {});

    // Auto-reconnect active account on startup when a saved Steam session or 2FA secrets exist
    const saved = configStore.getSecrets();
    const canAutoReconnect =
      Boolean(saved.refreshToken) ||
      Boolean(saved.username && saved.password && saved.sharedSecret);
    if (canAutoReconnect && !configStore.getConfig().general.demoMode) {
      logger.info('steam', `Saved Steam session found for "${saved.label || saved.username}" — reconnecting automatically...`);
      steamClient.connect({ accountId: saved.id }).catch((err) => {
        logger.warn('steam', `Auto-reconnect did not complete: ${err.message}`);
      });
    }
  });
}

// Allow importing pure security helpers in unit tests without starting the server
const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (isDirectRun) {
  bootstrap().catch((err) => {
    console.error('Fatal startup error:', err);
    process.exit(1);
  });
}
