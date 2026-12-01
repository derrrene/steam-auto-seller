import { calculateSellerPriceFromBuyer, parseSteamPriceString, usdToCents } from '../utils/steamFees.js';
import { logger } from './logger.js';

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
  constructor(steamClient, configStore) {
    this.steamClient = steamClient;
    this.configStore = configStore;
    // key: `${appId}:${marketHashName}` -> { fetchedAt, allPoints, overview, hasHistory, hasOverview }
    this.cache = new Map();
    this.lastRequestAt = 0;
  }

  clearCache() {
    this.cache.clear();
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
   * Synchronously read cached market summary (if fresh) without hitting Steam.
   */
  getCachedSummary(appId, marketHashName, lookbackDays = null) {
    const config = this.configStore.getConfig();
    const days = lookbackDays ?? config.pricing.lookbackDays ?? 7;
    const ttlMs = (config.general.priceCacheTtlMinutes || 30) * 60 * 1000;
    const entry = this.cache.get(`${appId}:${marketHashName}`);
    if (!entry || Date.now() - entry.fetchedAt >= ttlMs) {
      return null;
    }
    const history = entry.allPoints.length > 0 ? analyzePriceHistory(entry.allPoints, days) : null;
    return {
      history,
      overview: entry.overview,
      hasFullHistory: entry.allPoints.length > 0,
      fetchedAt: new Date(entry.fetchedAt).toISOString(),
    };
  }

  /**
   * Fetch Steam Market price history and/or overview with caching & rate limiting.
   */
  async getMarketData(
    appId,
    marketHashName,
    { needHistory = true, needOverview = true, demoPriceHint = null, lookbackDays = null } = {}
  ) {
    const config = this.configStore.getConfig();
    const days = lookbackDays ?? config.pricing.lookbackDays ?? 7;
    const cacheKey = `${appId}:${marketHashName}`;
    const ttlMs = (config.general.priceCacheTtlMinutes || 30) * 60 * 1000;

    let entry = this.cache.get(cacheKey);
    const isFresh = entry && Date.now() - entry.fetchedAt < ttlMs;

    if (!isFresh) {
      entry = {
        fetchedAt: Date.now(),
        allPoints: [],
        overview: null,
        hasHistory: false,
        hasOverview: false,
      };
    }

    // Demo Mode: synthesize realistic 365-day history without hitting Steam servers
    if (config.general.demoMode) {
      if (!isFresh || !entry.hasHistory) {
        entry = this._buildDemoCacheEntry(marketHashName, demoPriceHint);
        this.cache.set(cacheKey, entry);
      }
      return {
        history: analyzePriceHistory(entry.allPoints, days),
        overview: entry.overview,
        allPoints: entry.allPoints,
        hasFullHistory: entry.allPoints.length > 0,
        fetchedAt: new Date(entry.fetchedAt).toISOString(),
      };
    }

    const currency = config.general.currency || 1;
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

    if (updated || !isFresh) {
      entry.fetchedAt = Date.now();
      this.cache.set(cacheKey, entry);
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
