import { EventEmitter } from 'node:events';
import { computeTargetListingPrice } from './pricingEngine.js';
import { formatCurrencyAmount, getCurrencyInfo } from '../utils/currencies.js';
import { calculateSellerPriceFromBuyer, usdToCents } from '../utils/steamFees.js';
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
    this._inventoryLoadPromise = null;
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
      autoSellEnabled: config.general.autoSellEnabled !== false,
      autoScheduleEnabled: config.general.autoScheduleEnabled,
      scheduleIntervalMinutes: config.general.scheduleIntervalMinutes,
      nextScheduledRunAt: this.nextScheduledRunAt,
      lastScanAt: this.lastScanResult?.scannedAt || null,
      lastInventoryLoadedAt: this.lastFullInventory?.loadedAt || null,
    };
  }

  syncSchedule() {
    const { autoSellEnabled, autoScheduleEnabled, scheduleIntervalMinutes } =
      this.configStore.getConfig().general;
    if (this.scheduleTimer) {
      clearInterval(this.scheduleTimer);
      this.scheduleTimer = null;
      this.nextScheduledRunAt = null;
    }

    if (autoSellEnabled !== false && autoScheduleEnabled) {
      const intervalMs = Math.max(5, Number(scheduleIntervalMinutes || 30)) * 60 * 1000;
      this.nextScheduledRunAt = new Date(Date.now() + intervalMs).toISOString();
      this.scheduleTimer = setInterval(async () => {
        if (this.configStore.getConfig().general.autoSellEnabled === false) return;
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
      logger.info(
        'scheduler',
        autoSellEnabled === false ? 'Auto-schedule paused (Rule Auto-Sell is OFF).' : 'Auto-schedule disabled.'
      );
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

    // Share in-flight default inventory load so simultaneous UI/boot triggers don't hit Steam duplicate-request errors
    if (!requestedPluginIds && this._inventoryLoadPromise) {
      return this._inventoryLoadPromise;
    }

    const promise = this._doLoadFullInventory(requestedPluginIds);
    if (!requestedPluginIds) {
      this._inventoryLoadPromise = promise;
      promise.finally(() => {
        if (this._inventoryLoadPromise === promise) {
          this._inventoryLoadPromise = null;
        }
      });
    }
    return promise;
  }

  async _doLoadFullInventory(requestedPluginIds = null) {
    const config = this.configStore.getConfig();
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
    const loadedAppIds = [];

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
        loadedAppIds.push(plugin.appId);
      } catch (err) {
        errors.push(`${plugin.name}: ${err.message}`);
        logger.error('scanner', `Failed to load inventory for ${plugin.name}: ${err.message}`);
        continue;
      }

      const parsedItems = rawItems.map((raw) => plugin.parseItem(raw));
      const copyTotals = new Map();
      for (const item of parsedItems) {
        const amt = Math.max(1, Number(item.amount || 1));
        copyTotals.set(item.marketHashName, (copyTotals.get(item.marketHashName) || 0) + amt);
      }
      const unitsSeen = new Map();
      const lookbackDays = pluginConfig.lookbackDays ?? config.pricing.lookbackDays ?? 7;
      const strategy = pluginConfig.pricingStrategy || config.pricing.defaultStrategy || 'week_max';

      for (const item of parsedItems) {
        const amt = Math.max(1, Number(item.amount || 1));
        const seenBefore = unitsSeen.get(item.marketHashName) || 0;
        unitsSeen.set(item.marketHashName, seenBefore + amt);
        const totalCopies = copyTotals.get(item.marketHashName) || amt;

        const evalResult = plugin.matchesCriteria(item, pluginConfig, {
          copyIndexFromZero: seenBefore,
          seenUnitsBefore: seenBefore,
          stackAmount: amt,
          totalCopies,
        });

        const sellableAmount = evalResult.matched
          ? Math.min(amt, Math.max(1, Number(evalResult.sellableAmount ?? amt)))
          : 0;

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
          amount: amt,
          sellableAmount,
          pluginId: plugin.id,
          gameName: plugin.name,
          gameShortName: plugin.shortName || plugin.name,
          gameIcon: plugin.icon || 'APP',
          publisherFeeRate: plugin.publisherFeeRate ?? 0.10,
          copyIndex: seenBefore + 1,
          totalCopies,
          ruleMatched: Boolean(evalResult.matched),
          ruleReasons: evalResult.reasons || [],
          marketSummary: cached,
          pricing,
        });
      }
    }

    // If Steam transiently failed for every plugin, keep the previously loaded items instead of wiping the view to 0
    if (
      items.length === 0 &&
      errors.length > 0 &&
      this.lastFullInventory &&
      this.lastFullInventory.demoMode === config.general.demoMode &&
      this.lastFullInventory.items.length > 0
    ) {
      this.lastFullInventory = {
        ...this.lastFullInventory,
        errors,
      };
      return this.lastFullInventory;
    }

    const uniqueKeys = new Set(items.map((i) => `${i.appId}:${i.marketHashName}`));

    // Delete saved price & trend history for items this account no longer owns in cleanly loaded games
    if (!config.general.demoMode && loadedAppIds.length > 0) {
      this.pricingEngine.pruneUnownedItems({
        loadedAppIds,
        ownedKeys: uniqueKeys,
      });
    }

    const pricedUnique = new Set(
      items.filter((i) => i.pricing || i.marketSummary).map((i) => `${i.appId}:${i.marketHashName}`)
    );
    const totalUnits = items.reduce((sum, i) => sum + (i.amount || 1), 0);
    const marketableUnits = items.filter((i) => i.marketable).reduce((sum, i) => sum + (i.amount || 1), 0);
    const matchedUnits = items.reduce((sum, i) => sum + (i.sellableAmount || 0), 0);

    this.lastFullInventory = {
      loadedAt: new Date().toISOString(),
      demoMode: config.general.demoMode,
      items,
      errors,
      summary: {
        totalItems: totalUnits,
        totalSlots: items.length,
        uniqueItems: uniqueKeys.size,
        marketableCount: marketableUnits,
        pricedUniqueCount: pricedUnique.size,
        matchedRuleCount: matchedUnits,
      },
    };

    logger.success(
      'scanner',
      `Loaded ${totalUnits.toLocaleString()} item(s) across ${items.length} stack(s) (${uniqueKeys.size} unique) in ${targetPlugins.length} game(s).`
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

        // Parse items & compute total stack-aware duplicate counts per marketHashName
        const parsedItems = rawItems.map((raw) => plugin.parseItem(raw));
        const copyTotals = new Map();
        for (const item of parsedItems) {
          const amt = Math.max(1, Number(item.amount || 1));
          copyTotals.set(item.marketHashName, (copyTotals.get(item.marketHashName) || 0) + amt);
        }
        const unitsSeen = new Map();

        const candidates = [];
        for (const item of parsedItems) {
          const amt = Math.max(1, Number(item.amount || 1));
          const seenBefore = unitsSeen.get(item.marketHashName) || 0;
          unitsSeen.set(item.marketHashName, seenBefore + amt);
          const totalCopies = copyTotals.get(item.marketHashName) || amt;

          const evalResult = plugin.matchesCriteria(item, pluginConfig, {
            copyIndexFromZero: seenBefore,
            seenUnitsBefore: seenBefore,
            stackAmount: amt,
            totalCopies,
          });

          const sellableAmount = evalResult.matched
            ? Math.min(amt, Math.max(1, Number(evalResult.sellableAmount ?? amt)))
            : 0;

          const baseRecord = {
            ...item,
            amount: amt,
            sellableAmount,
            pluginId: plugin.id,
            gameName: plugin.name,
            gameShortName: plugin.shortName || plugin.name,
            gameIcon: plugin.icon || 'APP',
            copyIndex: seenBefore + 1,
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

      const curInfo = getCurrencyInfo(config.general.currency || 1);
      const matchedUnits = matched.reduce(
        (sum, item) => sum + Math.max(1, Number(item.sellableAmount ?? item.amount ?? 1)),
        0
      );
      const skippedUnits = skipped.reduce(
        (sum, item) => sum + Math.max(1, Number(item.amount ?? 1)),
        0
      );
      const totalBuyerUsd = Number(
        matched
          .reduce(
            (sum, item) =>
              sum +
              (item.pricing?.buyerPaysUsd || 0) * Math.max(1, Number(item.sellableAmount ?? item.amount ?? 1)),
            0
          )
          .toFixed(2)
      );
      const totalSellerUsd = Number(
        matched
          .reduce(
            (sum, item) =>
              sum +
              (item.pricing?.sellerReceivesUsd || 0) *
                Math.max(1, Number(item.sellableAmount ?? item.amount ?? 1)),
            0
          )
          .toFixed(2)
      );
      const autoConfirmUnits = matched
        .filter((m) => m.confirmationPlan.mode === 'auto_confirm')
        .reduce((sum, item) => sum + Math.max(1, Number(item.sellableAmount ?? item.amount ?? 1)), 0);
      const heldUnits = matched
        .filter((m) => m.confirmationPlan.mode === 'hold_for_review')
        .reduce((sum, item) => sum + Math.max(1, Number(item.sellableAmount ?? item.amount ?? 1)), 0);

      this.lastScanResult = {
        scannedAt: new Date().toISOString(),
        demoMode: config.general.demoMode,
        dryRun: config.general.dryRun,
        matched,
        skipped,
        errors,
        summary: {
          matchedCount: matchedUnits,
          matchedStacks: matched.length,
          skippedCount: skippedUnits,
          skippedStacks: skipped.length,
          autoConfirmCount: autoConfirmUnits,
          heldCount: heldUnits,
          totalBuyerUsd,
          totalSellerUsd,
        },
      };

      logger.success(
        'scanner',
        `Scan complete: ${matchedUnits.toLocaleString()} item(s) across ${matched.length} stack(s) matched (${formatCurrencyAmount(
          totalSellerUsd,
          curInfo
        )} net), ${skippedUnits.toLocaleString()} skipped.`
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

    this.isSelling = true;
    this.stopRequested = false;
    this.emit('status', this.getStatus());

    const results = [];
    let remainingUnits = maxPerRun;
    let totalUnitsProcessed = 0;

    logger.info(
      'seller',
      `Starting ${dryRun ? 'DRY-RUN simulation' : demoMode ? 'DEMO sell' : 'LIVE Steam Market sell'} (up to ${maxPerRun.toLocaleString()} unit(s) across ${
        items.length
      } stack(s))...`
    );

    try {
      for (let i = 0; i < items.length && remainingUnits > 0; i++) {
        if (this.stopRequested) {
          logger.warn('seller', `Stopped batch early after ${totalUnitsProcessed} unit(s).`);
          break;
        }

        const item = items[i];
        const pricing = item.pricing;
        if (!pricing || !pricing.sellerReceivesCents) {
          results.push({ assetId: item.assetId, name: item.marketHashName, status: 'error', error: 'Missing pricing' });
          continue;
        }

        const sellQty = Math.min(
          Math.max(1, Number(item.sellableAmount ?? item.amount ?? 1)),
          remainingUnits
        );
        const totalBuyerUsd = Number((pricing.buyerPaysUsd * sellQty).toFixed(2));
        const totalSellerUsd = Number((pricing.sellerReceivesUsd * sellQty).toFixed(2));
        const totalSellerCents = pricing.sellerReceivesCents * sellQty;
        const qtySuffix = sellQty > 1 ? ` (x${sellQty.toLocaleString()})` : '';

        if (dryRun) {
          const rec = this.configStore.recordListing({
            dryRun: true,
            demo: demoMode,
            pluginId: item.pluginId,
            gameName: item.gameName,
            assetId: item.assetId,
            amount: sellQty,
            marketHashName: `${item.marketHashName}${qtySuffix}`,
            strategy: pricing.strategy,
            basisLabel: pricing.basisLabel,
            buyerPaysUsd: totalBuyerUsd,
            sellerReceivesUsd: totalSellerUsd,
            confirmationPlan: item.confirmationPlan?.mode,
            status: 'simulated',
          });
          results.push(rec);
          remainingUnits -= sellQty;
          totalUnitsProcessed += sellQty;
          logger.info(
            'seller',
            `[DRY-RUN] Would list "${item.marketHashName}"${qtySuffix} for ${totalBuyerUsd.toFixed(
              2
            )} (you receive ${totalSellerUsd.toFixed(2)}) — ${item.confirmationPlan?.label}`
          );
          continue;
        }

        if (demoMode) {
          const confOutcome = this.confirmationManager.addDemoConfirmation({
            itemName: `${item.marketHashName}${qtySuffix}`,
            buyerPaysUsd: totalBuyerUsd,
            sellerReceivesUsd: totalSellerUsd,
            gameName: item.gameName,
          });
          const rec = this.configStore.recordListing({
            dryRun: false,
            demo: true,
            pluginId: item.pluginId,
            gameName: item.gameName,
            assetId: item.assetId,
            amount: sellQty,
            marketHashName: `${item.marketHashName}${qtySuffix}`,
            strategy: pricing.strategy,
            basisLabel: pricing.basisLabel,
            buyerPaysUsd: totalBuyerUsd,
            sellerReceivesUsd: totalSellerUsd,
            status: confOutcome.action === 'auto_confirmed' ? 'listed' : 'pending_confirmation',
          });
          results.push(rec);
          remainingUnits -= sellQty;
          totalUnitsProcessed += sellQty;
          await sleep(250);
          continue;
        }

        // LIVE Steam Market listing (passes stack amount & total seller cents for commodities)
        try {
          const sellRes = await this.steamClient.sellMarketItem({
            appId: item.appId,
            contextId: item.contextId,
            assetId: item.assetId,
            amount: sellQty,
            sellerReceivesCents: totalSellerCents,
          });

          this.confirmationManager.registerExpectedListing({
            marketHashName: item.marketHashName,
            assetId: item.assetId,
            buyerPaysUsd: totalBuyerUsd,
            sellerReceivesUsd: totalSellerUsd,
            gameName: item.gameName,
          });

          const status = sellRes.requiresConfirmation ? 'pending_confirmation' : 'listed';
          const rec = this.configStore.recordListing({
            dryRun: false,
            demo: false,
            pluginId: item.pluginId,
            gameName: item.gameName,
            assetId: item.assetId,
            amount: sellQty,
            marketHashName: `${item.marketHashName}${qtySuffix}`,
            strategy: pricing.strategy,
            basisLabel: pricing.basisLabel,
            buyerPaysUsd: totalBuyerUsd,
            sellerReceivesUsd: totalSellerUsd,
            requiresConfirmation: sellRes.requiresConfirmation,
            status,
          });
          results.push(rec);
          remainingUnits -= sellQty;
          totalUnitsProcessed += sellQty;
          logger.success(
            'seller',
            `Listed "${item.marketHashName}"${qtySuffix} for ${totalBuyerUsd.toFixed(
              2
            )} (net ${totalSellerUsd.toFixed(2)})${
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
            amount: sellQty,
            marketHashName: `${item.marketHashName}${qtySuffix}`,
            buyerPaysUsd: totalBuyerUsd,
            sellerReceivesUsd: totalSellerUsd,
            status: 'error',
            error: err.message,
          });
          results.push(rec);
          logger.error('seller', `Failed to list "${item.marketHashName}"${qtySuffix}: ${err.message}`);
        }

        if (i < items.length - 1 && remainingUnits > 0 && !this.stopRequested) {
          await sleep(delayMs);
        }
      }

      if (!dryRun && !demoMode && results.some((r) => r.status === 'pending_confirmation')) {
        logger.info('confirm', 'Triggering confirmation check for newly submitted listings...');
        await sleep(1500);
        await this.confirmationManager.checkAndProcess().catch(() => {});
      }

      if (!dryRun && !demoMode) {
        const succeeded = results.filter((r) => r.status === 'listed' || r.status === 'pending_confirmation');
        if (succeeded.length > 0) {
          this._applyLiveSalesToInventory(succeeded);
        }
      }

      return {
        dryRun,
        demoMode,
        processedCount: totalUnitsProcessed,
        listingsSubmitted: results.length,
        results,
      };
    } finally {
      this.isSelling = false;
      this.stopRequested = false;
      this.emit('status', this.getStatus());
    }
  }

  /**
   * Update local cached inventory quantities after LIVE listings succeed,
   * and immediately delete saved price/trend history for any item now at 0 owned.
   */
  _applyLiveSalesToInventory(soldRecords) {
    if (!this.lastFullInventory || !Array.isArray(this.lastFullInventory.items)) return;

    const soldByAsset = new Map();
    const touchedItems = new Map();
    for (const rec of soldRecords) {
      const aid = String(rec.assetId || '');
      const qty = Math.max(1, Number(rec.amount || 1));
      if (aid) {
        soldByAsset.set(aid, (soldByAsset.get(aid) || 0) + qty);
      }
    }

    const nextItems = [];
    for (const item of this.lastFullInventory.items) {
      const soldQty = soldByAsset.get(String(item.assetId)) || 0;
      if (soldQty > 0) {
        const key = `${item.appId}:${item.marketHashName}`;
        touchedItems.set(key, { appId: item.appId, marketHashName: item.marketHashName });
        const remaining = Math.max(0, Number(item.amount || 1) - soldQty);
        if (remaining > 0) {
          nextItems.push({
            ...item,
            amount: remaining,
            sellableAmount: Math.min(remaining, Number(item.sellableAmount || 0)),
          });
        }
      } else {
        nextItems.push(item);
      }
    }

    // Prune saved price & trend history for any sold item that now has 0 copies left
    for (const [key, meta] of touchedItems.entries()) {
      const stillOwned = nextItems.some((i) => `${i.appId}:${i.marketHashName}` === key && (i.amount || 1) > 0);
      if (!stillOwned) {
        if (this.pricingEngine.deleteItem(meta.appId, meta.marketHashName)) {
          logger.info(
            'pricing',
            `Sold all "${meta.marketHashName}" — deleted its saved price & trend history.`
          );
        }
      }
    }

    const uniqueKeys = new Set(nextItems.map((i) => `${i.appId}:${i.marketHashName}`));
    const pricedUnique = new Set(
      nextItems.filter((i) => i.pricing || i.marketSummary).map((i) => `${i.appId}:${i.marketHashName}`)
    );
    this.lastFullInventory = {
      ...this.lastFullInventory,
      items: nextItems,
      summary: {
        totalItems: nextItems.reduce((sum, i) => sum + (i.amount || 1), 0),
        totalSlots: nextItems.length,
        uniqueItems: uniqueKeys.size,
        marketableCount: nextItems.filter((i) => i.marketable).reduce((sum, i) => sum + (i.amount || 1), 0),
        pricedUniqueCount: pricedUnique.size,
        matchedRuleCount: nextItems.reduce((sum, i) => sum + (i.sellableAmount || 0), 0),
      },
    };
    this.emit('inventoryUpdated', this.lastFullInventory);
  }

  /**
   * Build confirmation plan metadata for a buyer price.
   */
  _buildConfirmationPlan(buyerPaysUsd) {
    const config = this.configStore.getConfig();
    const curInfo = getCurrencyInfo(config.general.currency || 1);
    const autoConfirmEnabled = Boolean(config.confirmation.autoConfirmEnabled);
    const confirmCap = Number(config.confirmation.autoConfirmMaxUsd || 1.0);
    const willAutoConfirm = autoConfirmEnabled && buyerPaysUsd <= confirmCap;
    return willAutoConfirm
      ? {
          mode: 'auto_confirm',
          label: `Auto-Confirm (<= ${formatCurrencyAmount(confirmCap, curInfo)})`,
        }
      : {
          mode: 'hold_for_review',
          label: autoConfirmEnabled
            ? `Hold for Review (> ${formatCurrencyAmount(confirmCap, curInfo)} cap)`
            : 'Manual Confirm (Auto-confirm OFF)',
        };
  }

  /**
   * Prepare listings for a Specific-Item Timed Sell (works even when rule-based Auto-Sell is OFF).
   */
  async prepareSpecificItemListings({
    pluginId = 'banana',
    targetItemName = '',
    pricingMode = 'fixed',
    fixedPriceUsd = 0.03,
    keepAtLeast = 0,
  } = {}) {
    const cleanName = String(targetItemName || '').trim();
    if (!cleanName) {
      throw new Error('Target item name is required for Specific Item mode.');
    }
    const config = this.configStore.getConfig();
    if (!config.general.demoMode && !this.steamClient.isLoggedIn()) {
      throw new Error('Not logged into Steam. Connect your account or turn on Demo Inventory.');
    }

    const allPlugins = this.pluginManager.getAll();
    const targetPlugins =
      pluginId && pluginId !== 'all'
        ? allPlugins.filter((p) => p.id === pluginId)
        : allPlugins;

    if (targetPlugins.length === 0) {
      throw new Error(`Game plugin "${pluginId}" not found.`);
    }

    const curInfo = getCurrencyInfo(config.general.currency || 1);
    const wantedLower = cleanName.toLowerCase();
    const prepared = [];

    for (const plugin of targetPlugins) {
      let rawItems = [];
      if (config.general.demoMode) {
        rawItems = typeof plugin.getDemoInventory === 'function' ? plugin.getDemoInventory() : [];
      } else {
        rawItems = await this.steamClient.getInventory(plugin.appId, plugin.contextId);
      }

      const parsed = rawItems
        .map((r) => plugin.parseItem(r))
        .filter((i) => i.marketable && i.marketHashName.toLowerCase() === wantedLower);

      if (parsed.length === 0) continue;

      const totalOwned = parsed.reduce((sum, i) => sum + Math.max(1, Number(i.amount || 1)), 0);
      const keep = Math.max(0, Math.round(Number(keepAtLeast || 0)));
      if (totalOwned <= keep) continue;

      const feeRate = plugin.publisherFeeRate ?? 0.10;
      let pricing = null;

      if (pricingMode === 'fixed') {
        const clamped = Math.max(0.03, Number(fixedPriceUsd || 0.03));
        const breakdown = calculateSellerPriceFromBuyer(usdToCents(clamped), feeRate);
        pricing = {
          strategy: 'fixed',
          basisLabel: `Fixed ${formatCurrencyAmount(breakdown.buyerPaysUsd, curInfo)}`,
          ...breakdown,
        };
      } else {
        const pluginConfig = config.plugins[plugin.id] || plugin.defaultConfig || {};
        const strategy = pluginConfig.pricingStrategy || config.pricing.defaultStrategy || 'week_max';
        const lookbackDays = pluginConfig.lookbackDays ?? config.pricing.lookbackDays ?? 7;
        const marketData = await this.pricingEngine.getMarketData(plugin.appId, parsed[0].marketHashName, {
          needHistory: strategy.startsWith('week_'),
          needOverview: true,
          demoPriceHint: parsed[0].demoPriceHint || null,
          lookbackDays,
        });
        pricing = computeTargetListingPrice(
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
      }

      if (!pricing) continue;

      let unitsSeen = 0;
      for (const item of parsed) {
        const amt = Math.max(1, Number(item.amount || 1));
        const keepInStack = Math.max(0, keep - unitsSeen);
        unitsSeen += amt;
        const sellableAmount = Math.max(0, amt - keepInStack);
        if (sellableAmount <= 0) continue;

        prepared.push({
          ...item,
          amount: amt,
          sellableAmount,
          pluginId: plugin.id,
          gameName: plugin.name,
          gameShortName: plugin.shortName || plugin.name,
          gameIcon: plugin.icon || 'APP',
          pricing,
          confirmationPlan: this._buildConfirmationPlan(pricing.buyerPaysUsd),
        });
      }
    }

    return prepared;
  }

  /**
   * Directly sell 1 or more selected items from the Inventory & Charts tab
   * with per-item quantity and fixed / 7d-max / lowest pricing.
   */
  async sellFromInventory(requests = []) {
    if (!Array.isArray(requests) || requests.length === 0) {
      throw new Error('Select at least one item to sell.');
    }

    const config = this.configStore.getConfig();
    if (!config.general.dryRun && !config.general.demoMode && !this.steamClient.isLoggedIn()) {
      throw new Error('Connect to Steam (or turn on Dry-Run / Demo Mode) before selling.');
    }

    if (!this.lastFullInventory || !Array.isArray(this.lastFullInventory.items) || this.lastFullInventory.items.length === 0) {
      await this.loadFullInventory();
    }

    const invItems = this.lastFullInventory?.items || [];
    const curInfo = getCurrencyInfo(config.general.currency || 1);
    const prepared = [];
    let totalRequestedUnits = 0;

    for (const req of requests) {
      const appId = Number(req.appId);
      const marketHashName = String(req.marketHashName || '').trim();
      const desiredQty = Math.max(1, Math.round(Number(req.quantity || 1)));
      if (!appId || !marketHashName) continue;

      const matchingStacks = invItems.filter(
        (i) => i.marketable && Number(i.appId) === appId && i.marketHashName === marketHashName
      );
      if (matchingStacks.length === 0) {
        throw new Error(`"${marketHashName}" is not marketable or no longer in your loaded inventory.`);
      }

      const first = matchingStacks[0];
      const plugin = this.pluginManager.get(first.pluginId);
      const feeRate = plugin?.publisherFeeRate ?? first.publisherFeeRate ?? 0.10;
      const pricingMode = String(req.pricingMode || 'fixed');
      let pricing = null;

      if (pricingMode === 'fixed') {
        const buyerPrice = Math.max(0.03, Number(req.fixedPriceUsd || 0.03));
        const breakdown = calculateSellerPriceFromBuyer(usdToCents(buyerPrice), feeRate);
        pricing = {
          strategy: 'fixed',
          basisLabel: `Fixed ${formatCurrencyAmount(breakdown.buyerPaysUsd, curInfo)}`,
          ...breakdown,
        };
      } else {
        const strategy = pricingMode === 'lowest_match' ? 'lowest_match' : 'week_max';
        const lookbackDays = config.pricing.lookbackDays ?? 7;
        const marketData = await this.pricingEngine.getMarketData(appId, marketHashName, {
          needHistory: strategy.startsWith('week_'),
          needOverview: true,
          demoPriceHint: first.demoPriceHint || null,
          lookbackDays,
        });
        pricing = computeTargetListingPrice(
          marketData,
          {
            strategy,
            lookbackDays,
            trimOutliers: false,
            undercutCents: config.pricing.undercutCents ?? 1,
            minBuyerPriceUsd: 0.03,
          },
          feeRate
        );
        if (!pricing) {
          throw new Error(`Could not fetch Steam price for "${marketHashName}". Pick a fixed price instead.`);
        }
      }

      let remainingForReq = desiredQty;
      for (const stack of matchingStacks) {
        if (remainingForReq <= 0) break;
        const avail = Math.max(1, Number(stack.amount || 1));
        const take = Math.min(avail, remainingForReq);
        prepared.push({
          ...stack,
          amount: avail,
          sellableAmount: take,
          pricing,
          confirmationPlan: this._buildConfirmationPlan(pricing.buyerPaysUsd),
        });
        remainingForReq -= take;
        totalRequestedUnits += take;
      }
    }

    if (prepared.length === 0) {
      throw new Error('No sellable stacks matched your selection.');
    }

    return this.sellItems(prepared, { maxItemsOverride: totalRequestedUnits });
  }
}
