import { parseSteamPriceString } from './steamFees.js';

/**
 * Steam ECurrencyCode mapping -> ISO code, display symbol, and decimal precision.
 * Reference: Steamworks ECurrencyCode enum.
 */

export const STEAM_CURRENCIES = {
  1: { id: 1, code: 'USD', symbol: '$', decimals: 2, suffix: false },
  2: { id: 2, code: 'GBP', symbol: '£', decimals: 2, suffix: false },
  3: { id: 3, code: 'EUR', symbol: '€', decimals: 2, suffix: false },
  4: { id: 4, code: 'CHF', symbol: 'CHF ', decimals: 2, suffix: false },
  5: { id: 5, code: 'RUB', symbol: ' ₽', decimals: 2, suffix: true },
  6: { id: 6, code: 'PLN', symbol: ' zł', decimals: 2, suffix: true },
  7: { id: 7, code: 'BRL', symbol: 'R$ ', decimals: 2, suffix: false },
  8: { id: 8, code: 'JPY', symbol: '¥', decimals: 0, suffix: false },
  9: { id: 9, code: 'NOK', symbol: ' kr', decimals: 2, suffix: true },
  10: { id: 10, code: 'IDR', symbol: 'Rp ', decimals: 0, suffix: false },
  11: { id: 11, code: 'MYR', symbol: 'RM ', decimals: 2, suffix: false },
  12: { id: 12, code: 'PHP', symbol: '₱', decimals: 2, suffix: false },
  13: { id: 13, code: 'SGD', symbol: 'S$', decimals: 2, suffix: false },
  14: { id: 14, code: 'THB', symbol: '฿', decimals: 2, suffix: false },
  15: { id: 15, code: 'VND', symbol: '₫', decimals: 0, suffix: true },
  16: { id: 16, code: 'KRW', symbol: '₩', decimals: 0, suffix: false },
  17: { id: 17, code: 'TRY', symbol: '₺', decimals: 2, suffix: false },
  18: { id: 18, code: 'UAH', symbol: '₴', decimals: 2, suffix: true },
  19: { id: 19, code: 'MXN', symbol: 'Mex$', decimals: 2, suffix: false },
  20: { id: 20, code: 'CAD', symbol: 'C$', decimals: 2, suffix: false },
  21: { id: 21, code: 'AUD', symbol: 'A$', decimals: 2, suffix: false },
  22: { id: 22, code: 'NZD', symbol: 'NZ$', decimals: 2, suffix: false },
  23: { id: 23, code: 'CNY', symbol: '¥', decimals: 2, suffix: false },
  24: { id: 24, code: 'INR', symbol: '₹', decimals: 2, suffix: false },
  25: { id: 25, code: 'CLP', symbol: 'CLP$', decimals: 0, suffix: false },
  26: { id: 26, code: 'PEN', symbol: 'S/', decimals: 2, suffix: false },
  27: { id: 27, code: 'COP', symbol: 'COL$', decimals: 0, suffix: false },
  28: { id: 28, code: 'ZAR', symbol: 'R ', decimals: 2, suffix: false },
  29: { id: 29, code: 'HKD', symbol: 'HK$', decimals: 2, suffix: false },
  30: { id: 30, code: 'TWD', symbol: 'NT$', decimals: 0, suffix: false },
  31: { id: 31, code: 'SAR', symbol: ' SR', decimals: 2, suffix: true },
  32: { id: 32, code: 'AED', symbol: ' AED', decimals: 2, suffix: true },
  34: { id: 34, code: 'ARS', symbol: 'ARS$', decimals: 2, suffix: false },
  35: { id: 35, code: 'ILS', symbol: '₪', decimals: 2, suffix: false },
  37: { id: 37, code: 'KZT', symbol: '₸', decimals: 2, suffix: true },
  38: { id: 38, code: 'KWD', symbol: ' KD', decimals: 2, suffix: true },
  39: { id: 39, code: 'QAR', symbol: ' QR', decimals: 2, suffix: true },
  40: { id: 40, code: 'CRC', symbol: '₡', decimals: 0, suffix: false },
  41: { id: 41, code: 'UYU', symbol: '$U', decimals: 2, suffix: false },
};

export const COUNTRY_TO_CURRENCY_ID = {
  US: 1, PR: 1, GU: 1, VI: 1,
  GB: 2, UK: 2,
  DE: 3, FR: 3, NL: 3, BE: 3, ES: 3, IT: 3, PT: 3, AT: 3, FI: 3, IE: 3, GR: 3, SK: 3, SI: 3, EE: 3, LV: 3, LT: 3, LU: 3, MT: 3, CY: 3, HR: 3, SE: 3, DK: 3, CZ: 3, HU: 3, RO: 3, BG: 3,
  CH: 4, LI: 4,
  RU: 5,
  PL: 6,
  BR: 7,
  JP: 8,
  NO: 9,
  ID: 10,
  MY: 11,
  PH: 12,
  SG: 13,
  TH: 14,
  VN: 15,
  KR: 16,
  TR: 1,
  UA: 18,
  MX: 19,
  CA: 20,
  AU: 21,
  NZ: 22,
  CN: 23,
  IN: 24,
  CL: 25,
  PE: 26,
  CO: 27,
  ZA: 28,
  HK: 29,
  TW: 30,
  SA: 31,
  AE: 32,
  AR: 1,
  IL: 35,
  KZ: 37,
  KW: 38,
  QA: 39,
  CR: 40,
  UY: 41,
};

export function getCurrencyInfo(currencyId) {
  const num = Number(currencyId);
  return STEAM_CURRENCIES[num] || STEAM_CURRENCIES[1];
}

export function getCurrencyByCountry(countryCode) {
  if (!countryCode || typeof countryCode !== 'string') return STEAM_CURRENCIES[1];
  const id = COUNTRY_TO_CURRENCY_ID[countryCode.trim().toUpperCase()] || 1;
  return getCurrencyInfo(id);
}

export function formatCurrencyAmount(amount, currencyInfo = STEAM_CURRENCIES[1]) {
  if (amount === null || amount === undefined || !Number.isFinite(Number(amount))) return '—';
  const info = typeof currencyInfo === 'number' ? getCurrencyInfo(currencyInfo) : currencyInfo || STEAM_CURRENCIES[1];
  const formatted = Number(amount).toFixed(info.decimals ?? 2);
  return info.suffix ? `${formatted}${info.symbol}` : `${info.symbol}${formatted}`;
}

/**
 * Parse Steam's embedded `g_rgWalletInfo = { ... };` JSON from Steam inventory/market HTML.
 * Extracts available balance, pending/delayed balance, and exact wallet currency.
 */
export function parseSteamWalletInfoHtml(html) {
  if (typeof html !== 'string' || !html) return null;
  const match = html.match(/(?:var\s+|window\.)?g_rgWalletInfo\s*=\s*(\{[\s\S]*?\});/);
  if (!match) return null;
  try {
    const raw = JSON.parse(match[1]);
    if (raw.success === false) return null;
    const currencyId = Number(raw.wallet_currency || 0);
    if (!currencyId) return null;
    const info = getCurrencyInfo(currencyId);
    // Steam ALWAYS transmits wallet_balance / wallet_delayed_balance in hundredths (minor units),
    // including for zero-decimal currencies like JPY/KRW/VND/IDR/CLP (e.g. 50000 = ¥500).
    const divisor = 100;
    const balanceRaw = Number(raw.wallet_balance);
    const delayedRaw = Number(raw.wallet_delayed_balance);
    const balance = Number.isFinite(balanceRaw) ? Number((balanceRaw / divisor).toFixed(info.decimals)) : null;
    const pendingBalance = Number.isFinite(delayedRaw)
      ? Number((delayedRaw / divisor).toFixed(info.decimals))
      : 0;
    const feeMinRaw = Number(raw.wallet_fee_minimum);
    const incRaw = Number(raw.wallet_currency_increment);
    return {
      currencyId: info.id,
      currencyCode: info.code,
      currencySymbol: info.symbol,
      currencyDecimals: info.decimals,
      currencySuffix: info.suffix,
      balance,
      pendingBalance,
      country: typeof raw.wallet_country === 'string' ? raw.wallet_country : null,
      walletFeeMinimum: Number.isFinite(feeMinRaw) && feeMinRaw > 0 ? Math.round(feeMinRaw) : null,
      walletCurrencyIncrement: Number.isFinite(incRaw) && incRaw > 0 ? Math.round(incRaw) : null,
    };
  } catch {
    return null;
  }
}

function detectCurrencyIdFromPriceText(rawPrice, accountCountry = null) {
  if (typeof rawPrice !== 'string' || !rawPrice) return null;
  const country = String(accountCountry || '').trim().toUpperCase();

  // Match multi-character currency prefixes BEFORE single-character symbols like $ or R
  if (/CLP\$/i.test(rawPrice)) return 25;
  if (/COL\$/i.test(rawPrice)) return 27;
  if (/Mex\$/i.test(rawPrice)) return 19;
  if (/ARS\$/i.test(rawPrice)) return 34;
  if (/CDN\$/i.test(rawPrice)) return 20;
  if (/HK\$/i.test(rawPrice)) return 29;
  if (/NT\$/i.test(rawPrice)) return 30;
  if (/NZ\$/i.test(rawPrice)) return 22;
  if (/\$U/i.test(rawPrice)) return 41;
  if (/R\$/i.test(rawPrice)) return 7;
  if (/C\$/i.test(rawPrice)) return 20;
  if (/A\$/i.test(rawPrice)) return 21;
  if (/S\$/i.test(rawPrice)) return 13;
  if (/S\//i.test(rawPrice)) return 26;
  if (/CHF\b/i.test(rawPrice)) return 4;
  if (/\bRM\b/i.test(rawPrice) || /^RM\s*\d/i.test(rawPrice)) return 11;
  if (/\bRp\b/i.test(rawPrice) || /^Rp\s*\d/i.test(rawPrice)) return 10;
  if (/\bAED\b/i.test(rawPrice)) return 32;
  if (/\bSR\b/i.test(rawPrice)) return 31;
  if (/\bKD\b/i.test(rawPrice)) return 38;
  if (/\bQR\b/i.test(rawPrice)) return 39;
  if (/\bTL\b/i.test(rawPrice) || /₺/.test(rawPrice)) return 17;
  if (/zł/i.test(rawPrice)) return 6;
  if (/₽|[рp]уб\.?/i.test(rawPrice)) return 5;
  if (/\bkr\b/i.test(rawPrice)) return 9;
  if (/€/.test(rawPrice)) return 3;
  if (/£/.test(rawPrice)) return 2;
  if (/₹/.test(rawPrice)) return 24;
  if (/₴/.test(rawPrice)) return 18;
  if (/₱/.test(rawPrice)) return 12;
  if (/₩/.test(rawPrice)) return 16;
  if (/₪/.test(rawPrice)) return 35;
  if (/₫/.test(rawPrice)) return 15;
  if (/฿/.test(rawPrice)) return 14;
  if (/₸/.test(rawPrice)) return 37;
  if (/₡/.test(rawPrice)) return 40;
  if (/(?:CN¥|RMB)/i.test(rawPrice)) return 23;
  if (/¥/.test(rawPrice)) return country === 'CN' ? 23 : 8;
  if (/(?:^|[\s(])R\s+\d/.test(rawPrice)) return 28;
  if (/\$/.test(rawPrice)) return 1;
  return null;
}

/**
 * Parse wallet balance and optional pending funds from `https://store.steampowered.com/account/` HTML.
 */
export function parseStoreAccountWalletHtml(html, accountCountry = null) {
  if (typeof html !== 'string' || !html) return null;
  const balMatch = html.match(/class="accountData\s+price"[^>]*>\s*([^<]+?)\s*</i);
  if (!balMatch) return null;
  const rawPrice = balMatch[1].trim();

  const currencyId = detectCurrencyIdFromPriceText(rawPrice, accountCountry);
  const currencyInfo = currencyId ? getCurrencyInfo(currencyId) : null;

  const balance = parseSteamPriceString(rawPrice, currencyInfo);
  if (balance === null || !Number.isFinite(balance)) return null;

  // Detect optional pending wallet balance shown on store/account page
  let pendingBalance = 0;
  const pendMatch =
    html.match(/class="accountData\s+price\s+pending"[^>]*>\s*([^<]+?)\s*</i) ||
    html.match(/Pending[^<\d]{0,40}([0-9](?:[0-9\s\u00A0\u202F.,]*[0-9])?)/i);
  if (pendMatch) {
    const pVal = parseSteamPriceString(pendMatch[1], currencyInfo);
    if (pVal !== null && Number.isFinite(pVal)) pendingBalance = pVal;
  }

  return {
    balance,
    pendingBalance,
    currencyId,
    rawPrice,
  };
}
