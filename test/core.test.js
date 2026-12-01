import test from 'node:test';
import assert from 'node:assert/strict';

import {
  calculateBuyerPriceFromSeller,
  calculateSellerPriceFromBuyer,
  parseSteamPriceString,
} from '../src/utils/steamFees.js';
import {
  analyzePriceHistory,
  buildChartSeries,
  computeTargetListingPrice,
  parseRawHistoryPoints,
  parseSteamHistoryDate,
} from '../src/services/pricingEngine.js';
import { extractPriceFromConfirmation } from '../src/services/confirmationManager.js';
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
