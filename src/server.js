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

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '../public');
const PORT = Number(process.env.PORT || 3456);
const HOST = process.env.HOST || '127.0.0.1';

async function bootstrap() {
  await pluginManager.loadAll(configStore);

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

  steamClient.on('webSessionReady', () => {
    const secrets = configStore.getSecrets();
    if (secrets.identitySecret) {
      confirmationManager.startPolling();
      confirmationManager.checkAndProcess().catch(() => {});
    }
  });

  // Start scheduler if previously enabled
  if (configStore.getConfig().general.autoScheduleEnabled) {
    autoSeller.syncSchedule();
  }

  const app = express();
  app.use(express.json({ limit: '2mb' }));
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
  autoSeller.on('status', (st) => broadcast('sellerStatus', st));
  confirmationManager.on('updated', (st) => broadcast('confirmations', st));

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
      config: configStore.getConfig(),
      account: configStore.getSafeAccountInfo(),
      steam: steamClient.getStatus(),
      seller: autoSeller.getStatus(),
      confirmations: confirmationManager.getState(),
      plugins: pluginManager.getMetadataList(configStore),
      lastScan: autoSeller.lastScanResult,
      history: configStore.getHistory(),
      logs: logger.getRecent(120),
    });
  });

  // --- Config Updates ---
  app.post('/api/config', (req, res) => {
    try {
      const updated = configStore.updateConfig(req.body || {});
      autoSeller.syncSchedule();
      pricingEngine.clearCache();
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

  // --- Account & .maFile Setup ---
  app.post('/api/account/credentials', (req, res) => {
    try {
      const safe = configStore.updateSecrets(req.body || {});
      logger.info('account', 'Saved Steam credentials locally in data/secrets.json.');
      res.json({ ok: true, account: safe });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.post('/api/account/mafile', (req, res) => {
    try {
      const safe = configStore.importMaFile(req.body?.maFile ?? req.body);
      logger.success('account', 'Imported Steam Guard .maFile secrets successfully!');
      res.json({ ok: true, account: safe });
    } catch (err) {
      res.status(400).json({ ok: false, error: err.message });
    }
  });

  app.delete('/api/account/secrets', (_req, res) => {
    steamClient.disconnect();
    confirmationManager.stopPolling();
    const safe = configStore.clearSecrets();
    logger.warn('account', 'Cleared all locally stored Steam credentials and secrets.');
    res.json({ ok: true, account: safe });
  });

  // --- Steam Connection ---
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

  // Fallback to Dashboard SPA
  app.get('*', (_req, res) => {
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'));
  });

  app.listen(PORT, HOST, () => {
    logger.success('server', `Steam Auto-Seller Dashboard running at http://${HOST}:${PORT}`);
    logger.info(
      'server',
      `Mode: ${configStore.getConfig().general.dryRun ? 'DRY-RUN (Safe Preview)' : 'LIVE SELLING'} | Safety Cap: $${Number(
        configStore.getConfig().confirmation.autoConfirmMaxUsd
      ).toFixed(2)}`
    );
  });
}

bootstrap().catch((err) => {
  console.error('Fatal startup error:', err);
  process.exit(1);
});
