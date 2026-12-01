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
  TR: 17,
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
  AR: 34,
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
    const divisor = info.decimals === 0 ? 1 : 100;
    const balanceRaw = Number(raw.wallet_balance);
    const delayedRaw = Number(raw.wallet_delayed_balance);
    const balance = Number.isFinite(balanceRaw) ? Number((balanceRaw / divisor).toFixed(info.decimals)) : null;
    const pendingBalance = Number.isFinite(delayedRaw)
      ? Number((delayedRaw / divisor).toFixed(info.decimals))
      : 0;
    return {
      currencyId: info.id,
      currencyCode: info.code,
      currencySymbol: info.symbol,
      currencyDecimals: info.decimals,
      currencySuffix: info.suffix,
      balance,
      pendingBalance,
      country: typeof raw.wallet_country === 'string' ? raw.wallet_country : null,
    };
  } catch {
    return null;
  }
}

/**
 * Parse wallet balance and optional pending funds from `https://store.steampowered.com/account/` HTML.
 */
export function parseStoreAccountWalletHtml(html) {
  if (typeof html !== 'string' || !html) return null;
  const balMatch = html.match(/class="accountData\s+price"[^>]*>\s*([^<]+?)\s*</i);
  if (!balMatch) return null;
  const rawPrice = balMatch[1].trim();
  const cleaned = rawPrice.replace(/[^0-9.,]/g, '');
  if (!cleaned) return null;
  const lastComma = cleaned.lastIndexOf(',');
  const lastDot = cleaned.lastIndexOf('.');
  const normalized =
    lastComma > lastDot ? cleaned.replace(/\./g, '').replace(',', '.') : cleaned.replace(/,/g, '');
  const balance = Number.parseFloat(normalized);
  if (!Number.isFinite(balance)) return null;

  // Detect optional pending wallet balance shown on store/account page
  let pendingBalance = 0;
  const pendMatch = html.match(/class="accountData\s+price\s+pending"[^>]*>\s*([^<]+?)\s*</i) ||
    html.match(/Pending[^<\d]{0,40}([0-9][0-9.,]*)/i);
  if (pendMatch) {
    const pClean = pendMatch[1].replace(/[^0-9.,]/g, '');
    const pLastComma = pClean.lastIndexOf(',');
    const pLastDot = pClean.lastIndexOf('.');
    const pNorm =
      pLastComma > pLastDot ? pClean.replace(/\./g, '').replace(',', '.') : pClean.replace(/,/g, '');
    const pVal = Number.parseFloat(pNorm);
    if (Number.isFinite(pVal)) pendingBalance = pVal;
  }

  // Infer currency from displayed symbol when possible
  let currencyId = null;
  if (/C\$/i.test(rawPrice)) currencyId = 20;
  else if (/A\$/i.test(rawPrice)) currencyId = 21;
  else if (/NZ\$/i.test(rawPrice)) currencyId = 22;
  else if (/R\$/i.test(rawPrice)) currencyId = 7;
  else if (/€/.test(rawPrice)) currencyId = 3;
  else if (/£/.test(rawPrice)) currencyId = 2;
  else if (/zł/i.test(rawPrice)) currencyId = 6;
  else if (/₽/.test(rawPrice)) currencyId = 5;
  else if (/¥/.test(rawPrice)) currencyId = 8;
  else if (/\$/.test(rawPrice)) currencyId = 1;

  return {
    balance,
    pendingBalance,
    currencyId,
    rawPrice,
  };
}
