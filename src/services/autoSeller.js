import { EventEmitter } from 'node:events';
import { computeTargetListingPrice } from './pricingEngine.js';
import { logger } from './logger.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export class AutoSellerService extends EventEmitter {
  constructor({ steamClient, pricingEngine, confirmationManager, pluginManager, configStore }) {
    super();
    this.steamClient = steamClient;
    this.pricingEngine = pricingEngine;
    this.confirmationManager = confirmationManager;
    this.pluginManager = pluginManager;
    this.configStore = configStore;

    this.isScanning = false;
    this.isSelling = false;
    this.stopRequested = false;
    this.lastScanResult = null;
    this.scheduleTimer = null;
    this.nextScheduledRunAt = null;
  }

  getStatus() {
    const config = this.configStore.getConfig();
    return {
      isScanning: this.isScanning,
      isSelling: this.isSelling,
      dryRun: config.general.dryRun,
      demoMode: config.general.demoMode,
      autoScheduleEnabled: config.general.autoScheduleEnabled,
      scheduleIntervalMinutes: config.general.scheduleIntervalMinutes,
      nextScheduledRunAt: this.nextScheduledRunAt,
      lastScanAt: this.lastScanResult?.scannedAt || null,
    };
  }

  syncSchedule() {
    const { autoScheduleEnabled, scheduleIntervalMinutes } = this.configStore.getConfig().general;
    if (this.scheduleTimer) {
      clearInterval(this.scheduleTimer);
      this.scheduleTimer = null;
      this.nextScheduledRunAt = null;
    }

    if (autoScheduleEnabled) {
      const intervalMs = Math.max(5, Number(scheduleIntervalMinutes || 30)) * 60 * 1000;
      this.nextScheduledRunAt = new Date(Date.now() + intervalMs).toISOString();
      this.scheduleTimer = setInterval(async () => {
        this.nextScheduledRunAt = new Date(Date.now() + intervalMs).toISOString();
        try {
          logger.info('scheduler', 'Running scheduled inventory scan & auto-sell...');
          const scan = await this.scanInventory();
          if (scan.matched.length > 0) {
            await this.sellItems(scan.matched);
          } else {
            logger.info('scheduler', 'Scheduled scan found 0 matching items.');
          }
        } catch (err) {
          logger.error('scheduler', `Scheduled run failed: ${err.message}`);
        }
      }, intervalMs);
      logger.info('scheduler', `Auto-schedule enabled: runs every ${scheduleIntervalMinutes} minutes.`);
    } else {
      logger.info('scheduler', 'Auto-schedule disabled.');
    }
    this.emit('status', this.getStatus());
  }

  stopSelling() {
    if (this.isSelling) {
      this.stopRequested = true;
      logger.warn('seller', 'Stop requested — finishing current item then halting.');
    }
  }

  /**
   * Scan selected (or all enabled) game inventories, evaluate plugin criteria,
   * fetch market pricing, and calculate safety-cap outcomes.
   */
  async scanInventory(requestedPluginIds = null) {
    if (this.isScanning) {
      throw new Error('An inventory scan is already in progress.');
    }

    this.isScanning = true;
    this.emit('status', this.getStatus());

    try {
      const config = this.configStore.getConfig();
      const allPlugins = this.pluginManager.getAll();
      const targetPlugins = allPlugins.filter((p) => {
        if (Array.isArray(requestedPluginIds) && requestedPluginIds.length > 0) {
          return requestedPluginIds.includes(p.id);
        }
        return config.plugins[p.id]?.enabled !== false;
      });

      if (targetPlugins.length === 0) {
        throw new Error('No game plugins enabled. Enable at least one plugin in the Game Plugins tab.');
      }

      const matched = [];
      const skipped = [];
      const errors = [];
      const confirmCap = Number(config.confirmation.autoConfirmMaxUsd ?? 1.0);
      const autoConfirmEnabled = Boolean(config.confirmation.autoConfirmEnabled);

      logger.info(
        'scanner',
        `Scanning ${targetPlugins.map((p) => p.shortName).join(', ')} (${
          config.general.demoMode ? 'DEMO inventory' : 'Live Steam inventory'
        })...`
      );

      for (const plugin of targetPlugins) {
        const pluginConfig = config.plugins[plugin.id] || plugin.defaultConfig;
        let rawItems = [];

        try {
          if (config.general.demoMode) {
            rawItems = typeof plugin.getDemoInventory === 'function' ? plugin.getDemoInventory() : [];
          } else {
            rawItems = await this.steamClient.getInventory(plugin.appId, plugin.contextId);
          }
        } catch (err) {
          const msg = `${plugin.name}: ${err.message}`;
          errors.push(msg);
          logger.error('scanner', `Failed to load inventory for ${plugin.name}: ${err.message}`);
          continue;
        }

        // Parse items & compute duplicate counts per marketHashName
        const parsedItems = rawItems.map((raw) => plugin.parseItem(raw));
        const copyTotals = new Map();
        for (const item of parsedItems) {
          copyTotals.set(item.marketHashName, (copyTotals.get(item.marketHashName) || 0) + 1);
        }
        const copySeen = new Map();

        const candidates = [];
        for (const item of parsedItems) {
          const idx = copySeen.get(item.marketHashName) || 0;
          copySeen.set(item.marketHashName, idx + 1);
          const totalCopies = copyTotals.get(item.marketHashName) || 1;

          const evalResult = plugin.matchesCriteria(item, pluginConfig, {
            copyIndexFromZero: idx,
            totalCopies,
          });

          const baseRecord = {
            ...item,
            pluginId: plugin.id,
            gameName: plugin.name,
            gameShortName: plugin.shortName || plugin.name,
            gameIcon: plugin.icon || 'APP',
            copyIndex: idx + 1,
            totalCopies,
            reasons: evalResult.reasons || [],
          };

          if (evalResult.matched) {
            candidates.push(baseRecord);
          } else {
            skipped.push(baseRecord);
          }
        }

        // Fetch pricing for matched candidates (PricingEngine deduplicates & caches per unique marketHashName!)
        const strategy = pluginConfig.pricingStrategy || config.pricing.defaultStrategy || 'week_max';
        const needHistory = strategy.startsWith('week_');
        const needOverview = strategy.startsWith('lowest_') || !needHistory;
        const maxAutoSellUsd = Number(
          pluginConfig.maxAutoSellPriceUsd ?? config.pricing.maxAutoSellPriceUsd ?? 15.0
        );
        const minBuyerUsd = Number(
          pluginConfig.minBuyerPriceUsd ?? config.pricing.minBuyerPriceUsd ?? 0.03
        );

        for (const candidate of candidates) {
          const marketData = await this.pricingEngine.getMarketData(
            plugin.appId,
            candidate.marketHashName,
            {
              needHistory,
              needOverview,
              demoPriceHint: candidate.demoPriceHint,
            }
          );

          const pricing = computeTargetListingPrice(
            marketData,
            {
              strategy,
              lookbackDays: pluginConfig.lookbackDays ?? config.pricing.lookbackDays ?? 7,
              trimOutliers: pluginConfig.trimOutliers ?? config.pricing.trimOutliers ?? false,
              undercutCents: config.pricing.undercutCents ?? 1,
              minBuyerPriceUsd: minBuyerUsd,
            },
            plugin.publisherFeeRate ?? 0.10
          );

          if (!pricing) {
            skipped.push({
              ...candidate,
              reasons: ['Skipped: Could not fetch Steam Market price'],
            });
            continue;
          }

          if (pricing.buyerPaysUsd > maxAutoSellUsd) {
            skipped.push({
              ...candidate,
              pricing,
              reasons: [
                `Price guard: $${pricing.buyerPaysUsd.toFixed(2)} exceeds plugin max auto-sell cap ($${maxAutoSellUsd.toFixed(
                  2
                )})`,
              ],
            });
            continue;
          }

          const willAutoConfirm = autoConfirmEnabled && pricing.buyerPaysUsd <= confirmCap;
          matched.push({
            ...candidate,
            pricing,
            confirmationPlan: willAutoConfirm
              ? {
                  mode: 'auto_confirm',
                  label: `Auto-Confirm (≤ $${confirmCap.toFixed(2)})`,
                }
              : {
                  mode: 'hold_for_review',
                  label: autoConfirmEnabled
                    ? `Hold for Review (> $${confirmCap.toFixed(2)} cap)`
                    : 'Manual Confirm (Auto-confirm OFF)',
                },
          });
        }
      }

      const totalBuyerUsd = Number(
        matched.reduce((sum, item) => sum + (item.pricing?.buyerPaysUsd || 0), 0).toFixed(2)
      );
      const totalSellerUsd = Number(
        matched.reduce((sum, item) => sum + (item.pricing?.sellerReceivesUsd || 0), 0).toFixed(2)
      );

      this.lastScanResult = {
        scannedAt: new Date().toISOString(),
        demoMode: config.general.demoMode,
        dryRun: config.general.dryRun,
        matched,
        skipped,
        errors,
        summary: {
          matchedCount: matched.length,
          skippedCount: skipped.length,
          autoConfirmCount: matched.filter((m) => m.confirmationPlan.mode === 'auto_confirm').length,
          heldCount: matched.filter((m) => m.confirmationPlan.mode === 'hold_for_review').length,
          totalBuyerUsd,
          totalSellerUsd,
        },
      };

      logger.success(
        'scanner',
        `Scan complete: ${matched.length} matched ($${totalSellerUsd.toFixed(
          2
        )} net), ${skipped.length} skipped.`
      );

      this.emit('scanComplete', this.lastScanResult);
      return this.lastScanResult;
    } finally {
      this.isScanning = false;
      this.emit('status', this.getStatus());
    }
  }

  /**
   * List matched items on Steam Market (or simulate in Dry-Run / Demo Mode).
   */
  async sellItems(items) {
    if (this.isSelling) {
      throw new Error('A selling batch is already running.');
    }
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('No items provided to sell.');
    }

    const config = this.configStore.getConfig();
    const dryRun = Boolean(config.general.dryRun);
    const demoMode = Boolean(config.general.demoMode);
    const maxPerRun = Math.max(1, Number(config.general.maxListingsPerRun || 25));
    const delayMs = Math.max(500, Number(config.general.listingDelayMs || 2500));

    if (!dryRun && !demoMode && !this.steamClient.isLoggedIn()) {
      throw new Error('Cannot run Live Selling while disconnected from Steam.');
    }

    const batch = items.slice(0, maxPerRun);
    this.isSelling = true;
    this.stopRequested = false;
    this.emit('status', this.getStatus());

    const results = [];
    logger.info(
      'seller',
      `Starting ${dryRun ? 'DRY-RUN simulation' : demoMode ? 'DEMO sell' : 'LIVE Steam Market sell'} for ${
        batch.length
      } item(s)...`
    );

    try {
      for (let i = 0; i < batch.length; i++) {
        if (this.stopRequested) {
          logger.warn('seller', `Stopped batch early after ${i} item(s).`);
          break;
        }

        const item = batch[i];
        const pricing = item.pricing;
        if (!pricing || !pricing.sellerReceivesCents) {
          results.push({ assetId: item.assetId, name: item.marketHashName, status: 'error', error: 'Missing pricing' });
          continue;
        }

        if (dryRun) {
          const rec = this.configStore.recordListing({
            dryRun: true,
            demo: demoMode,
            pluginId: item.pluginId,
            gameName: item.gameName,
            assetId: item.assetId,
            marketHashName: item.marketHashName,
            strategy: pricing.strategy,
            basisLabel: pricing.basisLabel,
            buyerPaysUsd: pricing.buyerPaysUsd,
            sellerReceivesUsd: pricing.sellerReceivesUsd,
            confirmationPlan: item.confirmationPlan?.mode,
            status: 'simulated',
          });
          results.push(rec);
          logger.info(
            'seller',
            `[DRY-RUN] Would list "${item.marketHashName}" for $${pricing.buyerPaysUsd.toFixed(
              2
            )} (you receive $${pricing.sellerReceivesUsd.toFixed(2)}) — ${item.confirmationPlan?.label}`
          );
          continue;
        }

        if (demoMode) {
          const confOutcome = this.confirmationManager.addDemoConfirmation({
            itemName: item.marketHashName,
            buyerPaysUsd: pricing.buyerPaysUsd,
            sellerReceivesUsd: pricing.sellerReceivesUsd,
            gameName: item.gameName,
          });
          const rec = this.configStore.recordListing({
            dryRun: false,
            demo: true,
            pluginId: item.pluginId,
            gameName: item.gameName,
            assetId: item.assetId,
            marketHashName: item.marketHashName,
            strategy: pricing.strategy,
            basisLabel: pricing.basisLabel,
            buyerPaysUsd: pricing.buyerPaysUsd,
            sellerReceivesUsd: pricing.sellerReceivesUsd,
            status: confOutcome.action === 'auto_confirmed' ? 'listed' : 'pending_confirmation',
          });
          results.push(rec);
          await sleep(250);
          continue;
        }

        // LIVE Steam Market listing
        try {
          const sellRes = await this.steamClient.sellMarketItem({
            appId: item.appId,
            contextId: item.contextId,
            assetId: item.assetId,
            amount: 1,
            sellerReceivesCents: pricing.sellerReceivesCents,
          });

          this.confirmationManager.registerExpectedListing({
            marketHashName: item.marketHashName,
            assetId: item.assetId,
            buyerPaysUsd: pricing.buyerPaysUsd,
            sellerReceivesUsd: pricing.sellerReceivesUsd,
            gameName: item.gameName,
          });

          const status = sellRes.requiresConfirmation ? 'pending_confirmation' : 'listed';
          const rec = this.configStore.recordListing({
            dryRun: false,
            demo: false,
            pluginId: item.pluginId,
            gameName: item.gameName,
            assetId: item.assetId,
            marketHashName: item.marketHashName,
            strategy: pricing.strategy,
            basisLabel: pricing.basisLabel,
            buyerPaysUsd: pricing.buyerPaysUsd,
            sellerReceivesUsd: pricing.sellerReceivesUsd,
            requiresConfirmation: sellRes.requiresConfirmation,
            status,
          });
          results.push(rec);
          logger.success(
            'seller',
            `Listed "${item.marketHashName}" for $${pricing.buyerPaysUsd.toFixed(
              2
            )} (net $${pricing.sellerReceivesUsd.toFixed(2)})${
              sellRes.requiresConfirmation ? ' — awaiting mobile confirmation' : ''
            }`
          );
        } catch (err) {
          const rec = this.configStore.recordListing({
            dryRun: false,
            demo: false,
            pluginId: item.pluginId,
            gameName: item.gameName,
            assetId: item.assetId,
            marketHashName: item.marketHashName,
            buyerPaysUsd: pricing.buyerPaysUsd,
            sellerReceivesUsd: pricing.sellerReceivesUsd,
            status: 'error',
            error: err.message,
          });
          results.push(rec);
          logger.error('seller', `Failed to list "${item.marketHashName}": ${err.message}`);
        }

        if (i < batch.length - 1 && !this.stopRequested) {
          await sleep(delayMs);
        }
      }

      // Immediately trigger a confirmation check pass if we listed live items
      if (!dryRun && !demoMode && results.some((r) => r.status === 'pending_confirmation')) {
        logger.info('confirm', 'Triggering confirmation check for newly submitted listings...');
        await sleep(1500);
        await this.confirmationManager.checkAndProcess().catch(() => {});
      }

      return {
        dryRun,
        demoMode,
        processedCount: results.length,
        results,
      };
    } finally {
      this.isSelling = false;
      this.stopRequested = false;
      this.emit('status', this.getStatus());
    }
  }
}
