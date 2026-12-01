import { calculateSellerPriceFromBuyer, parseSteamPriceString, usdToCents } from '../utils/steamFees.js';
import { logger } from './logger.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Parse Steam pricehistory date strings like "Dec 01 2026 01: +0" into epoch ms.
 */
export function parseSteamHistoryDate(dateStr) {
  if (!dateStr || typeof dateStr !== 'string') return NaN;
  // Format: "Mon DD YYYY HH: +0"
  const match = dateStr.match(/^([A-Za-z]{3}\s+\d{1,2}\s+\d{4})\s+(\d{1,2}):\s*([+-]\d+)$/);
  if (match) {
    const [, datePart, hourPart] = match;
    const hour = hourPart.padStart(2, '0');
    return Date.parse(`${datePart} ${hour}:00:00 GMT`);
  }
  return Date.parse(dateStr);
}

/**
 * Compute pricing metrics from Steam pricehistory tuples: [dateStr, medianPrice, volumeStr]
 */
export function analyzePriceHistory(rawPrices, lookbackDays = 7, nowMs = Date.now()) {
  if (!Array.isArray(rawPrices) || rawPrices.length === 0) {
    return null;
  }

  const cutoffMs = nowMs - lookbackDays * 24 * 60 * 60 * 1000;
  const recent = [];

  for (const row of rawPrices) {
    if (!Array.isArray(row) || row.length < 3) continue;
    const ts = parseSteamHistoryDate(row[0]);
    const price = Number(row[1]);
    const volume = Math.max(1, Number.parseInt(String(row[2]).replace(/,/g, ''), 10) || 1);

    if (!Number.isFinite(ts) || !Number.isFinite(price) || price <= 0) continue;
    if (ts >= cutoffMs) {
      recent.push({ ts, price, volume });
    }
  }

  if (recent.length === 0) {
    // Fallback to the last 10 available data points if item hasn't sold in lookbackDays
    const fallbackSlice = rawPrices.slice(-10);
    for (const row of fallbackSlice) {
      const ts = parseSteamHistoryDate(row[0]);
      const price = Number(row[1]);
      const volume = Math.max(1, Number.parseInt(String(row[2]).replace(/,/g, ''), 10) || 1);
      if (Number.isFinite(price) && price > 0) {
        recent.push({ ts: Number.isFinite(ts) ? ts : nowMs, price, volume });
      }
    }
  }

  if (recent.length === 0) return null;

  recent.sort((a, b) => a.ts - b.ts);

  const sortedByPrice = [...recent].sort((a, b) => a.price - b.price);
  const min = sortedByPrice[0].price;
  const max = sortedByPrice[sortedByPrice.length - 1].price;

  // 95th percentile trimmed max (ignores single-sale price spikes)
  const trimIdx = Math.min(
    sortedByPrice.length - 1,
    Math.max(0, Math.floor((sortedByPrice.length - 1) * 0.95))
  );
  const trimmedMax = sortedByPrice[trimIdx].price;

  // Volume-weighted average
  let totalWeighted = 0;
  let totalVolume = 0;
  for (const pt of recent) {
    totalWeighted += pt.price * pt.volume;
    totalVolume += pt.volume;
  }
  const avg = totalVolume > 0 ? totalWeighted / totalVolume : max;

  // Median price
  const mid = Math.floor(sortedByPrice.length / 2);
  const median =
    sortedByPrice.length % 2 === 0
      ? (sortedByPrice[mid - 1].price + sortedByPrice[mid].price) / 2
      : sortedByPrice[mid].price;

  // Downsample up to 24 sparkline points for compact dashboard charts
  const step = Math.max(1, Math.floor(recent.length / 24));
  const sparkline = [];
  for (let i = 0; i < recent.length; i += step) {
    sparkline.push(Number(recent[i].price.toFixed(3)));
  }

  return {
    lookbackDays,
    dataPoints: recent.length,
    totalVolume,
    min: Number(min.toFixed(2)),
    max: Number(max.toFixed(2)),
    trimmedMax: Number(trimmedMax.toFixed(2)),
    avg: Number(avg.toFixed(2)),
    median: Number(median.toFixed(2)),
    sparkline,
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

  // Graceful fallback if primary source wasn't available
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
    this.cache = new Map(); // key: `${appId}:${marketHashName}` -> { fetchedAt, data }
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
   * Fetch Steam Market price history and/or overview with caching & rate limiting.
   */
  async getMarketData(appId, marketHashName, { needHistory = true, needOverview = true, demoPriceHint = null } = {}) {
    const config = this.configStore.getConfig();
    const cacheKey = `${appId}:${marketHashName}:${config.pricing.lookbackDays}`;
    const ttlMs = (config.general.priceCacheTtlMinutes || 30) * 60 * 1000;

    const cached = this.cache.get(cacheKey);
    if (cached && Date.now() - cached.fetchedAt < ttlMs) {
      return cached.data;
    }

    // Demo Mode: synthesize realistic 7-day history without hitting Steam servers
    if (config.general.demoMode) {
      const data = this._buildDemoMarketData(marketHashName, demoPriceHint, config.pricing.lookbackDays);
      this.cache.set(cacheKey, { fetchedAt: Date.now(), data });
      return data;
    }

    const currency = config.general.currency || 1;
    let history = null;
    let overview = null;

    if (needHistory && this.steamClient.isLoggedIn()) {
      try {
        await this._rateLimitWait();
        const rawHist = await this.steamClient.fetchPriceHistory(appId, marketHashName);
        if (rawHist?.success && Array.isArray(rawHist.prices)) {
          history = analyzePriceHistory(rawHist.prices, config.pricing.lookbackDays);
        }
      } catch (err) {
        logger.warn('pricing', `Price history failed for "${marketHashName}": ${err.message}`);
      }
    }

    if (needOverview || !history) {
      try {
        await this._rateLimitWait();
        const rawOverview = await this.steamClient.fetchPriceOverview(appId, marketHashName, currency);
        if (rawOverview?.success) {
          overview = {
            lowestPrice: parseSteamPriceString(rawOverview.lowest_price),
            medianPrice: parseSteamPriceString(rawOverview.median_price),
            volume24h: Number.parseInt(String(rawOverview.volume || '0').replace(/,/g, ''), 10) || 0,
          };
        }
      } catch (err) {
        logger.warn('pricing', `Price overview failed for "${marketHashName}": ${err.message}`);
      }
    }

    const data = { history, overview, fetchedAt: new Date().toISOString() };
    this.cache.set(cacheKey, { fetchedAt: Date.now(), data });
    return data;
  }

  _buildDemoMarketData(marketHashName, demoPriceHint, lookbackDays = 7) {
    const base = Number(demoPriceHint?.base ?? 0.08);
    const spread = Number(demoPriceHint?.spread ?? 0.35);
    const now = Date.now();
    const rawPrices = [];
    const points = Math.max(14, lookbackDays * 4);

    // Deterministic pseudo-random wave per item name so previews stay consistent
    let seed = 0;
    for (let i = 0; i < marketHashName.length; i++) {
      seed = (seed * 31 + marketHashName.charCodeAt(i)) % 10000;
    }

    for (let i = points; i >= 0; i--) {
      const ts = now - i * ((lookbackDays * 24 * 60 * 60 * 1000) / points);
      const wave = Math.sin((i + seed) * 0.65) * 0.5 + 0.5;
      const price = Math.max(0.03, Number((base * (1 - spread * 0.3 + wave * spread)).toFixed(2)));
      const vol = 15 + ((seed + i * 7) % 120);
      const d = new Date(ts);
      const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
      const dateStr = `${months[d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2, '0')} ${d.getUTCFullYear()} ${String(d.getUTCHours()).padStart(2, '0')}: +0`;
      rawPrices.push([dateStr, price, String(vol)]);
    }

    const history = analyzePriceHistory(rawPrices, lookbackDays, now);
    const lowestPrice = Math.max(0.03, Number((history.median * 0.96).toFixed(2)));
    return {
      history,
      overview: {
        lowestPrice,
        medianPrice: history.median,
        volume24h: Math.round(history.totalVolume / Math.max(1, lookbackDays)),
      },
      fetchedAt: new Date().toISOString(),
    };
  }
}
