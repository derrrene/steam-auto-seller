import { EventEmitter } from 'node:events';
import { computeTargetListingPrice } from './pricingEngine.js';
import { formatCurrencyAmount, getCurrencyInfo } from '../utils/currencies.js';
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
    this.isFetchingPrices = false;
    this.stopRequested = false;
    this.stopPriceFetchRequested = false;
    this.lastScanResult = null;
    this.lastFullInventory = null;
    this.scheduleTimer = null;
    this.nextScheduledRunAt = null;
  }

  getStatus() {
    const config = this.configStore.getConfig();
    return {
      isScanning: this.isScanning,
      isSelling: this.isSelling,
      isFetchingPrices: this.isFetchingPrices,
      dryRun: config.general.dryRun,
      demoMode: config.general.demoMode,
      autoScheduleEnabled: config.general.autoScheduleEnabled,
      scheduleIntervalMinutes: config.general.scheduleIntervalMinutes,
      nextScheduledRunAt: this.nextScheduledRunAt,
      lastScanAt: this.lastScanResult?.scannedAt || null,
      lastInventoryLoadedAt: this.lastFullInventory?.loadedAt || null,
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

  stopPriceFetch() {
    if (this.isFetchingPrices) {
      this.stopPriceFetchRequested = true;
      logger.warn('pricing', 'Stop requested — halting batch price lookup.');
    }
  }

  clearCachedViews() {
    this.lastScanResult = null;
    this.lastFullInventory = null;
  }

  /**
   * Load ALL items across all (or requested) game plugins so the user can preview
   * their entire inventory, inspect cached prices, and view price history graphs.
   */
  async loadFullInventory(requestedPluginIds = null) {
    const config = this.configStore.getConfig();
    if (!config.general.demoMode && !this.steamClient.isLoggedIn()) {
      throw new Error('Not connected to Steam. Connect your Steam account first or turn on Demo Inventory.');
    }

    const allPlugins = this.pluginManager.getAll();
    const enabledPlugins = allPlugins.filter((p) => config.plugins[p.id]?.enabled !== false);
    const targetPlugins = allPlugins.filter((p) => {
      if (Array.isArray(requestedPluginIds) && requestedPluginIds.length > 0) {
        return requestedPluginIds.includes(p.id);
      }
      return enabledPlugins.length > 0 ? config.plugins[p.id]?.enabled !== false : true;
    });

    const items = [];
    const errors = [];

    logger.info(
      'scanner',
      `Loading full inventory for ${targetPlugins.map((p) => p.shortName).join(', ')} (${
        config.general.demoMode ? 'Demo' : 'Steam'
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
        errors.push(`${plugin.name}: ${err.message}`);
        logger.error('scanner', `Failed to load inventory for ${plugin.name}: ${err.message}`);
        continue;
      }

      const parsedItems = rawItems.map((raw) => plugin.parseItem(raw));
      const copyTotals = new Map();
      for (const item of parsedItems) {
        copyTotals.set(item.marketHashName, (copyTotals.get(item.marketHashName) || 0) + 1);
      }
      const copySeen = new Map();
      const lookbackDays = pluginConfig.lookbackDays ?? config.pricing.lookbackDays ?? 7;
      const strategy = pluginConfig.pricingStrategy || config.pricing.defaultStrategy || 'week_max';

      for (const item of parsedItems) {
        const idx = copySeen.get(item.marketHashName) || 0;
        copySeen.set(item.marketHashName, idx + 1);
        const totalCopies = copyTotals.get(item.marketHashName) || 1;

        const evalResult = plugin.matchesCriteria(item, pluginConfig, {
          copyIndexFromZero: idx,
          totalCopies,
        });

        const cached = this.pricingEngine.getCachedSummary(plugin.appId, item.marketHashName, lookbackDays);

        const pricing = cached
          ? computeTargetListingPrice(
              cached,
              {
                strategy,
                lookbackDays,
                trimOutliers: pluginConfig.trimOutliers ?? config.pricing.trimOutliers ?? false,
                undercutCents: config.pricing.undercutCents ?? 1,
                minBuyerPriceUsd: pluginConfig.minBuyerPriceUsd ?? config.pricing.minBuyerPriceUsd ?? 0.03,
              },
              plugin.publisherFeeRate ?? 0.10
            )
          : null;

        items.push({
          ...item,
          pluginId: plugin.id,
          gameName: plugin.name,
          gameShortName: plugin.shortName || plugin.name,
          gameIcon: plugin.icon || 'APP',
          publisherFeeRate: plugin.publisherFeeRate ?? 0.10,
          copyIndex: idx + 1,
          totalCopies,
          ruleMatched: Boolean(evalResult.matched),
          ruleReasons: evalResult.reasons || [],
          marketSummary: cached,
          pricing,
        });
      }
    }

    const uniqueKeys = new Set(items.map((i) => `${i.appId}:${i.marketHashName}`));
    const pricedUnique = new Set(
      items.filter((i) => i.pricing || i.marketSummary).map((i) => `${i.appId}:${i.marketHashName}`)
    );

    this.lastFullInventory = {
      loadedAt: new Date().toISOString(),
      demoMode: config.general.demoMode,
      items,
      errors,
      summary: {
        totalItems: items.length,
        uniqueItems: uniqueKeys.size,
        marketableCount: items.filter((i) => i.marketable).length,
        pricedUniqueCount: pricedUnique.size,
        matchedRuleCount: items.filter((i) => i.ruleMatched).length,
      },
    };

    logger.success(
      'scanner',
      `Loaded ${items.length} inventory item(s) (${uniqueKeys.size} unique) across ${targetPlugins.length} game(s).`
    );
    return this.lastFullInventory;
  }

  /**
   * Batch-fetch Steam market prices & 7d/full history for a list of unique items,
   * emitting live SSE progress events so the Inventory Explorer updates row by row.
   */
  async fetchPricesForInventory(requestedItems = null) {
    if (this.isFetchingPrices) {
      throw new Error('A batch price lookup is already running.');
    }

    const sourceItems =
      Array.isArray(requestedItems) && requestedItems.length > 0
        ? requestedItems
        : this.lastFullInventory?.items || [];

    // Deduplicate by appId:marketHashName so copies only fetch once
    const uniqueMap = new Map();
    for (const item of sourceItems) {
      if (!item?.marketHashName) continue;
      const key = `${item.appId}:${item.marketHashName}`;
      if (!uniqueMap.has(key)) {
        uniqueMap.set(key, item);
      }
    }

    const queue = Array.from(uniqueMap.values());
    if (queue.length === 0) {
      return { total: 0, completed: 0, stopped: false };
    }

    this.isFetchingPrices = true;
    this.stopPriceFetchRequested = false;
    this.emit('status', this.getStatus());

    const config = this.configStore.getConfig();
    let completed = 0;

    logger.info('pricing', `Fetching prices and history for ${queue.length} unique item(s)...`);

    try {
      for (const item of queue) {
        if (this.stopPriceFetchRequested) {
          logger.warn('pricing', `Stopped price lookup after ${completed}/${queue.length} item(s).`);
          break;
        }

        const plugin = this.pluginManager.get(item.pluginId);
        const pluginConfig = (plugin && config.plugins[plugin.id]) || plugin?.defaultConfig || {};
        const lookbackDays = pluginConfig.lookbackDays ?? config.pricing.lookbackDays ?? 7;
        const strategy = pluginConfig.pricingStrategy || config.pricing.defaultStrategy || 'week_max';
        const feeRate = plugin?.publisherFeeRate ?? item.publisherFeeRate ?? 0.10;

        const marketData = await this.pricingEngine.getMarketData(item.appId, item.marketHashName, {
          needHistory: true,
          needOverview: true,
          demoPriceHint: item.demoPriceHint || null,
          lookbackDays,
        });

        const marketSummary = {
          history: marketData.history,
          overview: marketData.overview,
          hasFullHistory: marketData.hasFullHistory,
          fetchedAt: marketData.fetchedAt,
        };

        const pricing = computeTargetListingPrice(
          marketData,
          {
            strategy,
            lookbackDays,
            trimOutliers: pluginConfig.trimOutliers ?? config.pricing.trimOutliers ?? false,
            undercutCents: config.pricing.undercutCents ?? 1,
            minBuyerPriceUsd: pluginConfig.minBuyerPriceUsd ?? config.pricing.minBuyerPriceUsd ?? 0.03,
          },
          feeRate
        );

        // Update all copies in lastFullInventory
        if (this.lastFullInventory?.items) {
          for (const invItem of this.lastFullInventory.items) {
            if (
              Number(invItem.appId) === Number(item.appId) &&
              invItem.marketHashName === item.marketHashName
            ) {
              invItem.marketSummary = marketSummary;
              invItem.pricing = pricing;
            }
          }
          const pricedUnique = new Set(
            this.lastFullInventory.items
              .filter((i) => i.pricing || i.marketSummary)
              .map((i) => `${i.appId}:${i.marketHashName}`)
          );
          this.lastFullInventory.summary.pricedUniqueCount = pricedUnique.size;
        }

        completed += 1;
        this.emit('priceProgress', {
          current: completed,
          total: queue.length,
          appId: Number(item.appId),
          marketHashName: item.marketHashName,
          marketSummary,
          pricing,
          done: false,
        });
      }

      const stopped = this.stopPriceFetchRequested;
      this.emit('priceProgress', {
        current: completed,
        total: queue.length,
        done: true,
        stopped,
      });

      logger.success(
        'pricing',
        `Price lookup ${stopped ? 'stopped' : 'finished'}: ${completed}/${queue.length} unique item(s).`
      );
      return { total: queue.length, completed, stopped };
    } finally {
      this.isFetchingPrices = false;
      this.stopPriceFetchRequested = false;
      this.emit('status', this.getStatus());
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
      if (!config.general.demoMode && !this.steamClient.isLoggedIn()) {
        throw new Error('Not connected to Steam. Connect your Steam account first or turn on Demo Inventory.');
      }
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

          const curInfo = getCurrencyInfo(config.general.currency || 1);
          if (pricing.buyerPaysUsd > maxAutoSellUsd) {
            skipped.push({
              ...candidate,
              pricing,
              reasons: [
                `Price guard: ${formatCurrencyAmount(
                  pricing.buyerPaysUsd,
                  curInfo
                )} exceeds plugin max auto-sell cap (${formatCurrencyAmount(maxAutoSellUsd, curInfo)})`,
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
                  label: `Auto-Confirm (<= ${formatCurrencyAmount(confirmCap, curInfo)})`,
                }
              : {
                  mode: 'hold_for_review',
                  label: autoConfirmEnabled
                    ? `Hold for Review (> ${formatCurrencyAmount(confirmCap, curInfo)} cap)`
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
  async sellItems(items, { maxItemsOverride = null } = {}) {
    if (this.isSelling) {
      throw new Error('A selling batch is already running.');
    }
    if (!Array.isArray(items) || items.length === 0) {
      throw new Error('No items provided to sell.');
    }

    const config = this.configStore.getConfig();
    const dryRun = Boolean(config.general.dryRun);
    const demoMode = Boolean(config.general.demoMode);
    const maxPerRun = Math.max(
      1,
      Number(maxItemsOverride ?? config.general.maxListingsPerRun ?? 25)
    );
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
