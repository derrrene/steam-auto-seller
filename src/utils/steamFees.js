/**
 * Exact Steam Community Market fee calculation matching Valve's Economy_Market JS.
 *
 * When listing an item via POST https://steamcommunity.com/market/sellitem/,
 * Steam expects `price` in integer cents representing what the SELLER RECEIVES.
 * Buyers see `sellerReceives + steamFee + publisherFee`.
 */

const STEAM_FEE_RATE = 0.05; // 5% Steam transaction fee
const DEFAULT_PUBLISHER_FEE_RATE = 0.10; // 10% game/publisher fee (CS2, Steam, Banana, etc.)
const MIN_FEE_CENTS = 1; // $0.01 minimum per fee component
const MAX_TARGET_BUYER_CENTS = 1_000_000_000; // $10,000,000 ceiling (prevents float-precision infinite loops)
const MAX_LOOP_ITERATIONS = 1000;

function resolveCurrencyStepAndFee(currencyInfo = null) {
  const isZeroDecimal = currencyInfo && Number(currencyInfo.decimals) === 0;
  const decimals = isZeroDecimal ? 0 : Number.isInteger(currencyInfo?.decimals) ? currencyInfo.decimals : 2;
  const explicitStep = Number(currencyInfo?.walletCurrencyIncrement);
  const step = isZeroDecimal
    ? Number.isFinite(explicitStep) && explicitStep > 0
      ? Math.round(explicitStep)
      : 100
    : 1;
  const explicitMinFee = Number(currencyInfo?.walletFeeMinimum);
  const minFee =
    Number.isFinite(explicitMinFee) && explicitMinFee > 0
      ? Math.round(explicitMinFee)
      : isZeroDecimal
      ? step
      : MIN_FEE_CENTS;
  return { isZeroDecimal, decimals, step, minFee };
}

/**
 * Given what the seller receives (in integer minor units / cents), compute fees and total buyer price.
 */
export function calculateBuyerPriceFromSeller(
  sellerReceivesCents,
  publisherFeeRate = DEFAULT_PUBLISHER_FEE_RATE,
  currencyInfo = null
) {
  if (typeof sellerReceivesCents !== 'number' || !Number.isFinite(sellerReceivesCents)) {
    throw new RangeError('sellerReceivesCents must be a finite number.');
  }
  const feeRate = Number.isFinite(publisherFeeRate) && publisherFeeRate >= 0 ? publisherFeeRate : DEFAULT_PUBLISHER_FEE_RATE;
  const { decimals, step, minFee } = resolveCurrencyStepAndFee(currencyInfo);

  const clampedSeller = Math.min(MAX_TARGET_BUYER_CENTS, Math.max(step, Math.round(sellerReceivesCents)));
  const seller = step > 1 ? Math.max(step, Math.round(clampedSeller / step) * step) : clampedSeller;

  const rawSteamFee =
    step > 1 ? Math.floor((seller * STEAM_FEE_RATE) / step) * step : Math.floor(seller * STEAM_FEE_RATE);
  const steamFeeCents = Math.max(rawSteamFee, minFee);

  const rawPubFee =
    feeRate > 0
      ? step > 1
        ? Math.floor((seller * feeRate) / step) * step
        : Math.floor(seller * feeRate)
      : 0;
  const publisherFeeCents = feeRate > 0 ? Math.max(rawPubFee, minFee) : 0;

  const totalFeeCents = steamFeeCents + publisherFeeCents;
  const buyerPaysCents = seller + totalFeeCents;

  return {
    sellerReceivesCents: seller,
    steamFeeCents,
    publisherFeeCents,
    totalFeeCents,
    buyerPaysCents,
    sellerReceivesUsd: Number((seller / 100).toFixed(decimals)),
    buyerPaysUsd: Number((buyerPaysCents / 100).toFixed(decimals)),
    totalFeeUsd: Number((totalFeeCents / 100).toFixed(decimals)),
  };
}

/**
 * Given a target buyer-pays price (in integer minor units / cents), find the highest seller-receives
 * integer value whose total buyer price is <= targetBuyerCents (with a floor of 1 minor unit / 1 step).
 */
export function calculateSellerPriceFromBuyer(
  targetBuyerCents,
  publisherFeeRate = DEFAULT_PUBLISHER_FEE_RATE,
  currencyInfo = null
) {
  if (typeof targetBuyerCents !== 'number' || !Number.isFinite(targetBuyerCents) || targetBuyerCents < 0) {
    throw new RangeError('targetBuyerCents must be a finite non-negative number.');
  }
  const feeRate = Number.isFinite(publisherFeeRate) && publisherFeeRate >= 0 ? publisherFeeRate : DEFAULT_PUBLISHER_FEE_RATE;
  const { step } = resolveCurrencyStepAndFee(currencyInfo);

  const minPossible = calculateBuyerPriceFromSeller(step, feeRate, currencyInfo);
  const capped = Math.min(MAX_TARGET_BUYER_CENTS, Math.round(targetBuyerCents));
  const alignedTarget = step > 1 ? Math.floor(capped / step) * step : capped;
  const target = Math.max(minPossible.buyerPaysCents, alignedTarget);

  let estimate =
    step > 1
      ? Math.max(step, Math.floor(target / (1 + STEAM_FEE_RATE + feeRate) / step) * step)
      : Math.max(1, Math.floor(target / (1 + STEAM_FEE_RATE + feeRate)));
  let calc = calculateBuyerPriceFromSeller(estimate, feeRate, currencyInfo);

  // Step upward while still under target (guarded against infinite loops)
  let upGuard = 0;
  while (calc.buyerPaysCents < target && upGuard < MAX_LOOP_ITERATIONS) {
    upGuard += 1;
    const nextEstimate = estimate + step;
    if (nextEstimate === estimate || nextEstimate > MAX_TARGET_BUYER_CENTS) break;
    const next = calculateBuyerPriceFromSeller(nextEstimate, feeRate, currencyInfo);
    if (next.buyerPaysCents > target) {
      break;
    }
    estimate = nextEstimate;
    calc = next;
  }

  // Step downward if estimate overshot due to minimum fee rounding (guarded against infinite loops)
  let downGuard = 0;
  while (calc.buyerPaysCents > target && estimate > step && downGuard < MAX_LOOP_ITERATIONS) {
    downGuard += 1;
    const prevEstimate = Math.max(step, estimate - step);
    if (prevEstimate === estimate) break;
    estimate = prevEstimate;
    calc = calculateBuyerPriceFromSeller(estimate, feeRate, currencyInfo);
  }

  return calc;
}

/**
 * Helper to convert a currency float (e.g. 0.14 or 150) to integer hundredths safely.
 */
export function usdToCents(usd) {
  const num = Number(usd);
  if (!Number.isFinite(num)) return NaN;
  return Math.round(num * 100);
}

/**
 * Parse a Steam formatted price string like "$0.14", "$1,234.56", "0,14€", "¥ 1,500",
 * "Rp 15.000", "1 500,00 ₽", "1.200.000₫" into a float.
 */
export function parseSteamPriceString(priceStr, currencyInfo = null) {
  if (typeof priceStr === 'number' && Number.isFinite(priceStr)) return priceStr;
  if (!priceStr || typeof priceStr !== 'string') return null;

  // Strip spaces/NBSP/narrow-NBSP/apostrophe grouping separators and non-numeric currency text
  let cleaned = priceStr.replace(/[\s\u00A0\u202F']/g, '').replace(/[^0-9.,]/g, '');
  // Strip trailing separators (e.g. "15,--€" -> "15," -> "15")
  cleaned = cleaned.replace(/[.,]+$/, '');
  if (!cleaned || !/\d/.test(cleaned)) return null;

  const isZeroDecimal = Boolean(currencyInfo && Number(currencyInfo.decimals) === 0);
  if (isZeroDecimal) {
    const val = Number.parseFloat(cleaned.replace(/[.,]/g, ''));
    return Number.isFinite(val) ? val : null;
  }

  const dotCount = (cleaned.match(/\./g) || []).length;
  const commaCount = (cleaned.match(/,/g) || []).length;
  const lastComma = cleaned.lastIndexOf(',');
  const lastDot = cleaned.lastIndexOf('.');

  let normalized = cleaned;

  if (dotCount > 0 && commaCount > 0) {
    // Both '.' and ',' are present: the rightmost separator is decimal UNLESS repeated or a 3-digit group
    if (lastComma > lastDot) {
      const beforeComma = cleaned.slice(0, lastComma).replace(/[.,]/g, '');
      const afterComma = cleaned.slice(lastComma + 1);
      if (commaCount > 1 || (afterComma.length === 3 && !/^0+$/.test(beforeComma))) {
        normalized = cleaned.replace(/[.,]/g, '');
      } else {
        normalized = cleaned.replace(/\./g, '').replace(/,/g, '.');
      }
    } else {
      const beforeDot = cleaned.slice(0, lastDot).replace(/[.,]/g, '');
      const afterDot = cleaned.slice(lastDot + 1);
      if (dotCount > 1 || (afterDot.length === 3 && !/^0+$/.test(beforeDot))) {
        normalized = cleaned.replace(/[.,]/g, '');
      } else {
        normalized = cleaned.replace(/,/g, '');
      }
    }
  } else if (commaCount > 0) {
    // Only commas present
    const beforeComma = cleaned.slice(0, lastComma);
    const afterComma = cleaned.slice(lastComma + 1);
    if (commaCount > 1 || (afterComma.length === 3 && !/^0+$/.test(beforeComma))) {
      normalized = cleaned.replace(/,/g, '');
    } else {
      normalized = cleaned.replace(/,/g, '.');
    }
  } else if (dotCount > 0) {
    // Only dots present
    const beforeDot = cleaned.slice(0, lastDot);
    const afterDot = cleaned.slice(lastDot + 1);
    if (dotCount > 1 || (afterDot.length === 3 && !/^0+$/.test(beforeDot))) {
      normalized = cleaned.replace(/\./g, '');
    } else {
      normalized = cleaned;
    }
  }

  const val = Number.parseFloat(normalized);
  return Number.isFinite(val) ? val : null;
}
