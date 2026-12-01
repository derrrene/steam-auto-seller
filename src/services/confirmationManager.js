import { EventEmitter } from 'node:events';
import { parseSteamPriceString } from '../utils/steamFees.js';
import { formatCurrencyAmount, getCurrencyInfo } from '../utils/currencies.js';
import { logger } from './logger.js';

// Steam Confirmation Type IDs (from steamcommunity CConfirmation)
const CONF_TYPE_TRADE = 2;
const CONF_TYPE_MARKET_LISTING = 3;

function describeConfirmationType(type) {
  if (type === CONF_TYPE_MARKET_LISTING) return 'Market Listing';
  if (type === CONF_TYPE_TRADE) return 'Trade Offer';
  return `Type ${type}`;
}

/**
 * Extract the highest monetary price from Steam confirmation text in any Steam currency,
 * e.g. "Sell - $2.35 ($2.05)", "Sell - 2,35€ (2,05€)", "Sell - C$ 3.10", "Sell - £1.80".
 */
export function extractPriceFromConfirmation(conf) {
  const fields = [conf.title, conf.receiving, ...(Array.isArray(conf.summary) ? conf.summary : [])];
  let maxFound = null;
  // Matches either prefix-symbol prices ($2.35, C$ 3.10, £1.80, €2,35, ¥500, R$ 12,50)
  // or suffix-symbol prices (2,35€, 15,00 zł, 120 ₽, 45 kr, 80 ₴)
  const pricePattern =
    /(?:(?:C\$|A\$|NZ\$|HK\$|S\$|R\$|NT\$|Mex\$|ARS\$|CLP\$|COL\$|\$U|CHF|RM|Rp|S\/|[$£€¥₹₺₴₱₩₪₫฿])\s*([0-9][0-9.,]*)|([0-9][0-9.,]*)\s*(?:€|₽|zł|kr|₴|₸|₫|SR|AED|KD|QR))/gi;

  for (const field of fields) {
    if (typeof field !== 'string') continue;
    for (const match of field.matchAll(pricePattern)) {
      const rawNum = match[1] || match[2];
      const val = parseSteamPriceString(rawNum);
      if (val !== null && (maxFound === null || val > maxFound)) {
        maxFound = val;
      }
    }
  }
  return maxFound;
}

export class ConfirmationManager extends EventEmitter {
  constructor(steamClient, configStore) {
    super();
    this.steamClient = steamClient;
    this.configStore = configStore;
    this.pending = []; // Enriched confirmations currently awaiting manual review (or demo queue)
    this.expectedListings = new Map(); // marketHashName -> queue of recent { buyerPaysUsd, sellerReceivesUsd, createdAt }
    this.demoConfirmations = [];
    this.pollTimer = null;
    this.isPolling = false;
    this.lastCheckedAt = null;
    this.lastError = null;
  }

  /**
   * Register a listing we just submitted so we can match its exact price when the confirmation arrives.
   */
  registerExpectedListing({ marketHashName, assetId, buyerPaysUsd, sellerReceivesUsd, gameName }) {
    const key = String(marketHashName || '').toLowerCase();
    const list = this.expectedListings.get(key) || [];
    list.push({
      assetId,
      marketHashName,
      gameName,
      buyerPaysUsd,
      sellerReceivesUsd,
      createdAt: Date.now(),
    });
    this.expectedListings.set(key, list);

    // Prune entries older than 15 minutes
    const cutoff = Date.now() - 15 * 60 * 1000;
    for (const [k, entries] of this.expectedListings.entries()) {
      const fresh = entries.filter((e) => e.createdAt >= cutoff);
      if (fresh.length === 0) this.expectedListings.delete(k);
      else this.expectedListings.set(k, fresh);
    }
  }

  _matchExpectedListing(conf) {
    const haystack = [conf.title, conf.receiving, ...(Array.isArray(conf.summary) ? conf.summary : [])]
      .filter(Boolean)
      .join(' ')
      .toLowerCase();

    for (const [key, entries] of this.expectedListings.entries()) {
      if (key && haystack.includes(key) && entries.length > 0) {
        return entries[0];
      }
    }
    return null;
  }

  /**
   * Add a simulated confirmation in Demo Mode to test the safety cap UX.
   */
  addDemoConfirmation({ itemName, buyerPaysUsd, sellerReceivesUsd, gameName, type = CONF_TYPE_MARKET_LISTING }) {
    const config = this.configStore.getConfig().confirmation;
    const id = `demo-conf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const conf = {
      id,
      key: 'demo-key',
      type,
      typeName: describeConfirmationType(type),
      title: `Sell - $${buyerPaysUsd.toFixed(2)} (You receive $${sellerReceivesUsd.toFixed(2)})`,
      itemName,
      gameName,
      summary: [`List ${itemName} on Steam Community Market for $${buyerPaysUsd.toFixed(2)}`],
      estimatedBuyerUsd: buyerPaysUsd,
      sellerReceivesUsd,
      createdAt: new Date().toISOString(),
      isDemo: true,
    };

    const isMarket = type === CONF_TYPE_MARKET_LISTING;
    const withinCap =
      config.autoConfirmEnabled && isMarket && buyerPaysUsd <= Number(config.autoConfirmMaxUsd);

    if (withinCap) {
      this.configStore.recordConfirmation({
        confId: conf.id,
        itemName,
        typeName: conf.typeName,
        estimatedBuyerUsd: buyerPaysUsd,
        action: 'auto_confirmed',
        reason: `Demo: $${buyerPaysUsd.toFixed(2)} <= $${Number(config.autoConfirmMaxUsd).toFixed(2)} cap`,
        demo: true,
      });
      logger.success(
        'confirm',
        `[DEMO] Auto-confirmed listing "${itemName}" ($${buyerPaysUsd.toFixed(2)} <= $${Number(
          config.autoConfirmMaxUsd
        ).toFixed(2)} cap)`
      );
      return { action: 'auto_confirmed', confirmation: conf };
    }

    conf.holdReason = isMarket
      ? `Exceeds $${Number(config.autoConfirmMaxUsd).toFixed(2)} safety cap ($${buyerPaysUsd.toFixed(2)})`
      : 'Non-market trade confirmation always held for manual review';

    this.demoConfirmations.unshift(conf);
    this.pending = [...this.demoConfirmations];
    this.configStore.recordConfirmation({
      confId: conf.id,
      itemName,
      typeName: conf.typeName,
      estimatedBuyerUsd: buyerPaysUsd,
      action: 'held',
      reason: conf.holdReason,
      demo: true,
    });
    logger.warn('confirm', `[DEMO] HELD confirmation for "${itemName}": ${conf.holdReason}`);
    this.emit('updated', this.getState());
    return { action: 'held', confirmation: conf };
  }

  startPolling() {
    this.stopPolling();
    const intervalSec = Math.max(
      10,
      Number(this.configStore.getConfig().confirmation.confirmPollIntervalSeconds || 20)
    );
    this.pollTimer = setInterval(() => {
      this.checkAndProcess().catch((err) => {
        logger.error('confirm', `Confirmation poll error: ${err.message}`);
      });
    }, intervalSec * 1000);
    logger.info('confirm', `Started mobile confirmation monitor (every ${intervalSec}s).`);
  }

  stopPolling() {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
  }

  getState() {
    const config = this.configStore.getConfig().confirmation;
    return {
      autoConfirmEnabled: config.autoConfirmEnabled,
      autoConfirmMaxUsd: config.autoConfirmMaxUsd,
      pollingActive: Boolean(this.pollTimer),
      lastCheckedAt: this.lastCheckedAt,
      lastError: this.lastError,
      pendingCount: this.pending.length,
      pending: this.pending,
    };
  }

  /**
   * Poll Steam for pending confirmations, auto-confirm market listings under cap,
   * and hold everything else for manual user review.
   */
  async checkAndProcess() {
    const config = this.configStore.getConfig();
    if (config.general.demoMode) {
      this.pending = [...this.demoConfirmations];
      this.lastCheckedAt = new Date().toISOString();
      this.lastError = null;
      this.emit('updated', this.getState());
      return this.getState();
    }

    const secrets = this.configStore.getSecrets();
    if (!this.steamClient.isLoggedIn() || !secrets.identitySecret) {
      return this.getState();
    }

    if (this.isPolling) return this.getState();
    this.isPolling = true;

    try {
      const rawConfirmations = await this.steamClient.getConfirmations();
      this.lastCheckedAt = new Date().toISOString();
      this.lastError = null;

      const cap = Number(config.confirmation.autoConfirmMaxUsd ?? 1.0);
      const autoEnabled = Boolean(config.confirmation.autoConfirmEnabled);
      const heldList = [];

      for (const conf of rawConfirmations) {
        const isMarket = conf.type === CONF_TYPE_MARKET_LISTING;
        const matchedExpected = this._matchExpectedListing(conf);
        const parsedUsd = extractPriceFromConfirmation(conf);
        const estimatedBuyerUsd = matchedExpected?.buyerPaysUsd ?? parsedUsd;
        const itemName = matchedExpected?.marketHashName || conf.title || 'Steam Confirmation';

        const enriched = {
          id: String(conf.id),
          key: String(conf.key),
          type: conf.type,
          typeName: describeConfirmationType(conf.type),
          title: conf.title || '',
          receiving: conf.receiving || '',
          itemName,
          summary: Array.isArray(conf.summary) ? conf.summary : [],
          icon: conf.icon || '',
          estimatedBuyerUsd,
          sellerReceivesUsd: matchedExpected?.sellerReceivesUsd ?? null,
          createdAt: conf.time ? new Date(conf.time * 1000).toISOString() : new Date().toISOString(),
          isDemo: false,
        };

        const canAutoConfirm =
          autoEnabled &&
          isMarket &&
          estimatedBuyerUsd !== null &&
          Number.isFinite(estimatedBuyerUsd) &&
          estimatedBuyerUsd <= cap;

        if (canAutoConfirm) {
          try {
            await this.steamClient.respondToConfirmation(enriched.id, enriched.key, true);
            this.configStore.recordConfirmation({
              confId: enriched.id,
              itemName: enriched.itemName,
              typeName: enriched.typeName,
              estimatedBuyerUsd,
              action: 'auto_confirmed',
              reason: `$${estimatedBuyerUsd.toFixed(2)} <= $${cap.toFixed(2)} safety cap`,
            });
            logger.success(
              'confirm',
              `Auto-confirmed market listing "${enriched.itemName}" ($${estimatedBuyerUsd.toFixed(2)} <= $${cap.toFixed(2)} cap)`
            );
            // Pop consumed expected listing if matched
            if (matchedExpected) {
              const k = matchedExpected.marketHashName.toLowerCase();
              const arr = this.expectedListings.get(k);
              if (arr) arr.shift();
            }
          } catch (err) {
            enriched.holdReason = `Auto-confirm failed: ${err.message}`;
            heldList.push(enriched);
            logger.error('confirm', `Failed to auto-confirm ${enriched.id}: ${err.message}`);
          }
        } else {
          if (!isMarket) {
            enriched.holdReason = 'Non-market confirmation (Trade / Account) — always held for manual review';
          } else if (!autoEnabled) {
            enriched.holdReason = 'Auto-confirm is turned OFF';
          } else if (estimatedBuyerUsd === null) {
            enriched.holdReason = 'Could not verify listing price — held for safety';
          } else {
            enriched.holdReason = `Exceeds $${cap.toFixed(2)} safety cap ($${estimatedBuyerUsd.toFixed(2)})`;
          }
          heldList.push(enriched);
        }
      }

      this.pending = heldList;
      this.emit('updated', this.getState());
      return this.getState();
    } catch (err) {
      this.lastError = err.message;
      logger.error('confirm', `Error fetching confirmations: ${err.message}`);
      this.emit('updated', this.getState());
      throw err;
    } finally {
      this.isPolling = false;
    }
  }

  /**
   * Manually confirm or reject a held confirmation from the Web Dashboard.
   */
  async manualRespond(confId, accept = true) {
    const idx = this.pending.findIndex((c) => c.id === String(confId));
    if (idx === -1) {
      throw new Error(`Confirmation "${confId}" not found in pending queue.`);
    }

    const conf = this.pending[idx];
    if (conf.isDemo) {
      this.demoConfirmations = this.demoConfirmations.filter((c) => c.id !== conf.id);
      this.pending = [...this.demoConfirmations];
    } else {
      await this.steamClient.respondToConfirmation(conf.id, conf.key, accept);
      this.pending.splice(idx, 1);
    }

    const action = accept ? 'manual_confirmed' : 'manual_rejected';
    this.configStore.recordConfirmation({
      confId: conf.id,
      itemName: conf.itemName,
      typeName: conf.typeName,
      estimatedBuyerUsd: conf.estimatedBuyerUsd,
      action,
      reason: accept ? 'Manually approved in Dashboard' : 'Manually cancelled in Dashboard',
      demo: conf.isDemo,
    });

    logger.info(
      'confirm',
      `${conf.isDemo ? '[DEMO] ' : ''}Manually ${accept ? 'CONFIRMED' : 'CANCELLED'} "${conf.itemName}"`
    );
    this.emit('updated', this.getState());
    return { success: true, action, confirmation: conf };
  }
}
