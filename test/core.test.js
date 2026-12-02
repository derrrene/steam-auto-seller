import crypto from 'node:crypto';
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  calculateBuyerPriceFromSeller,
  calculateSellerPriceFromBuyer,
  parseSteamPriceString,
} from '../src/utils/steamFees.js';
import {
  formatCurrencyAmount,
  getCurrencyByCountry,
  getCurrencyInfo,
  parseSteamWalletInfoHtml,
  parseStoreAccountWalletHtml,
} from '../src/utils/currencies.js';
import {
  analyzePriceHistory,
  buildChartSeries,
  computeTargetListingPrice,
  parseRawHistoryPoints,
  parseSteamHistoryDate,
} from '../src/services/pricingEngine.js';
import { extractPriceFromConfirmation } from '../src/services/confirmationManager.js';
import { encryptSecretsPayload, decryptSecretsPayload, normalizeTimedSellJob } from '../src/services/configStore.js';
import {
  buildWindowsSchtasksArgs,
  computeWarmupTime,
  computeWarmupWaitMs,
  matchesJobDay,
} from '../src/services/timedSellManager.js';
import { logger } from '../src/services/logger.js';
import { isAllowedLocalHost, isAllowedLocalOrigin, verifyCsrfToken } from '../src/utils/security.js';
import { evaluateUpdateState, isSteamInterfaceError } from '../src/services/updater.js';
import cs2Plugin from '../plugins/cs2/index.js';
import steamItemsPlugin from '../plugins/steam-items/index.js';
import bananaPlugin from '../plugins/banana/index.js';

test('Steam fee math: minimum $0.03 buyer pays gives $0.01 seller receives', () => {
  const res = calculateSellerPriceFromBuyer(3, 0.10);
  assert.equal(res.sellerReceivesCents, 1);
  assert.equal(res.steamFeeCents, 1);
  assert.equal(res.publisherFeeCents, 1);
  assert.equal(res.buyerPaysCents, 3);
});

test('Steam fee math: round-trip buyer price stays at or below target', () => {
  for (const target of [3, 5, 10, 14, 50, 100, 235, 1000]) {
    const res = calculateSellerPriceFromBuyer(target, 0.10);
    const verify = calculateBuyerPriceFromSeller(res.sellerReceivesCents, 0.10);
    assert.equal(verify.buyerPaysCents, res.buyerPaysCents);
    assert.ok(res.buyerPaysCents <= target, `buyerPays ${res.buyerPaysCents} exceeded target ${target}`);
    assert.ok(res.buyerPaysCents >= target - 2);
  }
});

test('parseSteamPriceString handles USD and EU formats', () => {
  assert.equal(parseSteamPriceString('$0.14'), 0.14);
  assert.equal(parseSteamPriceString('$1,234.56'), 1234.56);
  assert.equal(parseSteamPriceString('0,14€'), 0.14);
});

test('Pricing engine: week_max chooses highest sale within past 7 days', () => {
  const now = Date.parse('2026-12-01T12:00:00Z');
  const rawPrices = [
    ['Nov 01 2026 01: +0', 9.99, '5'], // 30 days ago — should be ignored!
    ['Nov 26 2026 01: +0', 0.08, '40'],
    ['Nov 28 2026 04: +0', 0.15, '25'],
    ['Nov 30 2026 10: +0', 0.11, '60'],
  ];

  assert.ok(Number.isFinite(parseSteamHistoryDate(rawPrices[0][0])));
  const hist = analyzePriceHistory(rawPrices, 7, now);
  assert.equal(hist.max, 0.15);
  assert.equal(hist.min, 0.08);
  assert.equal(hist.dataPoints, 3);

  const pricing = computeTargetListingPrice(
    { history: hist, overview: { lowestPrice: 0.09 } },
    { strategy: 'week_max', trimOutliers: false, minBuyerPriceUsd: 0.03 },
    0.10
  );
  assert.equal(pricing.buyerPaysUsd, 0.15);
  assert.equal(pricing.sellerReceivesUsd, 0.13);
});

test('CS2 plugin: matches gray OR <= Well-Worn, protects StatTrak and Knives', () => {
  const demo = cs2Plugin.getDemoInventory().map((r) => cs2Plugin.parseItem(r));
  const cfg = cs2Plugin.defaultConfig;

  const p250 = demo.find((i) => i.marketHashName.includes('Sand Dune'));
  const scarFt = demo.find((i) => i.marketHashName.includes('SCAR-20'));
  const mp9Ww = demo.find((i) => i.marketHashName.includes('MP9 | Slide'));
  const statTrak = demo.find((i) => i.isStatTrak);
  const knife = demo.find((i) => i.isKnifeOrGloves);

  assert.equal(cs2Plugin.matchesCriteria(p250, cfg).matched, true); // Gray + BS
  assert.equal(cs2Plugin.matchesCriteria(scarFt, cfg).matched, true); // Gray (OR logic)
  assert.equal(cs2Plugin.matchesCriteria(mp9Ww, cfg).matched, true); // Well-Worn (OR logic)
  assert.equal(cs2Plugin.matchesCriteria(statTrak, cfg).matched, false); // Protected StatTrak
  assert.equal(cs2Plugin.matchesCriteria(knife, cfg).matched, false); // Protected Knife
});

test('Steam Items plugin: sells normal cards, protects Foil and Gems', () => {
  const demo = steamItemsPlugin.getDemoInventory().map((r) => steamItemsPlugin.parseItem(r));
  const cfg = steamItemsPlugin.defaultConfig;

  const normalCard = demo.find((i) => i.assetId === '753001');
  const foilCard = demo.find((i) => i.isFoil);
  const gems = demo.find((i) => i.itemClass === 'Gems');

  assert.equal(steamItemsPlugin.matchesCriteria(normalCard, cfg).matched, true);
  assert.equal(steamItemsPlugin.matchesCriteria(foilCard, cfg).matched, false);
  assert.equal(steamItemsPlugin.matchesCriteria(gems, cfg).matched, false);
});

test('Banana plugin: keeps 1 copy of each banana, sells duplicates, protects Golden Banana', () => {
  const demo = bananaPlugin.getDemoInventory().map((r) => bananaPlugin.parseItem(r));
  const cfg = bananaPlugin.defaultConfig;

  const bananas = demo.filter((i) => i.marketHashName === 'Banana');
  assert.equal(
    bananaPlugin.matchesCriteria(bananas[0], cfg, { copyIndexFromZero: 0, totalCopies: 3 }).matched,
    false
  );
  assert.equal(
    bananaPlugin.matchesCriteria(bananas[1], cfg, { copyIndexFromZero: 1, totalCopies: 3 }).matched,
    true
  );

  const golden = demo.find((i) => i.marketHashName === 'Golden Banana');
  assert.equal(
    bananaPlugin.matchesCriteria(golden, cfg, { copyIndexFromZero: 0, totalCopies: 1 }).matched,
    false
  );
});

test('Banana plugin: handles stackable amounts, community.steamstatic.com icons, and rarity tags', () => {
  const stackA = bananaPlugin.parseItem({
    assetid: '999001',
    name: 'Banana',
    market_hash_name: 'Banana',
    amount: '40000',
    marketable: 1,
    icon_url: 'abc123icon',
    tags: [{ category: 'Rarity', localized_tag_name: 'Banana' }],
    type: 'Banana',
  });
  assert.equal(stackA.amount, 40000);
  assert.equal(stackA.rarity, 'Common');
  assert.equal(stackA.iconUrl, 'https://community.steamstatic.com/economy/image/abc123icon/128fx128f');

  const cfg = bananaPlugin.defaultConfig;
  const firstRes = bananaPlugin.matchesCriteria(stackA, cfg, {
    seenUnitsBefore: 0,
    stackAmount: 40000,
    totalCopies: 50000,
  });
  assert.equal(firstRes.matched, true);
  assert.equal(firstRes.sellableAmount, 39999);

  const secondRes = bananaPlugin.matchesCriteria(stackA, cfg, {
    seenUnitsBefore: 40000,
    stackAmount: 10000,
    totalCopies: 50000,
  });
  assert.equal(secondRes.matched, true);
  assert.equal(secondRes.sellableAmount, 10000);

  const singleStackOf4 = bananaPlugin.matchesCriteria(stackA, cfg, {
    seenUnitsBefore: 0,
    stackAmount: 4,
    totalCopies: 4,
  });
  assert.equal(singleStackOf4.matched, true);
  assert.equal(singleStackOf4.sellableAmount, 3);
});

test('Confirmation price parser extracts USD value from Steam text', () => {
  const usd = extractPriceFromConfirmation({
    title: 'Sell - $2.35 ($2.05)',
    receiving: '$2.05',
  });
  assert.equal(usd, 2.35);
});

test('Updater comparison detects commit and version differences', () => {
  assert.deepEqual(
    evaluateUpdateState({ localCommit: 'abc1234', remoteCommit: 'abc1234', localVersion: '1.0.0', remoteVersion: '1.0.0' }),
    { updateAvailable: false, upToDate: true }
  );
  assert.deepEqual(
    evaluateUpdateState({ localCommit: 'abc1234', remoteCommit: 'def5678', localVersion: '1.0.0', remoteVersion: '1.0.0' }),
    { updateAvailable: true, upToDate: false }
  );
  assert.deepEqual(
    evaluateUpdateState({ localCommit: null, remoteCommit: 'def5678', localVersion: '1.0.0', remoteVersion: '1.1.0' }),
    { updateAvailable: true, upToDate: false }
  );
});

test('isSteamInterfaceError ignores local setup errors but flags Steam API errors', () => {
  assert.equal(isSteamInterfaceError('Not logged into Steam.'), false);
  assert.equal(isSteamInterfaceError('identity_secret is required to check mobile confirmations.'), false);
  assert.equal(isSteamInterfaceError('HTTP 429 fetching price history'), true);
  assert.equal(isSteamInterfaceError('Steam rejected listing (HTTP 502)'), true);
});

test('buildChartSeries filters timeframes, computes change %, and downsamples long histories', () => {
  const now = Date.parse('2026-12-01T12:00:00Z');
  const dayMs = 24 * 60 * 60 * 1000;
  const raw = [];
  for (let d = 120; d >= 0; d--) {
    const dt = new Date(now - d * dayMs);
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const label = `${months[dt.getUTCMonth()]} ${String(dt.getUTCDate()).padStart(2, '0')} ${dt.getUTCFullYear()} 01: +0`;
    raw.push([label, Number((1.0 + (120 - d) * 0.01).toFixed(2)), '10']);
  }

  const allPoints = parseRawHistoryPoints(raw);
  assert.equal(allPoints.length, 121);

  const s7 = buildChartSeries(allPoints, '7d', now);
  const s30 = buildChartSeries(allPoints, '30d', now);
  const sAll = buildChartSeries(allPoints, 'all', now, 40);

  assert.ok(s7.points.length <= 8);
  assert.ok(s30.points.length <= 31 && s30.points.length > s7.points.length);
  assert.ok(sAll.points.length <= 40);
  assert.ok(s30.stats.changeUsd > 0);
  assert.ok(s30.stats.changePct > 0);
});

test('Currency mapper formats currencies and parses Steam wallet HTML', () => {
  const cad = getCurrencyInfo(20);
  assert.equal(cad.code, 'CAD');
  assert.equal(formatCurrencyAmount(14.5, cad), 'C$14.50');

  const pln = getCurrencyInfo(6);
  assert.equal(formatCurrencyAmount(12.3, pln), '12.30 zł');

  const html = '<script>var g_rgWalletInfo = {"wallet_currency":20,"wallet_country":"CA","wallet_balance":"1925","wallet_delayed_balance":"17"};</script>';
  const parsed = parseSteamWalletInfoHtml(html);
  assert.equal(parsed.currencyCode, 'CAD');
  assert.equal(parsed.balance, 19.25);
  assert.equal(parsed.pendingBalance, 0.17);

  assert.equal(parseSteamWalletInfoHtml('var g_rgWalletInfo = {"success":false};'), null);

  const storeHtml = '<div class="accountData price">$0.17</div>';
  const parsedStore = parseStoreAccountWalletHtml(storeHtml);
  assert.equal(parsedStore.balance, 0.17);
  assert.equal(parsedStore.currencyId, 1);

  assert.equal(getCurrencyByCountry('US').code, 'USD');
  assert.equal(getCurrencyByCountry('CA').code, 'CAD');
  assert.equal(getCurrencyByCountry('DE').code, 'EUR');
  assert.equal(getCurrencyByCountry('GB').code, 'GBP');
});

test('Confirmation price parser supports multiple Steam currencies', () => {
  assert.equal(extractPriceFromConfirmation({ title: 'Sell - 2,35€ (2,05€)' }), 2.35);
  assert.equal(extractPriceFromConfirmation({ title: 'Sell - C$ 4.20 (C$ 3.65)' }), 4.2);
  assert.equal(extractPriceFromConfirmation({ title: 'Sell - £1.80 (£1.56)' }), 1.8);
  assert.equal(extractPriceFromConfirmation({ title: 'Sell - 15,00 zł (13,05 zł)' }), 15);
});

test('Secrets encryption round-trips via AES-256-GCM without storing plaintext', () => {
  const key = crypto.randomBytes(32);
  const sample = { username: 'demo_user', password: 'super-secret-password-123' };
  const envelope = encryptSecretsPayload(sample, key);
  assert.equal(envelope.encrypted, true);
  assert.equal(JSON.stringify(envelope).includes('super-secret-password-123'), false);
  const restored = decryptSecretsPayload(envelope, key);
  assert.deepEqual(restored, sample);
});

test('Localhost security guards block DNS rebinding, cross-origin requests, and bad CSRF tokens', () => {
  assert.equal(isAllowedLocalHost('127.0.0.1:3456', 3456), true);
  assert.equal(isAllowedLocalHost('localhost:3456', 3456), true);
  assert.equal(isAllowedLocalHost('evil.example:3456', 3456), false);

  assert.equal(isAllowedLocalOrigin('http://127.0.0.1:3456', 3456), true);
  assert.equal(isAllowedLocalOrigin('https://evil.example', 3456), false);

  const tok = 'a'.repeat(64);
  assert.equal(verifyCsrfToken(tok, tok), true);
  assert.equal(verifyCsrfToken(tok, 'b'.repeat(64)), false);
  assert.equal(verifyCsrfToken(tok, ''), false);
});

test('Logger redacts registered secrets and JWT tokens', () => {
  logger.setRedactedValues(['mySuperSecretVal']);
  const syntheticJwt = [`eyJ${'a'.repeat(20)}`, 'b'.repeat(20), 'c'.repeat(14)].join('.');
  const out = logger.redactText(`Error with mySuperSecretVal and token ${syntheticJwt}`);
  assert.equal(out.includes('mySuperSecretVal'), false);
  assert.equal(out.includes('[REDACTED]'), true);
  assert.equal(out.includes('[REDACTED_JWT]'), true);
  logger.setRedactedValues([]);
});

test('Timed sell warmup math and Windows Task Scheduler arguments', () => {
  assert.equal(computeWarmupTime('11:00', 5), '10:55');
  assert.equal(computeWarmupTime('00:02', 5), '23:57');
  assert.equal(computeWarmupTime('11:00', 0), '11:00');

  const now1055 = new Date(2026, 11, 1, 10, 55, 0, 0);
  assert.equal(computeWarmupWaitMs('11:00', 5, now1055), 5 * 60 * 1000);
  const now1100 = new Date(2026, 11, 1, 11, 0, 0, 0);
  assert.equal(computeWarmupWaitMs('11:00', 5, now1100), 0);

  const job = normalizeTimedSellJob({
    id: 'bananas11am',
    name: 'Daily 100 Bananas',
    pluginId: 'banana',
    maxItems: 100,
    sellTime: '11:00',
    warmupMinutes: 5,
    frequency: 'daily',
    shutdownMode: 'auto_started_only',
  });
  assert.equal(job.maxItems, 100);
  assert.equal(job.sellTime, '11:00');
  assert.equal(job.warmupMinutes, 5);

  const args = buildWindowsSchtasksArgs(job, '"SteamAutoSeller.exe" --run-job bananas11am');
  assert.ok(args.includes('SteamAutoSeller_Job_bananas11am'));
  assert.ok(args.includes('10:55'));
  assert.ok(args.includes('DAILY'));

  // Tuesday = weekday, Sunday = weekend
  assert.equal(matchesJobDay('weekdays', new Date(2026, 11, 1, 11, 0)), true);
  assert.equal(matchesJobDay('weekends', new Date(2026, 11, 1, 11, 0)), false);
});
