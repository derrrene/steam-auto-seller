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

/**
 * Given what the seller receives (in integer cents), compute fees and total buyer price.
 */
export function calculateBuyerPriceFromSeller(sellerReceivesCents, publisherFeeRate = DEFAULT_PUBLISHER_FEE_RATE) {
  const seller = Math.max(1, Math.round(sellerReceivesCents));
  const steamFeeCents = Math.max(Math.floor(seller * STEAM_FEE_RATE), MIN_FEE_CENTS);
  const publisherFeeCents =
    publisherFeeRate > 0 ? Math.max(Math.floor(seller * publisherFeeRate), MIN_FEE_CENTS) : 0;
  const totalFeeCents = steamFeeCents + publisherFeeCents;
  const buyerPaysCents = seller + totalFeeCents;

  return {
    sellerReceivesCents: seller,
    steamFeeCents,
    publisherFeeCents,
    totalFeeCents,
    buyerPaysCents,
    sellerReceivesUsd: Number((seller / 100).toFixed(2)),
    buyerPaysUsd: Number((buyerPaysCents / 100).toFixed(2)),
    totalFeeUsd: Number((totalFeeCents / 100).toFixed(2)),
  };
}

/**
 * Given a target buyer-pays price (in integer cents), find the highest seller-receives
 * integer cent value whose total buyer price is <= targetBuyerCents (with a floor of 1 cent seller / 3 cents buyer).
 */
export function calculateSellerPriceFromBuyer(targetBuyerCents, publisherFeeRate = DEFAULT_PUBLISHER_FEE_RATE) {
  const minPossible = calculateBuyerPriceFromSeller(1, publisherFeeRate);
  const target = Math.max(minPossible.buyerPaysCents, Math.round(targetBuyerCents));

  let estimate = Math.max(1, Math.floor(target / (1 + STEAM_FEE_RATE + publisherFeeRate)));
  let calc = calculateBuyerPriceFromSeller(estimate, publisherFeeRate);

  // Step upward while still under target
  while (calc.buyerPaysCents < target) {
    const next = calculateBuyerPriceFromSeller(estimate + 1, publisherFeeRate);
    if (next.buyerPaysCents > target) {
      break;
    }
    estimate += 1;
    calc = next;
  }

  // Step downward if estimate overshot due to minimum fee rounding
  while (calc.buyerPaysCents > target && estimate > 1) {
    estimate -= 1;
    calc = calculateBuyerPriceFromSeller(estimate, publisherFeeRate);
  }

  return calc;
}

/**
 * Helper to convert a USD float (e.g. 0.14) to integer cents safely.
 */
export function usdToCents(usd) {
  return Math.round(Number(usd) * 100);
}

/**
 * Parse a Steam formatted price string like "$0.14", "$1,234.56", "0,14€" into a float.
 */
export function parseSteamPriceString(str) {
  if (typeof str === 'number' && Number.isFinite(str)) return str;
  if (!str || typeof str !== 'string') return null;

  // Strip currency symbols and whitespace
  const cleaned = str.replace(/[^0-9.,]/g, '').trim();
  if (!cleaned) return null;

  // Handle European comma decimals (e.g. "0,14" or "1.234,56") vs US ("1,234.56")
  let normalized = cleaned;
  const lastComma = cleaned.lastIndexOf(',');
  const lastDot = cleaned.lastIndexOf('.');
  if (lastComma > lastDot) {
    normalized = cleaned.replace(/\./g, '').replace(',', '.');
  } else {
    normalized = cleaned.replace(/,/g, '');
  }

  const val = Number.parseFloat(normalized);
  return Number.isFinite(val) ? val : null;
}
