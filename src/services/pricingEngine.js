import fs from 'node:fs';
import path from 'node:path';
import { calculateSellerPriceFromBuyer, parseSteamPriceString, usdToCents } from '../utils/steamFees.js';
import { DATA_DIR } from './configStore.js';
import { logger } from './logger.js';

const DEFAULT_PRICE_CACHE_PATH = path.join(DATA_DIR, 'price-cache.json');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const RANGE_DAYS = {
  '7d': 7,
  '30d': 30,
  '90d': 90,
  '365d': 365,
  all: null,
};

/**
 * Parse Steam pricehistory date strings like "Dec 01 2026 01: +0" into epoch ms.
 */
export function parseSteamHistoryDate(dateStr) {
  if (!dateStr || typeof dateStr !== 'string') return NaN;
  const match = dateStr.match(/^([A-Za-z]{3}\s+\d{1,2}\s+\d{4})\s+(\d{1,2}):\s*([+-]\d+)$/);
  if (match) {
    const [, datePart, hourPart] = match;
    const hour = hourPart.padStart(2, '0');
    return Date.parse(`${datePart} ${hour}:00:00 GMT`);
  }
  return Date.parse(dateStr);
}

/**
 * Convert raw Steam pricehistory tuples ([dateStr, medianPrice, volumeStr])
 * into sorted numeric points [{ ts, price, volume }].
 */
export function parseRawHistoryPoints(rawPrices) {
  if (!Array.isArray(rawPrices) || rawPrices.length === 0) return [];
  const points = [];
  for (const row of rawPrices) {
    if (!Array.isArray(row) || row.length < 3) continue;
    const ts = parseSteamHistoryDate(row[0]);
    const price = Number(row[1]);
    const volume = Math.max(1, Number.parseInt(String(row[2]).replace(/,/g, ''), 10) || 1);
    if (!Number.isFinite(ts) || !Number.isFinite(price) || price <= 0) continue;
    points.push({ ts, price: Number(price.toFixed(4)), volume });
  }
  points.sort((a, b) => a.ts - b.ts);
  return points;
}

/**
 * Compute summary statistics for an array of sorted { ts, price, volume } points.
 */
function summarizePoints(points, lookbackDays = null) {
  if (!points || points.length === 0) return null;

  const sortedByPrice = [...points].sort((a, b) => a.price - b.price);
  const min = sortedByPrice[0].price;
  const max = sortedByPrice[sortedByPrice.length - 1].price;

  const trimIdx = Math.min(
    sortedByPrice.length - 1,
    Math.max(0, Math.floor((sortedByPrice.length - 1) * 0.95))
  );
  const trimmedMax = sortedByPrice[trimIdx].price;

  let totalWeighted = 0;
  let totalVolume = 0;
  for (const pt of points) {
    totalWeighted += pt.price * pt.volume;
    totalVolume += pt.volume;
  }
  const avg = totalVolume > 0 ? totalWeighted / totalVolume : max;

  const mid = Math.floor(sortedByPrice.length / 2);
  const median =
    sortedByPrice.length % 2 === 0
      ? (sortedByPrice[mid - 1].price + sortedByPrice[mid].price) / 2
      : sortedByPrice[mid].price;

  const first = points[0].price;
  const latest = points[points.length - 1].price;
  const changeUsd = Number((latest - first).toFixed(2));
  const changePct = first > 0 ? Number((((latest - first) / first) * 100).toFixed(1)) : 0;

  const step = Math.max(1, Math.floor(points.length / 24));
  const sparkline = [];
  for (let i = 0; i < points.length; i += step) {
    sparkline.push(Number(points[i].price.toFixed(3)));
  }

  return {
    lookbackDays,
    dataPoints: points.length,
    totalVolume,
    min: Number(min.toFixed(2)),
    max: Number(max.toFixed(2)),
    trimmedMax: Number(trimmedMax.toFixed(2)),
    avg: Number(avg.toFixed(2)),
    median: Number(median.toFixed(2)),
    first: Number(first.toFixed(2)),
    latest: Number(latest.toFixed(2)),
    changeUsd,
    changePct,
    sparkline,
  };
}

/**
 * Compute pricing metrics from Steam pricehistory tuples: [dateStr, medianPrice, volumeStr]
 * (or already-parsed points [{ ts, price, volume }]).
 */
export function analyzePriceHistory(rawPrices, lookbackDays = 7, nowMs = Date.now()) {
  if (!Array.isArray(rawPrices) || rawPrices.length === 0) {
    return null;
  }

  const allPoints =
    typeof rawPrices[0] === 'object' && !Array.isArray(rawPrices[0]) && rawPrices[0]?.ts
      ? rawPrices
      : parseRawHistoryPoints(rawPrices);

  if (allPoints.length === 0) return null;

  const cutoffMs = nowMs - lookbackDays * 24 * 60 * 60 * 1000;
  let recent = allPoints.filter((pt) => pt.ts >= cutoffMs);

  if (recent.length === 0) {
    recent = allPoints.slice(-10);
  }

  return summarizePoints(recent, lookbackDays);
}

/**
 * Downsample and compute timeframe stats for interactive charts.
 */
export function buildChartSeries(allPoints, rangeKey = '30d', nowMs = Date.now(), maxPoints = 180) {
  if (!Array.isArray(allPoints) || allPoints.length === 0) {
    return { rangeKey, points: [], stats: null };
  }

  const days = RANGE_DAYS[rangeKey] ?? null;
  let filtered = allPoints;
  if (days !== null) {
    const cutoff = nowMs - days * 24 * 60 * 60 * 1000;
    filtered = allPoints.filter((pt) => pt.ts >= cutoff);
    if (filtered.length === 0) {
      filtered = allPoints.slice(-Math.min(12, allPoints.length));
    }
  }

  const stats = summarizePoints(filtered, days);

  // Downsample by bucket if needed while summing volume and keeping bucket avg price
  let chartPoints = filtered;
  if (filtered.length > maxPoints) {
    const bucketSize = filtered.length / maxPoints;
    chartPoints = [];
    for (let i = 0; i < maxPoints; i++) {
      const start = Math.floor(i * bucketSize);
      const end = Math.min(filtered.length, Math.floor((i + 1) * bucketSize));
      if (start >= end) continue;

      let weightedPrice = 0;
      let volSum = 0;
      let lastTs = filtered[end - 1].ts;
      for (let j = start; j < end; j++) {
        weightedPrice += filtered[j].price * filtered[j].volume;
        volSum += filtered[j].volume;
      }
      chartPoints.push({
        ts: lastTs,
        price: Number((weightedPrice / Math.max(1, volSum)).toFixed(3)),
        volume: volSum,
      });
    }
  }

  return {
    rangeKey,
    points: chartPoints,
    stats,
  };
}

/**
 * Determine target buyer price (USD) and Steam fee breakdown using the selected strategy.
 */
export function computeTargetListingPrice(marketData, pricingConfig, publisherFeeRate = 0.10) {
  const strategy = pricingConfig.strategy || 'week_max';
  const minBuyerUsd = Number(pricingConfig.minBuyerPriceUsd ?? 0.03);
  const undercutUsd = Number(pricingConfig.undercutCents ?? 1) / 100;

  let chosenBuyerUsd = null;
  let basisLabel = '';

  const hist = marketData?.history;
  const overview = marketData?.overview;

  if (strategy === 'week_max' && hist) {
    chosenBuyerUsd = pricingConfig.trimOutliers ? hist.trimmedMax : hist.max;
    basisLabel = pricingConfig.trimOutliers
      ? `${hist.lookbackDays}d 95th-pct max`
      : `${hist.lookbackDays}d max`;
  } else if (strategy === 'week_avg' && hist) {
    chosenBuyerUsd = hist.avg;
    basisLabel = `${hist.lookbackDays}d weighted avg`;
  } else if (strategy === 'week_median' && hist) {
    chosenBuyerUsd = hist.median;
    basisLabel = `${hist.lookbackDays}d median`;
  } else if (strategy === 'lowest_undercut' && overview?.lowestPrice) {
    chosenBuyerUsd = Math.max(minBuyerUsd, overview.lowestPrice - undercutUsd);
    basisLabel = `lowest ($${overview.lowestPrice.toFixed(2)}) - $${undercutUsd.toFixed(2)}`;
  } else if (strategy === 'lowest_match' && overview?.lowestPrice) {
    chosenBuyerUsd = overview.lowestPrice;
    basisLabel = `lowest listing`;
  }

  if (chosenBuyerUsd === null || !Number.isFinite(chosenBuyerUsd)) {
    if (overview?.lowestPrice) {
      chosenBuyerUsd = overview.lowestPrice;
      basisLabel = 'fallback: lowest listing';
    } else if (overview?.medianPrice) {
      chosenBuyerUsd = overview.medianPrice;
      basisLabel = 'fallback: median price';
    } else if (hist?.max) {
      chosenBuyerUsd = hist.max;
      basisLabel = `fallback: ${hist.lookbackDays}d max`;
    }
  }

  if (chosenBuyerUsd === null || !Number.isFinite(chosenBuyerUsd)) {
    return null;
  }

  const clampedBuyerUsd = Math.max(minBuyerUsd, chosenBuyerUsd);
  const feeBreakdown = calculateSellerPriceFromBuyer(usdToCents(clampedBuyerUsd), publisherFeeRate);

  return {
    strategy,
    basisLabel,
    ...feeBreakdown,
    history: hist || null,
    overview: overview || null,
  };
}

export class PricingEngine {
  constructor(steamClient, configStore, { cacheFilePath = DEFAULT_PRICE_CACHE_PATH } = {}) {
    this.steamClient = steamClient;
    this.configStore = configStore;
    this.cacheFilePath = cacheFilePath;
    // accountKey -> Map<`${appId}:${marketHashName}`, entry>
    this.accountCaches = new Map();
    this.lastRequestAt = 0;
    this._saveTimer = null;
    this._loadFromDisk();
  }

  getActiveAccountCacheKey() {
    const cfg = this.configStore?.getConfig?.();
    if (cfg?.general?.demoMode) return 'demo';
    return (
      this.steamClient?.activeAccountId ||
      this.configStore?.getActiveAccountId?.() ||
      'default'
    );
  }

  _getBucket(accountKey = null, create = false) {
    const key = String(accountKey || this.getActiveAccountCacheKey());
    let bucket = this.accountCaches.get(key);
    if (!bucket && create) {
      bucket = new Map();
      this.accountCaches.set(key, bucket);
    }
    return bucket || null;
  }

  _loadFromDisk() {
    if (!this.cacheFilePath) return;
    try {
      if (!fs.existsSync(this.cacheFilePath)) return;
      const raw = JSON.parse(fs.readFileSync(this.cacheFilePath, 'utf8'));
      const accountsObj = raw?.accounts && typeof raw.accounts === 'object' ? raw.accounts : {};
      for (const [accKey, accData] of Object.entries(accountsObj)) {
        if (accKey === '__proto__' || accKey === 'constructor' || accKey === 'prototype') continue;
        const itemsObj = accData?.items && typeof accData.items === 'object' ? accData.items : {};
        const bucket = new Map();
        for (const [itemKey, entry] of Object.entries(itemsObj)) {
          if (!entry || typeof entry !== 'object') continue;
          const allPoints = Array.isArray(entry.allPoints) ? entry.allPoints : [];
          bucket.set(itemKey, {
            appId: Number(entry.appId || String(itemKey).split(':')[0] || 0),
            marketHashName: String(entry.marketHashName || String(itemKey).split(':').slice(1).join(':')),
            fetchedAt: Number(entry.fetchedAt || Date.now()),
            currency: Number(entry.currency || 1),
            allPoints,
            overview: entry.overview || null,
            hasHistory: Boolean(entry.hasHistory || allPoints.length > 0),
            hasOverview: Boolean(entry.hasOverview || entry.overview),
          });
        }
        if (bucket.size > 0) {
          this.accountCaches.set(accKey, bucket);
        }
      }
    } catch (err) {
      logger.warn('pricing', `Could not load saved price cache: ${err.message}`);
    }
  }

  _scheduleSave() {
    if (!this.cacheFilePath) return;
    if (this._saveTimer) clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.flushToDisk();
    }, 350);
  }

  flushToDisk() {
    if (this._saveTimer) {
      clearTimeout(this._saveTimer);
      this._saveTimer = null;
    }
    if (!this.cacheFilePath) return;
    try {
      const dir = path.dirname(this.cacheFilePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      const accounts = {};
      for (const [accKey, bucket] of this.accountCaches.entries()) {
        if (accKey === 'demo' || bucket.size === 0) continue;
        const items = {};
        for (const [itemKey, entry] of bucket.entries()) {
          items[itemKey] = {
            appId: entry.appId,
            marketHashName: entry.marketHashName,
            fetchedAt: entry.fetchedAt,
            currency: entry.currency,
            hasHistory: Boolean(entry.hasHistory),
            hasOverview: Boolean(entry.hasOverview),
            overview: entry.overview || null,
            allPoints: Array.isArray(entry.allPoints) ? entry.allPoints : [],
          };
        }
        accounts[accKey] = { items };
      }

      const payload = JSON.stringify({ version: 1, updatedAt: new Date().toISOString(), accounts });
      const tmpPath = `${this.cacheFilePath}.tmp`;
      fs.writeFileSync(tmpPath, payload, { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, this.cacheFilePath);
    } catch (err) {
      logger.warn('pricing', `Could not save price cache: ${err.message}`);
    }
  }

  clearCache(accountKey = null) {
    if (accountKey === '__all__') {
      this.accountCaches.clear();
    } else {
      const key = String(accountKey || this.getActiveAccountCacheKey());
      this.accountCaches.delete(key);
    }
    this.flushToDisk();
  }

  deleteAccountCache(accountKey) {
    if (!accountKey) return;
    if (this.accountCaches.delete(String(accountKey))) {
      this.flushToDisk();
    }
  }

  /**
   * Delete saved price & trend data for a single sold-out item on the active (or given) account.
   */
  deleteItem(appId, marketHashName, accountKey = null) {
    const bucket = this._getBucket(accountKey, false);
    if (!bucket) return false;
    const itemKey = `${appId}:${marketHashName}`;
    const existed = bucket.delete(itemKey);
    if (existed) {
      if (bucket.size === 0) {
        this.accountCaches.delete(String(accountKey || this.getActiveAccountCacheKey()));
      }
      this.flushToDisk();
    }
    return existed;
  }

  /**
   * Automatically remove saved prices & trends for any item the active account no longer owns
   * within games whose inventories loaded cleanly (never touches other accounts or errored games).
   */
  pruneUnownedItems({ accountKey = null, loadedAppIds = [], ownedKeys = new Set() } = {}) {
    const key = String(accountKey || this.getActiveAccountCacheKey());
    if (key === 'demo') return { removedCount: 0, removedNames: [] };
    const bucket = this.accountCaches.get(key);
    if (!bucket || !Array.isArray(loadedAppIds) || loadedAppIds.length === 0) {
      return { removedCount: 0, removedNames: [] };
    }

    const loadedSet = new Set(loadedAppIds.map((id) => Number(id)));
    const ownedSet = ownedKeys instanceof Set ? ownedKeys : new Set(ownedKeys);
    const removedNames = [];

    for (const [itemKey, entry] of Array.from(bucket.entries())) {
      const entryAppId = Number(entry.appId || String(itemKey).split(':')[0] || 0);
      if (!loadedSet.has(entryAppId)) continue;
      if (!ownedSet.has(itemKey)) {
        bucket.delete(itemKey);
        removedNames.push(entry.marketHashName || itemKey);
      }
    }

    if (removedNames.length > 0) {
      if (bucket.size === 0) {
        this.accountCaches.delete(key);
      }
      this.flushToDisk();
      logger.info(
        'pricing',
        `Deleted saved price & trend history for ${removedNames.length} sold-out item(s): ${removedNames
          .slice(0, 5)
          .join(', ')}${removedNames.length > 5 ? '...' : ''}`
      );
    }

    return { removedCount: removedNames.length, removedNames };
  }

  async _rateLimitWait() {
    const delayMs = this.configStore.getConfig().general.priceLookupDelayMs || 3200;
    const elapsed = Date.now() - this.lastRequestAt;
    if (elapsed < delayMs) {
      await sleep(delayMs - elapsed);
    }
    this.lastRequestAt = Date.now();
  }

  /**
   * Synchronously read saved market summary (even across restarts!) without hitting Steam.
   */
  getCachedSummary(appId, marketHashName, lookbackDays = null, { requireFresh = false } = {}) {
    const config = this.configStore.getConfig();
    const days = lookbackDays ?? config.pricing.lookbackDays ?? 7;
    const ttlMs = (config.general.priceCacheTtlMinutes || 30) * 60 * 1000;
    const bucket = this._getBucket(null, false);
    if (!bucket) return null;

    const entry = bucket.get(`${appId}:${marketHashName}`);
    if (!entry) return null;
    if (!config.general.demoMode && entry.currency && entry.currency !== (config.general.currency || 1)) {
      return null;
    }

    const isStale = Date.now() - entry.fetchedAt >= ttlMs;
    if (requireFresh && isStale) {
      return null;
    }

    const history = entry.allPoints.length > 0 ? analyzePriceHistory(entry.allPoints, days) : null;
    return {
      history,
      overview: entry.overview,
      hasFullHistory: entry.allPoints.length > 0,
      fetchedAt: new Date(entry.fetchedAt).toISOString(),
      isStale,
    };
  }

  /**
   * Fetch Steam Market price history and/or overview with persistent per-account caching & rate limiting.
   */
  async getMarketData(
    appId,
    marketHashName,
    { needHistory = true, needOverview = true, demoPriceHint = null, lookbackDays = null, forceRefresh = false } = {}
  ) {
    const config = this.configStore.getConfig();
    const days = lookbackDays ?? config.pricing.lookbackDays ?? 7;
    const cacheKey = `${appId}:${marketHashName}`;
    const ttlMs = (config.general.priceCacheTtlMinutes || 30) * 60 * 1000;
    const currency = config.general.currency || 1;
    const accKey = this.getActiveAccountCacheKey();
    const bucket = this._getBucket(accKey, true);

    const prevEntry = bucket.get(cacheKey);
    const sameCurrency = !prevEntry?.currency || prevEntry.currency === currency || config.general.demoMode;
    const isFresh = Boolean(
      !forceRefresh && prevEntry && sameCurrency && Date.now() - prevEntry.fetchedAt < ttlMs
    );

    // Demo Mode: synthesize realistic 365-day history without hitting Steam servers
    if (config.general.demoMode) {
      let entry = prevEntry;
      if (!isFresh || !entry?.hasHistory) {
        entry = {
          appId: Number(appId),
          marketHashName,
          currency,
          ...this._buildDemoCacheEntry(marketHashName, demoPriceHint),
        };
        bucket.set(cacheKey, entry);
      }
      return {
        history: analyzePriceHistory(entry.allPoints, days),
        overview: entry.overview,
        allPoints: entry.allPoints,
        hasFullHistory: entry.allPoints.length > 0,
        fetchedAt: new Date(entry.fetchedAt).toISOString(),
      };
    }

    let entry = isFresh
      ? prevEntry
      : {
          appId: Number(appId),
          marketHashName,
          currency,
          fetchedAt: Date.now(),
          allPoints: [],
          overview: null,
          hasHistory: false,
          hasOverview: false,
        };

    let updated = false;

    if (needHistory && !entry.hasHistory && this.steamClient.isLoggedIn()) {
      try {
        await this._rateLimitWait();
        const rawHist = await this.steamClient.fetchPriceHistory(appId, marketHashName);
        if (rawHist?.success && Array.isArray(rawHist.prices)) {
          entry.allPoints = parseRawHistoryPoints(rawHist.prices);
          entry.hasHistory = true;
          updated = true;
        }
      } catch (err) {
        logger.warn('pricing', `Price history failed for "${marketHashName}": ${err.message}`);
      }
    }

    if ((needOverview || entry.allPoints.length === 0) && !entry.hasOverview) {
      try {
        await this._rateLimitWait();
        const rawOverview = await this.steamClient.fetchPriceOverview(appId, marketHashName, currency);
        if (rawOverview?.success) {
          entry.overview = {
            lowestPrice: parseSteamPriceString(rawOverview.lowest_price),
            medianPrice: parseSteamPriceString(rawOverview.median_price),
            volume24h: Number.parseInt(String(rawOverview.volume || '0').replace(/,/g, ''), 10) || 0,
          };
          entry.hasOverview = true;
          updated = true;
        }
      } catch (err) {
        logger.warn('pricing', `Price overview failed for "${marketHashName}": ${err.message}`);
      }
    }

    // If Steam refresh failed (e.g. offline/429), fall back to previously saved disk data instead of losing it
    if (!updated && !isFresh && prevEntry && sameCurrency) {
      entry = prevEntry;
    } else if (updated) {
      entry.fetchedAt = Date.now();
      entry.currency = currency;
      bucket.set(cacheKey, entry);
      this._scheduleSave();
    }

    return {
      history: entry.allPoints.length > 0 ? analyzePriceHistory(entry.allPoints, days) : null,
      overview: entry.overview,
      allPoints: entry.allPoints,
      hasFullHistory: entry.allPoints.length > 0,
      fetchedAt: new Date(entry.fetchedAt).toISOString(),
    };
  }

  /**
   * Fetch full interactive chart history across timeframes for the Inventory Explorer.
   */
  async getDetailedHistory(
    appId,
    marketHashName,
    { demoPriceHint = null, publisherFeeRate = 0.10, lookbackDays = 7 } = {}
  ) {
    const data = await this.getMarketData(appId, marketHashName, {
      needHistory: true,
      needOverview: true,
      demoPriceHint,
      lookbackDays,
    });

    const now = Date.now();
    const allPoints = data.allPoints || [];
    const timeframes = {
      '7d': buildChartSeries(allPoints, '7d', now),
      '30d': buildChartSeries(allPoints, '30d', now),
      '90d': buildChartSeries(allPoints, '90d', now),
      '365d': buildChartSeries(allPoints, '365d', now),
      all: buildChartSeries(allPoints, 'all', now),
    };

    const refBuyerUsd =
      timeframes['7d'].stats?.max ??
      data.overview?.lowestPrice ??
      data.overview?.medianPrice ??
      null;

    const feePreview =
      refBuyerUsd !== null
        ? calculateSellerPriceFromBuyer(usdToCents(Math.max(0.03, refBuyerUsd)), publisherFeeRate)
        : null;

    return {
      appId: Number(appId),
      marketHashName,
      fetchedAt: data.fetchedAt,
      overview: data.overview,
      timeframes,
      feePreview,
    };
  }

  /**
   * Synthesize realistic 1-year history in Demo Mode so all timeframes (7D/30D/90D/1Y/All) render well.
   */
  _buildDemoCacheEntry(marketHashName, demoPriceHint) {
    const base = Number(demoPriceHint?.base ?? 0.08);
    const spread = Number(demoPriceHint?.spread ?? 0.35);
    const now = Date.now();
    const hourMs = 60 * 60 * 1000;
    const dayMs = 24 * hourMs;

    let seed = 0;
    for (let i = 0; i < marketHashName.length; i++) {
      seed = (seed * 31 + marketHashName.charCodeAt(i)) % 10000;
    }

    const drift = ((seed % 21) - 10) * 0.015; // slight upward or downward long-term drift
    const allPoints = [];

    const makePoint = (ts, stepIndex, totalSteps) => {
      const progress = stepIndex / Math.max(1, totalSteps);
      const longWave = Math.sin(progress * Math.PI * 3.5 + seed) * spread * 0.45;
      const medWave = Math.sin(progress * Math.PI * 14 + seed * 0.7) * spread * 0.22;
      const microWave = Math.cos(stepIndex * 0.9 + seed) * spread * 0.14;
      const trend = (progress - 0.5) * drift;
      const multiplier = Math.max(0.45, 1 + trend + longWave + medWave + microWave);
      const price = Math.max(0.03, Number((base * multiplier).toFixed(2)));
      const volume = Math.max(1, Math.round(18 + Math.abs(Math.sin(stepIndex + seed)) * 95));
      return { ts, price, volume };
    };

    // Days 365 -> 15 ago: daily points
    let idx = 0;
    const totalExpected = 351 + 14 * 4;
    for (let d = 365; d >= 15; d--) {
      allPoints.push(makePoint(now - d * dayMs, idx++, totalExpected));
    }
    // Last 14 days: 6-hour points
    for (let h = 14 * 24; h >= 0; h -= 6) {
      allPoints.push(makePoint(now - h * hourMs, idx++, totalExpected));
    }

    const hist7d = analyzePriceHistory(allPoints, 7, now);
    const latest = allPoints[allPoints.length - 1]?.price ?? base;
    const lowestPrice = Math.max(0.03, Number((latest * 0.97).toFixed(2)));

    return {
      fetchedAt: now,
      allPoints,
      hasHistory: true,
      hasOverview: true,
      overview: {
        lowestPrice,
        medianPrice: hist7d?.median ?? latest,
        volume24h: Math.round((hist7d?.totalVolume || 40) / 7),
      },
    };
  }
}
