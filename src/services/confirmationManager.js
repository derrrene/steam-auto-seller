import { EventEmitter } from 'node:events';
import { parseSteamPriceString } from '../utils/steamFees.js';
import { formatCurrencyAmount, getCurrencyInfo } from '../utils/currencies.js';
import { logger } from './logger.js';

// Steam Confirmation Type IDs (from steamcommunity CConfirmation)
const CONF_TYPE_GENERIC = 1;
const CONF_TYPE_TRADE = 2;
const CONF_TYPE_MARKET_LISTING = 3;
const CONF_TYPE_PHONE_CHANGE = 5;
const CONF_TYPE_ACCOUNT_RECOVERY = 6;
const CONF_TYPE_API_KEY = 9;

const RECENTLY_RESPONDED_TTL_MS = 60_000;
const EXPECTED_LISTING_TTL_MS = 15 * 60 * 1000;

function describeConfirmationType(type) {
  if (type === CONF_TYPE_MARKET_LISTING) return 'Market Listing';
  if (type === CONF_TYPE_TRADE) return 'Trade Offer';
  if (type === CONF_TYPE_GENERIC) return 'Generic / Recovery';
  if (type === CONF_TYPE_PHONE_CHANGE) return 'Phone Number Change';
  if (type === CONF_TYPE_ACCOUNT_RECOVERY) return 'Account Change / Recovery';
  if (type === CONF_TYPE_API_KEY) return 'API Key Creation';
  return `Type ${type}`;
}

function normalizeItemName(str) {
  return String(str || '')
    .trim()
    .replace(/\s+/g, ' ')
    .toLowerCase();
}

/**
 * Extract the highest monetary price from Steam confirmation text in any Steam currency,
 * e.g. "Sell - $2.35 ($2.05)", "Sell - 2,35€ (2,05€)", "Sell - € 1 500,00", "Sell - C$ 3.10",
 * "Sell - 1 500,00 ₽", "Sell - R 125.50", "Sell - ₡1,500", "Sell - 45,00 TL".
 */
export function extractPriceFromConfirmation(conf, currencyInfo = null) {
  if (!conf || typeof conf !== 'object') return null;

  const fields = [
    conf.headline,
    conf.title,
    conf.receiving,
    conf.typeName,
    ...(Array.isArray(conf.summary) ? conf.summary : []),
  ];

  let maxFound = null;

  // Digit group supporting standard decimals, comma/dot thousands, space/NBSP/apostrophe thousands, and EU ",--"
  const numPattern =
    '(?:\\d{1,3}(?:[\\s\\u00A0\\u202F\']\\d{3})+(?:[.,]\\d{1,2}|,--|\\.-)?|\\d+(?:[.,]\\d+)*(?:,--|\\.-)?)';

  // Prefix-symbol and suffix-symbol patterns covering all STEAM_CURRENCIES (including руб./pуб., TL, ₡, CDN$, etc.)
  const generalPricePattern = new RegExp(
    `(?:(?:CDN\\$|CLP\\$|COL\\$|Mex\\$|ARS\\$|HK\\$|NT\\$|NZ\\$|C\\$|A\\$|S\\$|R\\$|\\$U|CN¥|S\\/|(?<![A-Za-z])(?:CHF|RM|Rp)(?![A-Za-z])|[$£€¥₹₺₴₱₩₪₫฿₸₡])\\s*(${numPattern})|(${numPattern})\\s*(?:€|₽|[рp]уб\\.?|zł|₴|₸|₫|₺|₡|(?:(?<![A-Za-z])(?:kr|SR|SAR|AED|KD|QR|TL)(?![A-Za-z]))))`,
    'gi'
  );

  // Case-sensitive ZAR ("R 125.50") so words like "for 2" never falsely match
  const zarPricePattern = new RegExp(`(?:^|[^A-Za-z])R\\s+(${numPattern})`, 'g');

  for (const field of fields) {
    if (typeof field !== 'string' || !field) continue;

    for (const match of field.matchAll(generalPricePattern)) {
      const rawNum = match[1] || match[2];
      const val = parseSteamPriceString(rawNum, currencyInfo);
      if (val !== null && (maxFound === null || val > maxFound)) {
        maxFound = val;
      }
    }

    for (const match of field.matchAll(zarPricePattern)) {
      const rawNum = match[1];
      const val = parseSteamPriceString(rawNum, currencyInfo);
      if (val !== null && (maxFound === null || val > maxFound)) {
        maxFound = val;
      }
    }
  }
  return maxFound;
}

export class ConfirmationManager extends EventEmitter {
  constructor(steamClient, configStore, { clusterCoordinator = null } = {}) {
    super();
    this.steamClient = steamClient;
    this.configStore = configStore;
    this.clusterCoordinator = clusterCoordinator;
    this.pending = []; // Enriched confirmations currently awaiting manual review (or demo queue)
    this.expectedListings = new Map(); // normalizedName -> queue of recent expected listing records
    this.recentlyRespondedIds = new Map(); // confId -> timestamp ms (TTL 60s)
    this.demoConfirmations = [];
    this.pollTimer = null;
    this.isPolling = false;
    this._activePollPromise = null;
    this._stateEpoch = 0;
    this._expectedSeq = 0;
    this.lastCheckedAt = null;
    this.lastError = null;
  }

  _getActiveCurrencyInfo(config = null) {
    const cfg = config || this.configStore.getConfig();
    return this.steamClient?.walletCurrency || getCurrencyInfo(cfg.general?.currency || 1);
  }

  _hasIdentitySecret() {
    const scoped = this.steamClient?._scopedCredentials;
    if (scoped && scoped.mode === 'list_and_confirm' && scoped.identitySecret) {
      return true;
    }
    try {
      const secrets = this.configStore.getSecrets(this.steamClient?.activeAccountId);
      return Boolean(secrets?.identitySecret);
    } catch {
      return false;
    }
  }

  _pruneExpectedListings() {
    const cutoff = Date.now() - EXPECTED_LISTING_TTL_MS;
    for (const [k, entries] of this.expectedListings.entries()) {
      const fresh = entries.filter((e) => e.createdAt >= cutoff);
      if (fresh.length === 0) this.expectedListings.delete(k);
      else this.expectedListings.set(k, fresh);
    }
  }

  _pruneRecentlyResponded() {
    const cutoff = Date.now() - RECENTLY_RESPONDED_TTL_MS;
    for (const [id, ts] of this.recentlyRespondedIds.entries()) {
      if (ts < cutoff) {
        this.recentlyRespondedIds.delete(id);
      }
    }
  }

  /**
   * Clear per-account state on account switches, disconnects, or vault lock.
   */
  resetState() {
    this._stateEpoch += 1;
    this.expectedListings.clear();
    this.pending = [];
    this.recentlyRespondedIds.clear();
    this.lastError = null;
    this.emit('updated', this.getState());
  }

  /**
   * Register a listing we are submitting/just submitted so we can verify its exact item name & price.
   * Returns an entryId that can be passed to unregisterExpectedListing() if listing fails or needs no confirmation.
   */
  registerExpectedListing({
    marketHashName,
    assetId,
    listingId = null,
    buyerPaysUsd,
    sellerReceivesUsd,
    gameName,
  }) {
    const key = normalizeItemName(marketHashName);
    if (!key) return null;

    this._expectedSeq += 1;
    const entryId = `exp-${Date.now()}-${this._expectedSeq}`;
    const list = this.expectedListings.get(key) || [];
    list.push({
      entryId,
      listingId: listingId ? String(listingId) : null,
      assetId: assetId ? String(assetId) : null,
      marketHashName: String(marketHashName || ''),
      normalizedName: key,
      gameName: gameName || '',
      buyerPaysUsd: Number(buyerPaysUsd),
      sellerReceivesUsd: Number(sellerReceivesUsd),
      createdAt: Date.now(),
    });
    this.expectedListings.set(key, list);
    this._pruneExpectedListings();
    return entryId;
  }

  updateExpectedListing(entryId, patch = {}) {
    if (!entryId) return false;
    for (const entries of this.expectedListings.values()) {
      const target = entries.find((e) => e.entryId === entryId);
      if (target) {
        if (patch.listingId) target.listingId = String(patch.listingId);
        if (Number.isFinite(Number(patch.buyerPaysUsd))) target.buyerPaysUsd = Number(patch.buyerPaysUsd);
        if (Number.isFinite(Number(patch.sellerReceivesUsd))) {
          target.sellerReceivesUsd = Number(patch.sellerReceivesUsd);
        }
        return true;
      }
    }
    return false;
  }

  unregisterExpectedListing(entryId) {
    if (!entryId) return false;
    for (const [k, entries] of this.expectedListings.entries()) {
      const idx = entries.findIndex((e) => e.entryId === entryId);
      if (idx !== -1) {
        entries.splice(idx, 1);
        if (entries.length === 0) this.expectedListings.delete(k);
        return true;
      }
    }
    return false;
  }

  _extractCandidateExactItemNames(conf) {
    const candidates = new Set();
    const rawFields = [
      conf.itemName,
      conf.headline,
      conf.title,
      conf.receiving,
      ...(Array.isArray(conf.summary) ? conf.summary : []),
    ];

    for (const raw of rawFields) {
      if (typeof raw !== 'string') continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;

      const norm = normalizeItemName(trimmed);
      if (norm) candidates.add(norm);

      // Strip exact Steam listing sentence wrapper if present: "List <NAME> on Steam Community Market..."
      const listMatch = trimmed.match(/^list\s+(.+?)\s+on\s+steam\s+community\s+market(?:\s+for\s+.*)?$/i);
      if (listMatch && listMatch[1]) {
        candidates.add(normalizeItemName(listMatch[1]));
      }

      // Strip exact trailing stack count suffix if present: "<NAME> (x10)"
      const qtyMatch = trimmed.match(/^(.+?)\s+\(x\d[\d,]*\)$/i);
      if (qtyMatch && qtyMatch[1]) {
        candidates.add(normalizeItemName(qtyMatch[1]));
      }
    }

    return candidates;
  }

  _matchExpectedListing(conf, parsedUsd = null) {
    this._pruneExpectedListings();

    // 1. Exact creator/listingId match (highest fidelity)
    const creatorId = conf?.creator ? String(conf.creator).trim() : '';
    if (creatorId) {
      for (const entries of this.expectedListings.values()) {
        const hit = entries.find((e) => e.listingId && e.listingId === creatorId);
        if (hit) return hit;
      }
    }

    // 2. Exact normalized item name match ONLY (NEVER substring .includes()!)
    const candidateNames = this._extractCandidateExactItemNames(conf);
    for (const candName of candidateNames) {
      const entries = this.expectedListings.get(candName);
      if (!entries || entries.length === 0) continue;

      if (parsedUsd !== null && Number.isFinite(parsedUsd) && entries.length > 1) {
        let best = entries[0];
        let bestDiff = Math.abs(best.buyerPaysUsd - parsedUsd);
        for (let i = 1; i < entries.length; i++) {
          const diff = Math.abs(entries[i].buyerPaysUsd - parsedUsd);
          if (diff < bestDiff) {
            best = entries[i];
            bestDiff = diff;
          }
        }
        return best;
      }
      return entries[0];
    }

    return null;
  }

  /**
   * Add a simulated confirmation in Demo Mode to test the safety cap UX.
   */
  addDemoConfirmation({ itemName, buyerPaysUsd, sellerReceivesUsd, gameName, type = CONF_TYPE_MARKET_LISTING }) {
    const fullConfig = this.configStore.getConfig();
    const config = fullConfig.confirmation;
    const curInfo = this._getActiveCurrencyInfo(fullConfig);
    const cap = Number(config.autoConfirmMaxUsd ?? 1.0);
    const id = `demo-conf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    const buyerFormatted = formatCurrencyAmount(buyerPaysUsd, curInfo);
    const sellerFormatted = formatCurrencyAmount(sellerReceivesUsd, curInfo);
    const capFormatted = formatCurrencyAmount(cap, curInfo);

    const conf = {
      id,
      key: 'demo-key',
      type,
      typeName: describeConfirmationType(type),
      title: `Sell - ${buyerFormatted} (You receive ${sellerFormatted})`,
      itemName,
      gameName,
      summary: [`List ${itemName} on Steam Community Market for ${buyerFormatted}`],
      estimatedBuyerUsd: buyerPaysUsd,
      sellerReceivesUsd,
      createdAt: new Date().toISOString(),
      isDemo: true,
    };

    const isMarket = type === CONF_TYPE_MARKET_LISTING;
    const withinCap = Boolean(config.autoConfirmEnabled) && isMarket && buyerPaysUsd <= cap;

    if (withinCap) {
      this.configStore.recordConfirmation({
        confId: conf.id,
        itemName,
        typeName: conf.typeName,
        estimatedBuyerUsd: buyerPaysUsd,
        action: 'auto_confirmed',
        reason: `Demo: ${buyerFormatted} <= ${capFormatted} cap`,
        demo: true,
      });
      logger.success(
        'confirm',
        `[DEMO] Auto-confirmed listing "${itemName}" (${buyerFormatted} <= ${capFormatted} cap)`
      );
      return { action: 'auto_confirmed', confirmation: conf };
    }

    conf.holdReason = isMarket
      ? config.autoConfirmEnabled
        ? `Exceeds ${capFormatted} safety cap (${buyerFormatted})`
        : 'Auto-confirm is turned OFF'
      : `Non-market confirmation (${conf.typeName}) — always held for manual review`;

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
      this.checkAndProcess({ isBackgroundPoll: true }).catch((err) => {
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
      onlyAutoConfirmOwnListings: config.onlyAutoConfirmOwnListings !== false,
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
   *
   * When waitIfBusy is true and a poll is already running, awaits the in-flight poll
   * and runs one fresh pass so callers like Timed Sell auto-shutdown never skip confirmations.
   */
  async checkAndProcess({ waitIfBusy = false, isBackgroundPoll = false } = {}) {
    const config = this.configStore.getConfig();
    if (isBackgroundPoll && this.clusterCoordinator && !this.clusterCoordinator.shouldRunAutomation()) {
      return this.getState();
    }
    if (config.general.demoMode) {
      this.pending = [...this.demoConfirmations];
      this.lastCheckedAt = new Date().toISOString();
      this.lastError = null;
      this.emit('updated', this.getState());
      return this.getState();
    }

    if (!this.steamClient.isLoggedIn() || !this._hasIdentitySecret()) {
      return this.getState();
    }

    if (this.isPolling) {
      if (!waitIfBusy) return this.getState();
      if (this._activePollPromise) {
        await this._activePollPromise.catch(() => {});
      }
      // Run one fresh pass after the previous poll finishes (do not recurse infinitely if still busy)
      if (this.isPolling) return this.getState();
    }

    const runPromise = this._executePollPass();
    this._activePollPromise = runPromise;
    try {
      return await runPromise;
    } finally {
      if (this._activePollPromise === runPromise) {
        this._activePollPromise = null;
      }
    }
  }

  async _executePollPass() {
    const config = this.configStore.getConfig();
    const curInfo = this._getActiveCurrencyInfo(config);
    const pollEpoch = this._stateEpoch;
    const pollAccountId = this.steamClient.activeAccountId;

    this.isPolling = true;
    try {
      this._pruneRecentlyResponded();
      const rawConfirmations = await this.steamClient.getConfirmations();

      // Discard stale poll if account switched, disconnected, or resetState() ran mid-fetch
      if (pollEpoch !== this._stateEpoch || pollAccountId !== this.steamClient.activeAccountId) {
        return this.getState();
      }

      this.lastCheckedAt = new Date().toISOString();
      this.lastError = null;

      const cap = Number(config.confirmation.autoConfirmMaxUsd ?? 1.0);
      const capFormatted = formatCurrencyAmount(cap, curInfo);
      const autoEnabled = Boolean(config.confirmation.autoConfirmEnabled);
      const onlyOwnListings = config.confirmation.onlyAutoConfirmOwnListings !== false;
      const heldList = [];

      for (const conf of rawConfirmations) {
        const confId = String(conf.id);

        // Never resurrect confirmations already handled by manualRespond() in the last 60s
        if (this.recentlyRespondedIds.has(confId)) {
          continue;
        }

        // STRICT ALLOWLIST: ONLY conf.type === 3 (Market Listing) may EVER be auto-confirmed!
        const isMarket = conf.type === CONF_TYPE_MARKET_LISTING;
        const parsedUsd = extractPriceFromConfirmation(conf, curInfo);
        const matchedExpected = isMarket ? this._matchExpectedListing(conf, parsedUsd) : null;

        // NEVER blindly override Steam's parsed price with expected price!
        const effectiveBuyer =
          parsedUsd !== null && matchedExpected
            ? Math.max(parsedUsd, Number(matchedExpected.buyerPaysUsd))
            : parsedUsd ?? null;

        // Check whether Steam's parsed price disagrees significantly with our expected listing price
        let priceDisagrees = false;
        if (parsedUsd !== null && matchedExpected && Number.isFinite(matchedExpected.buyerPaysUsd)) {
          const tolerance = Math.max(
            curInfo.decimals === 0 ? 2 : 0.03,
            Math.abs(matchedExpected.buyerPaysUsd) * 0.05
          );
          if (Math.abs(parsedUsd - matchedExpected.buyerPaysUsd) > tolerance) {
            priceDisagrees = true;
          }
        }

        const itemName =
          matchedExpected?.marketHashName || conf.headline || conf.title || 'Steam Confirmation';

        const enriched = {
          id: confId,
          key: String(conf.key),
          type: conf.type,
          typeName: describeConfirmationType(conf.type),
          headline: conf.headline || '',
          title: conf.title || conf.headline || '',
          receiving: conf.receiving || '',
          itemName,
          summary: Array.isArray(conf.summary) ? conf.summary : [],
          icon: conf.icon || '',
          estimatedBuyerUsd: effectiveBuyer,
          parsedBuyerUsd: parsedUsd,
          expectedBuyerUsd: matchedExpected?.buyerPaysUsd ?? null,
          sellerReceivesUsd: matchedExpected?.sellerReceivesUsd ?? null,
          createdAt: conf.time ? new Date(conf.time * 1000).toISOString() : new Date().toISOString(),
          isDemo: false,
        };

        const canAutoConfirm =
          autoEnabled &&
          isMarket &&
          (!onlyOwnListings || Boolean(matchedExpected)) &&
          parsedUsd !== null &&
          Number.isFinite(parsedUsd) &&
          !priceDisagrees &&
          effectiveBuyer !== null &&
          Number.isFinite(effectiveBuyer) &&
          effectiveBuyer <= cap;

        if (canAutoConfirm) {
          try {
            // Re-verify account & epoch before confirming
            if (pollEpoch !== this._stateEpoch || pollAccountId !== this.steamClient.activeAccountId) {
              return this.getState();
            }
            await this.steamClient.respondToConfirmation(enriched.id, enriched.key, true);
            this.recentlyRespondedIds.set(enriched.id, Date.now());
            const effFormatted = formatCurrencyAmount(effectiveBuyer, curInfo);
            this.configStore.recordConfirmation({
              confId: enriched.id,
              itemName: enriched.itemName,
              typeName: enriched.typeName,
              estimatedBuyerUsd: effectiveBuyer,
              action: 'auto_confirmed',
              reason: `${effFormatted} <= ${capFormatted} safety cap`,
            });
            logger.success(
              'confirm',
              `Auto-confirmed market listing "${enriched.itemName}" (${effFormatted} <= ${capFormatted} cap)`
            );
            if (matchedExpected?.entryId) {
              this.unregisterExpectedListing(matchedExpected.entryId);
            }
          } catch (err) {
            enriched.holdReason = `Auto-confirm failed: ${err.message}`;
            heldList.push(enriched);
            logger.error('confirm', `Failed to auto-confirm ${enriched.id}: ${err.message}`);
          }
        } else {
          if (!isMarket) {
            enriched.holdReason = `Non-market confirmation (${enriched.typeName}) — always held for manual review`;
          } else if (!autoEnabled) {
            enriched.holdReason = 'Auto-confirm is turned OFF';
          } else if (onlyOwnListings && !matchedExpected) {
            enriched.holdReason =
              'Listing does not match a recent Steam Auto-Seller submission — held for safety';
          } else if (parsedUsd === null || !Number.isFinite(parsedUsd)) {
            enriched.holdReason = 'Could not verify Steam listing price — held for safety';
          } else if (priceDisagrees) {
            enriched.holdReason = `Steam confirmation price (${formatCurrencyAmount(
              parsedUsd,
              curInfo
            )}) disagrees with expected listing price (${formatCurrencyAmount(
              matchedExpected.buyerPaysUsd,
              curInfo
            )}) — held for safety`;
          } else {
            enriched.holdReason = `Exceeds ${capFormatted} safety cap (${formatCurrencyAmount(
              effectiveBuyer,
              curInfo
            )})`;
          }
          heldList.push(enriched);
        }
      }

      if (pollEpoch !== this._stateEpoch || pollAccountId !== this.steamClient.activeAccountId) {
        return this.getState();
      }

      // Filter out anything manually responded to while this poll pass was awaiting network responses
      this._pruneRecentlyResponded();
      this.pending = heldList.filter((c) => !this.recentlyRespondedIds.has(c.id));
      this.emit('updated', this.getState());
      return this.getState();
    } catch (err) {
      if (pollEpoch === this._stateEpoch) {
        this.lastError = err.message;
        logger.error('confirm', `Error fetching confirmations: ${err.message}`);
        this.emit('updated', this.getState());
      }
      throw err;
    } finally {
      this.isPolling = false;
    }
  }

  /**
   * Manually confirm or reject a held confirmation from the Web Dashboard.
   */
  async manualRespond(confId, accept = true) {
    const targetId = String(confId);
    const conf = this.pending.find((c) => c.id === targetId);
    if (!conf) {
      throw new Error(`Confirmation "${confId}" not found in pending queue.`);
    }

    if (conf.isDemo) {
      this.demoConfirmations = this.demoConfirmations.filter((c) => c.id !== conf.id);
      this.pending = [...this.demoConfirmations];
    } else {
      await this.steamClient.respondToConfirmation(conf.id, conf.key, accept);
      this.recentlyRespondedIds.set(conf.id, Date.now());
      this._pruneRecentlyResponded();
      this.pending = this.pending.filter((c) => c.id !== conf.id);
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
