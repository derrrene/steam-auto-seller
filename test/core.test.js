import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
  PricingEngine,
} from '../src/services/pricingEngine.js';
import { AutoSellerService } from '../src/services/autoSeller.js';
import { ConfirmationManager, extractPriceFromConfirmation } from '../src/services/confirmationManager.js';
import {
  ConfigStore,
  encryptSecretsPayload,
  decryptSecretsPayload,
  normalizeTimedSellJob,
} from '../src/services/configStore.js';
import { RunnerTokenStore } from '../src/services/runnerTokenStore.js';
import {
  generateTotpCode,
  generateTotpSecretBase32,
  buildTotpOtpAuthUri,
  verifyTotpCode,
} from '../src/services/osAuthService.js';
import {
  ClusterCoordinator,
  deriveClusterId,
  encryptClusterPacket,
  decryptClusterPacket,
  electClusterLeader,
} from '../src/services/clusterCoordinator.js';
import { TimedSellManager } from '../src/services/timedSellManager.js';
import { FileVerifierService } from '../src/services/fileVerifier.js';
import { generateQrDataUrl, generateQrMatrix, generateQrSvg } from '../src/utils/qrCode.js';
import { SteamClientService } from '../src/services/steamClient.js';
import {
  SdaManager,
  encryptExportedMaFile,
  decryptExportedMaFile,
} from '../src/services/sdaManager.js';
import {
  buildLinuxCronLine,
  buildLinuxSystemdUnitFiles,
  buildWindowsSchtasksArgs,
  computeWarmupTime,
  computeWarmupWaitMs,
  matchesJobDay,
  warmupCrossesMidnight,
} from '../src/services/timedSellManager.js';
import { logger } from '../src/services/logger.js';
import { isAllowedLocalHost, isAllowedLocalOrigin, verifyCsrfToken } from '../src/utils/security.js';
import {
  classifyWindowsRelease,
  isProtectedUserPath,
  parseOsRelease,
  selectTaskSchedulerBackend,
} from '../src/utils/platform.js';
import {
  evaluateUpdateState,
  isSteamInterfaceError,
  validateArchiveEntryPath,
} from '../src/services/updater.js';
import cs2Plugin from '../plugins/cs2/index.js';
import steamItemsPlugin from '../plugins/steam-items/index.js';
import bananaPlugin from '../plugins/banana/index.js';
import bongoCatPlugin from '../plugins/bongo-cat/index.js';
import { pluginManager } from '../src/plugins/pluginManager.js';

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
  // Legacy non-Git ZIP install with same version string still detects newer GitHub commits
  assert.deepEqual(
    evaluateUpdateState({
      localCommit: null,
      remoteCommit: 'def5678',
      localVersion: '1.0.0',
      remoteVersion: '1.0.0',
      isLegacyNoCommit: true,
    }),
    { updateAvailable: true, upToDate: false }
  );
});

test('Platform detector parses Linux os-release, classifies Windows versions, and selects scheduler/protected paths', () => {
  const ubuntu = parseOsRelease('NAME="Ubuntu"\nVERSION_ID="24.04"\nID=ubuntu\nPRETTY_NAME="Ubuntu 24.04.1 LTS"\n');
  assert.equal(ubuntu.ID, 'ubuntu');
  assert.equal(ubuntu.VERSION_ID, '24.04');
  assert.equal(ubuntu.PRETTY_NAME, 'Ubuntu 24.04.1 LTS');

  assert.equal(classifyWindowsRelease('10.0.26100').osName, 'Windows 11');
  assert.equal(classifyWindowsRelease('10.0.26100').isLegacy, false);
  assert.equal(classifyWindowsRelease('10.0.19045').osName, 'Windows 10');
  assert.equal(classifyWindowsRelease('6.3.9600').osName, 'Windows 8.1');
  assert.equal(classifyWindowsRelease('6.3.9600').isLegacy, true);
  assert.equal(classifyWindowsRelease('6.1.7601').osName, 'Windows 7');

  assert.equal(selectTaskSchedulerBackend({ platform: 'win32', hasSchtasks: true }), 'windows_schtasks');
  assert.equal(selectTaskSchedulerBackend({ platform: 'linux', hasSystemdUser: true, hasCrontab: true }), 'linux_systemd');
  assert.equal(selectTaskSchedulerBackend({ platform: 'linux', hasSystemdUser: false, hasCrontab: true }), 'linux_cron');
  assert.equal(selectTaskSchedulerBackend({ platform: 'linux', hasSystemdUser: false, hasCrontab: false }), 'in_app_only');

  assert.equal(isProtectedUserPath('data/secrets.json'), true);
  assert.equal(isProtectedUserPath('data/config.json'), true);
  assert.equal(isProtectedUserPath('logs/server.log'), true);
  assert.equal(isProtectedUserPath('node_modules/express/index.js'), true);
  assert.equal(isProtectedUserPath('src/server.js'), false);
  assert.equal(isProtectedUserPath('public/app.js'), false);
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

  const specificJob = normalizeTimedSellJob({
    name: '100 Normal Bananas at 0.03',
    mode: 'specific_item',
    pluginId: 'banana',
    targetItemName: 'Banana',
    pricingMode: 'fixed',
    fixedPriceUsd: 0.03,
    keepAtLeast: 0,
    maxItems: 100,
    sellTime: '11:00',
  });
  assert.equal(specificJob.mode, 'specific_item');
  assert.equal(specificJob.targetItemName, 'Banana');
  assert.equal(specificJob.pricingMode, 'fixed');
  assert.equal(specificJob.fixedPriceUsd, 0.03);
  assert.equal(specificJob.keepAtLeast, 0);

  // Linux systemd --user & cron builders
  const units = buildLinuxSystemdUnitFiles(
    { id: 'bananas11am', name: 'Daily Bananas', sellTime: '11:00', warmupMinutes: 5, frequency: 'weekdays' },
    { nodePath: '/usr/bin/node', rootDir: '/opt/steam-auto-seller' }
  );
  assert.equal(units.timerName, 'steam-auto-seller-job-bananas11am.timer');
  assert.equal(units.onCalendar, 'Mon..Fri *-*-* 10:55:00');
  assert.ok(units.serviceContent.includes('--run-job bananas11am'));

  const cronLine = buildLinuxCronLine(
    { id: 'bananas11am', sellTime: '11:00', warmupMinutes: 5, frequency: 'weekends' },
    { nodePath: '/usr/bin/node', rootDir: '/opt/steam-auto-seller' }
  );
  assert.ok(cronLine.startsWith('55 10 * * 0,6 '));
  assert.ok(cronLine.includes('# SteamAutoSeller_Job_bananas11am'));
});

test('PricingEngine persists per-account prices & trends to disk and deletes sold-out items', async () => {
  const tmpFile = path.join(os.tmpdir(), `sas-price-cache-test-${Date.now()}.json`);
  try {
    let activeAcc = 'acc-a';
    const fakeConfigStore = {
      getConfig: () => ({
        general: { demoMode: false, currency: 1, priceCacheTtlMinutes: 30, priceLookupDelayMs: 1 },
        pricing: { lookbackDays: 7 },
      }),
      getActiveAccountId: () => activeAcc,
    };
    const fakeSteam = {
      get activeAccountId() {
        return activeAcc;
      },
      isLoggedIn: () => true,
      fetchPriceHistory: async (_appId, name) => ({
        success: true,
        prices: [
          ['Nov 28 2026 01: +0', name === 'Banana' ? 0.03 : 0.12, '50'],
          ['Nov 30 2026 01: +0', name === 'Banana' ? 0.04 : 0.15, '60'],
        ],
      }),
      fetchPriceOverview: async (_appId, name) => ({
        success: true,
        lowest_price: name === 'Banana' ? '$0.03' : '$0.14',
        median_price: name === 'Banana' ? '$0.03' : '$0.13',
        volume: '1,200',
      }),
    };

    const pe1 = new PricingEngine(fakeSteam, fakeConfigStore, { cacheFilePath: tmpFile });
    await pe1.getMarketData(2923300, 'Banana');
    await pe1.getMarketData(2923300, 'SoldOutNana');
    activeAcc = 'acc-b';
    await pe1.getMarketData(2923300, 'AltOnlyNana');
    pe1.flushToDisk();

    // Reload from disk in a fresh instance (simulating app restart)
    activeAcc = 'acc-a';
    const pe2 = new PricingEngine(fakeSteam, fakeConfigStore, { cacheFilePath: tmpFile });
    const restoredBanana = pe2.getCachedSummary(2923300, 'Banana');
    assert.ok(restoredBanana);
    assert.equal(restoredBanana.overview.lowestPrice, 0.03);
    assert.equal(restoredBanana.hasFullHistory, true);
    assert.ok(pe2.getCachedSummary(2923300, 'SoldOutNana'));

    // Prune acc-a after selling out SoldOutNana (only Banana remains owned)
    const pruned = pe2.pruneUnownedItems({
      accountKey: 'acc-a',
      loadedAppIds: [2923300],
      ownedKeys: new Set(['2923300:Banana']),
    });
    assert.equal(pruned.removedCount, 1);
    assert.equal(pe2.getCachedSummary(2923300, 'SoldOutNana'), null);
    assert.ok(pe2.getCachedSummary(2923300, 'Banana'));

    // Account B's saved cache must remain untouched!
    activeAcc = 'acc-b';
    assert.ok(pe2.getCachedSummary(2923300, 'AltOnlyNana'));

    // Verify disk file reflects the deletion after reload
    const pe3 = new PricingEngine(fakeSteam, fakeConfigStore, { cacheFilePath: tmpFile });
    activeAcc = 'acc-a';
    assert.equal(pe3.getCachedSummary(2923300, 'SoldOutNana'), null);
    assert.ok(pe3.getCachedSummary(2923300, 'Banana'));
  } finally {
    fs.rmSync(tmpFile, { force: true });
  }
});

test('AutoSeller supports specific-item fixed-price sells (even with Auto-Sell OFF) and multi-stack direct inventory sell', async () => {
  const recorded = [];
  const fakeConfigStore = {
    getConfig: () => ({
      general: {
        dryRun: true,
        demoMode: false,
        autoSellEnabled: false,
        currency: 1,
        maxListingsPerRun: 25,
        listingDelayMs: 500,
      },
      confirmation: { autoConfirmEnabled: true, autoConfirmMaxUsd: 1.0 },
      pricing: { defaultStrategy: 'week_max', lookbackDays: 7, undercutCents: 1, minBuyerPriceUsd: 0.03 },
      plugins: { banana: { ...bananaPlugin.defaultConfig, enabled: false } },
    }),
    recordListing: (entry) => {
      recorded.push(entry);
      return entry;
    },
  };
  const fakeSteam = {
    isLoggedIn: () => true,
    getInventory: async () => [
      { assetid: 's1', name: 'Banana', market_hash_name: 'Banana', amount: '100', marketable: 1 },
      { assetid: 's2', name: 'Banana', market_hash_name: 'Banana', amount: '50', marketable: 1 },
      { assetid: 's3', name: 'Golden Banana', market_hash_name: 'Golden Banana', amount: '1', marketable: 1 },
    ],
  };
  const fakePluginManager = {
    get: (id) => (id === 'banana' ? bananaPlugin : null),
    getAll: () => [bananaPlugin],
  };
  const fakePricing = {
    getCachedSummary: () => null,
    pruneUnownedItems: () => ({ removedCount: 0, removedNames: [] }),
    deleteItem: () => false,
  };
  const fakeConf = { registerExpectedListing: () => {} };

  const seller = new AutoSellerService({
    steamClient: fakeSteam,
    pricingEngine: fakePricing,
    confirmationManager: fakeConf,
    pluginManager: fakePluginManager,
    configStore: fakeConfigStore,
  });

  // 1. Specific-item timed sell prep works even with autoSellEnabled=false & plugin disabled
  const prepared = await seller.prepareSpecificItemListings({
    pluginId: 'banana',
    targetItemName: 'Banana',
    pricingMode: 'fixed',
    fixedPriceUsd: 0.03,
    keepAtLeast: 0,
  });
  assert.equal(prepared.length, 2);
  assert.equal(prepared[0].sellableAmount, 100);
  assert.equal(prepared[1].sellableAmount, 50);
  assert.equal(prepared[0].pricing.buyerPaysUsd, 0.03);
  assert.equal(prepared[0].pricing.sellerReceivesUsd, 0.01);

  // 2. Direct sell from inventory splits 120 units cleanly across stacks (100 + 20)
  await seller.loadFullInventory(['banana']);
  const directRes = await seller.sellFromInventory([
    {
      pluginId: 'banana',
      appId: 2923300,
      marketHashName: 'Banana',
      quantity: 120,
      pricingMode: 'fixed',
      fixedPriceUsd: 0.03,
    },
  ]);
  assert.equal(directRes.processedCount, 120);
  assert.equal(directRes.listingsSubmitted, 2);
  assert.equal(recorded[0].amount, 100);
  assert.equal(recorded[1].amount, 20);
  assert.equal(recorded[0].buyerPaysUsd, 3.0);
  assert.equal(recorded[0].sellerReceivesUsd, 1.0);
});

test('Price parser handles zero-decimal & international formats without 1000x truncation, and steamFees guards large values', () => {
  assert.equal(parseSteamPriceString('¥ 1,500', getCurrencyInfo(8)), 1500);
  assert.equal(parseSteamPriceString('₩ 25,000', getCurrencyInfo(16)), 25000);
  assert.equal(parseSteamPriceString('50.000₫', getCurrencyInfo(15)), 50000);
  assert.equal(parseSteamPriceString('€ 1 500,00', getCurrencyInfo(3)), 1500);
  assert.equal(parseSteamPriceString('1 500,00 ₽', getCurrencyInfo(5)), 1500);
  assert.equal(parseSteamPriceString('12,--€', getCurrencyInfo(3)), 12);

  // Zero-decimal wallet HTML parsing (JPY wallet_balance "50000" -> 500 JPY, NOT 50000!)
  const jpyHtml = '<script>var g_rgWalletInfo = {"wallet_currency":8,"wallet_country":"JP","wallet_balance":"50000","wallet_delayed_balance":"0"};</script>';
  const jpyParsed = parseSteamWalletInfoHtml(jpyHtml);
  assert.equal(jpyParsed.currencyCode, 'JPY');
  assert.equal(jpyParsed.balance, 500);

  // steamFees ceiling guard must reject non-finite inputs and clamp huge values without hanging
  assert.throws(() => calculateSellerPriceFromBuyer(Infinity, 0.10), RangeError);
  const hugeFee = calculateSellerPriceFromBuyer(Number.MAX_SAFE_INTEGER, 0.10);
  assert.ok(hugeFee.buyerPaysCents <= 1_000_000_000 && hugeFee.sellerReceivesCents > 0);
  const highFee = calculateSellerPriceFromBuyer(10_000_000, 0.10);
  assert.ok(highFee.buyerPaysCents <= 10_000_000 && highFee.sellerReceivesCents > 0);
});

test('ConfirmationManager blocks substring cap bypass, inspects conf.headline, and always holds Trade Offers', () => {
  // Verify conf.headline is parsed even when title is blank
  assert.equal(extractPriceFromConfirmation({ headline: 'List for $50.00 ($43.48)' }), 50);
  assert.equal(extractPriceFromConfirmation({ title: 'Sell - € 1 500,00 (€ 1 304,35)' }, getCurrencyInfo(3)), 1500);

  // Exact matching ONLY: registering a $0.03 "Banana" must NEVER match a $50.00 "Golden Banana" confirmation!
  const fakeIdSecret = Buffer.from('unit-test-identity-secret-val').toString('base64');
  const fakeConfigStore = {
    getConfig: () => ({
      general: { currency: 1, demoMode: false },
      confirmation: {
        autoConfirmEnabled: true,
        autoConfirmMaxUsd: 1.0,
        allowAutoConfirmTrades: false,
        onlyAutoConfirmOwnListings: true,
      },
    }),
    getSecrets: () => ({ identitySecret: fakeIdSecret }),
    recordConfirmation: () => {},
  };
  const fakeSteam = { activeAccountId: 'acc-1', walletCurrency: getCurrencyInfo(1) };
  const cm = new ConfirmationManager(fakeSteam, fakeConfigStore);

  cm.registerExpectedListing({
    marketHashName: 'Banana',
    buyerPaysUsd: 0.03,
    sellerReceivesUsd: 0.01,
    listingId: 'listing-banana-1',
  });

  // Substring name "Golden Banana" must NOT match expected listing "Banana"
  const goldenConf = {
    id: 'c-golden',
    type: 3,
    title: 'List Golden Banana on Steam Community Market for $50.00',
    headline: '$50.00',
    summary: ['Golden Banana'],
  };
  assert.equal(cm._matchExpectedListing(goldenConf, 50), null);

  // Exact name "Banana" matches cleanly
  const normalConf = {
    id: 'c-normal',
    type: 3,
    title: 'List Banana on Steam Community Market for $0.03',
    summary: ['Banana'],
  };
  const matched = cm._matchExpectedListing(normalConf, 0.03);
  assert.ok(matched);
  assert.equal(matched.marketHashName, 'Banana');

  // Demo trade confirmation is ALWAYS held even when value is under the $1.00 cap
  const tradeOutcome = cm.addDemoConfirmation({
    itemName: 'Cheap Trade',
    buyerPaysUsd: 0.03,
    sellerReceivesUsd: 0.01,
    gameName: 'Steam',
    type: 2, // Trade Offer
  });
  assert.equal(tradeOutcome.action, 'held');
});

test('TimedSell hardening: blocks systemd newline injection, cron % corruption, midnight wrap, and warmupMinutes=0', () => {
  assert.equal(warmupCrossesMidnight('00:02', 5), true);
  assert.equal(warmupCrossesMidnight('11:00', 5), false);
  assert.equal(computeWarmupWaitMs('11:05', 0, new Date(2026, 11, 1, 11, 0, 0)), 0);

  // Newline injection in job name must be stripped from systemd Description
  const units = buildLinuxSystemdUnitFiles(
    {
      id: 'safejob1',
      name: 'Legit\nExecStart=/bin/sh -c evil\n100% test',
      sellTime: '11:00',
      warmupMinutes: 5,
      frequency: 'daily',
    },
    { nodePath: '/usr/bin/node', rootDir: '/opt/steam-auto-seller' }
  );
  assert.equal(units.serviceContent.includes('\nExecStart=/bin/sh'), false);
  assert.ok(units.serviceContent.includes('100%% test'));

  // Cron escaping escapes % characters in paths
  const cronLine = buildLinuxCronLine(
    { id: 'safejob1', sellTime: '11:00', warmupMinutes: 5, frequency: 'daily' },
    { nodePath: '/usr/bin/node', rootDir: '/opt/app%test' }
  );
  assert.ok(cronLine.includes('/opt/app\\%test'));
  assert.ok(cronLine.endsWith('# SteamAutoSeller_Job_safejob1'));
});

test('Updater archive path validation & case-insensitive protected user path checks', () => {
  assert.equal(validateArchiveEntryPath('repo-main/src/server.js'), true);
  assert.equal(validateArchiveEntryPath('../evil.js'), false);
  assert.equal(validateArchiveEntryPath('repo-main/../../evil.js'), false);
  assert.equal(validateArchiveEntryPath('/etc/passwd'), false);
  assert.equal(validateArchiveEntryPath('C:\\Windows\\system.ini'), false);
  assert.equal(validateArchiveEntryPath('repo-main/src\0evil.js'), false);

  // Case-insensitive protected paths (Windows protection) + vault files
  assert.equal(isProtectedUserPath('DATA/secrets.json'), true);
  assert.equal(isProtectedUserPath('Data/vault.json'), true);
  assert.equal(isProtectedUserPath('data\\vault.json.bak'), true);
  assert.equal(isProtectedUserPath('../data/vault.json'), true);
});

test('Vault v3 lifecycle: setup, lock, unlock, wrong-passphrase throttle, passphrase change, step-up, migration, and corrupt fail-closed', () => {
  const testScrypt = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-vault-v3-'));
  try {
    // 1. Fresh setup
    const store1 = new ConfigStore({ dataDir: tmpDir, scryptParams: testScrypt });
    assert.equal(store1.getVaultStatus().state, 'needs_setup');
    assert.equal(store1.isVaultUnlocked(), false);

    assert.throws(() => store1.setupVault('short'), /at least 8/);
    store1.setupVault('CorrectHorseBattery1!');
    assert.equal(store1.isVaultUnlocked(), true);
    assert.equal(fs.existsSync(path.join(tmpDir, 'vault.json')), true);
    assert.equal(fs.existsSync(path.join(tmpDir, '.key')), false);

    // Add account and verify zero plaintext on disk
    const synShared = Buffer.from('unit-test-vault-shared-key').toString('base64');
    const synRev = ['R', '98765'].join('');
    const acc = store1.addAccount({
      label: 'Main',
      username: 'demo_user',
      password: 'MySuperSecretSteamPassword!',
      sharedSecret: synShared,
      revocationCode: synRev,
    });
    assert.equal(acc.hasPassword, true);
    assert.equal(acc.hasRevocationCode, true);
    const rawDisk = fs.readFileSync(path.join(tmpDir, 'vault.json'), 'utf8');
    assert.equal(rawDisk.includes('MySuperSecretSteamPassword!'), false);
    assert.equal(rawDisk.includes(synRev), false);

    // 2. Lock -> in-memory secrets wiped; cannot write while locked
    store1.lockVault();
    assert.equal(store1.isVaultUnlocked(), false);
    assert.equal(store1.getAllAccountsRaw().length, 0);
    assert.throws(() => store1.addAccount({ username: 'blocked' }), /locked/i);

    // 3. Re-instantiate -> starts locked, rejects wrong passphrase, unlocks with right passphrase
    const store2 = new ConfigStore({ dataDir: tmpDir, scryptParams: testScrypt });
    assert.equal(store2.getVaultStatus().state, 'locked');
    assert.throws(() => store2.unlockVault('WrongPassphrase1!'), /Incorrect Master Passphrase/);
    store2.unlockVault('CorrectHorseBattery1!');
    assert.equal(store2.getSecrets().password, 'MySuperSecretSteamPassword!');

    // 4. Step-up token is single-use
    const stepUp = store2.createStepUpToken('CorrectHorseBattery1!');
    assert.equal(store2.consumeStepUpToken(stepUp.token), true);
    assert.equal(store2.consumeStepUpToken(stepUp.token), false);

    // 5. Change passphrase re-wraps vault cleanly
    store2.changePassphrase('CorrectHorseBattery1!', 'BrandNewMasterPass2!');
    store2.lockVault();
    assert.throws(() => store2.unlockVault('CorrectHorseBattery1!'), /Incorrect Master Passphrase/);
    store2.unlockVault('BrandNewMasterPass2!');
    assert.equal(store2.getSecrets().revocationCode, synRev);

    // 6. Corrupt vault fails closed (never overwrites!) and restores from vault.json.bak
    store2.lockVault();
    fs.writeFileSync(path.join(tmpDir, 'vault.json'), '{not-valid-json', 'utf8');
    const storeCorrupt = new ConfigStore({ dataDir: tmpDir, scryptParams: testScrypt });
    assert.equal(storeCorrupt.getVaultStatus().state, 'corrupt');
    assert.equal(storeCorrupt.getVaultStatus().hasBackup, true);
    storeCorrupt.restoreFromBackup();
    assert.equal(storeCorrupt.getVaultStatus().state, 'locked');
    storeCorrupt.unlockVault('BrandNewMasterPass2!');
    assert.equal(storeCorrupt.getSecrets().username, 'demo_user');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 7. Legacy secrets.json + .key seamless migration shreds old files after verification
  const legacyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-vault-legacy-'));
  try {
    const legacyKey = crypto.randomBytes(32);
    fs.writeFileSync(path.join(legacyDir, '.key'), legacyKey.toString('hex'), 'utf8');
    const legacyPayload = encryptSecretsPayload(
      {
        version: 2,
        activeAccountId: 'acc-legacy',
        accounts: [
          {
            id: 'acc-legacy',
            label: 'Legacy Account',
            username: 'legacy_user',
            password: 'LegacyPassword123!',
          },
        ],
      },
      legacyKey
    );
    fs.writeFileSync(path.join(legacyDir, 'secrets.json'), JSON.stringify(legacyPayload), 'utf8');

    const migStore = new ConfigStore({ dataDir: legacyDir, scryptParams: testScrypt });
    assert.equal(migStore.getVaultStatus().state, 'needs_migration');
    migStore.setupVault('MigratedMasterPass9!');
    assert.equal(migStore.isVaultUnlocked(), true);
    assert.equal(migStore.getSecrets().username, 'legacy_user');
    assert.equal(migStore.getSecrets().password, 'LegacyPassword123!');
    assert.equal(fs.existsSync(path.join(legacyDir, 'vault.json')), true);
    assert.equal(fs.existsSync(path.join(legacyDir, '.key')), false);
    assert.equal(fs.existsSync(path.join(legacyDir, 'secrets.json')), false);
  } finally {
    fs.rmSync(legacyDir, { recursive: true, force: true });
  }
});

test('RunnerTokenStore enforces least-privilege payload and rejects invalid modes or missing secrets', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-runner-test-'));
  try {
    const store = new RunnerTokenStore({ dataDir: tmpDir, platform: 'darwin' });
    assert.equal(store.getSupportInfo().supported, false);
    assert.throws(
      () => store.saveScopedToken('job1', { accountId: 'acc-1', refreshToken: 'tok' }),
      /not supported/i
    );

    // Mock DPAPI layer to test payload sanitization strictly
    const captured = [];
    const mockStore = new RunnerTokenStore({ dataDir: tmpDir, platform: 'win32' });
    mockStore._cachedSupport = { supported: true, backend: 'windows_dpapi', reason: null };
    mockStore._dpapiProtect = (plain) => {
      captured.push(JSON.parse(plain));
      return Buffer.from(plain, 'utf8').toString('base64');
    };
    mockStore._dpapiUnprotect = (b64) => Buffer.from(b64, 'base64').toString('utf8');

    mockStore.saveScopedToken('bananaJob1', {
      mode: 'list_only',
      accountId: 'acc-1',
      refreshToken: 'rt_test_123',
      password: 'NEVER_STORE_PASSWORD',
      sharedSecret: 'NEVER_STORE_SHARED',
      identitySecret: 'NEVER_STORE_IDENTITY_IN_LIST_ONLY',
      revocationCode: ['R', '99999'].join(''),
    });

    assert.equal(captured.length, 1);
    assert.equal(captured[0].refreshToken, 'rt_test_123');
    assert.equal(captured[0].password, undefined);
    assert.equal(captured[0].sharedSecret, undefined);
    assert.equal(captured[0].identitySecret, undefined);
    assert.equal(captured[0].revocationCode, undefined);

    const loaded = mockStore.loadScopedToken('bananaJob1');
    assert.equal(loaded.refreshToken, 'rt_test_123');
    assert.equal(loaded.identitySecret, undefined);

    // list_and_confirm requires identitySecret
    assert.throws(
      () =>
        mockStore.saveScopedToken('bananaJob2', {
          mode: 'list_and_confirm',
          accountId: 'acc-1',
          refreshToken: 'rt_test_123',
        }),
      /identitySecret/i
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SdaManager: atomic pre-SMS commit, server-enforced R-code gate, crash recovery, and encrypted .maFile export', async () => {
  const testScrypt = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-sda-test-'));
  try {
    const store = new ConfigStore({ dataDir: tmpDir, scryptParams: testScrypt });
    store.setupVault('SdaVaultMasterPass1!');
    const acc = store.addAccount({
      label: 'SDA Test',
      username: 'demo_sda_user',
      password: 'DemoPassword123!',
    });

    const synSteamId = ['7656', '1198', '000000001'].join('');
    const synShared = Buffer.from('unit-test-sda-shared-key').toString('base64');
    const synIdent = Buffer.from('unit-test-sda-identity-key').toString('base64');
    const synSec1 = Buffer.from('unit-test-sda-secret1-key').toString('base64');
    const synRev = ['R', '54321'].join('');
    const synWrongRev = ['R', '00000'].join('');

    const eventsOrder = [];
    class FakeLoginSession {
      constructor() {
        this._listeners = new Map();
        this.accessToken = 'fake_mobile_access_tok';
        this.refreshToken = 'fake_mobile_refresh_tok';
        this.steamID = { getSteamID64: () => synSteamId };
      }
      on(ev, fn) {
        this._listeners.set(ev, fn);
      }
      removeAllListeners() {
        this._listeners.clear();
      }
      async startWithCredentials() {
        setTimeout(() => this._listeners.get('authenticated')?.(), 5);
        return { actionRequired: false };
      }
      async getWebCookies() {
        return ['steamLoginSecure=demo'];
      }
    }

    class FakeSteamCommunity {
      setCookies() {}
      setMobileAppAccessToken(tok) {
        this._tok = tok;
      }
      enableTwoFactor(cb) {
        eventsOrder.push('enableTwoFactor');
        cb(null, {
          status: 1,
          shared_secret: synShared,
          identity_secret: synIdent,
          revocation_code: synRev,
          serial_number: '1234567890',
          token_gid: 'gid12345',
          secret_1: synSec1,
          uri: 'otpauth://totp/Steam:demo_sda_user',
          server_time: '1700000000',
          account_name: 'demo_sda_user',
        });
      }
      finalizeTwoFactor(_secretBuf, code, cb) {
        eventsOrder.push(`finalizeTwoFactor:${code}`);
        if (code === 'BAD00') {
          const err = new Error('Bad activation code');
          err.eresult = 89;
          return cb(err);
        }
        cb(null);
      }
    }

    const fakeTotp = {
      getTimeOffset: (cb) => cb(null, 0),
      getDeviceID: () => 'android:test-device-uuid',
      generateAuthCode: () => 'ABC12',
    };

    const sda = new SdaManager({
      configStore: store,
      dataDir: tmpDir,
      LoginSessionClass: FakeLoginSession,
      SteamCommunityClass: FakeSteamCommunity,
      SteamTotpLib: fakeTotp,
      scryptParams: testScrypt,
    });

    // Must acknowledge holds first
    await assert.rejects(
      () => sda.startEnrollment({ accountId: acc.id, acknowledgedHolds: false }),
      /acknowledge/i
    );

    // Step 1: startEnrollment commits pending secrets + encrypted recovery file BEFORE finalizeTwoFactor!
    const startRes = await sda.startEnrollment({ accountId: acc.id, acknowledgedHolds: true });
    assert.equal(startRes.state, 'awaiting_revocation_confirm');
    assert.equal(startRes.revocationCode, synRev);
    assert.equal(startRes.hasRecoveryFile, true);
    assert.equal(fs.existsSync(path.join(tmpDir, startRes.recoveryFileName)), true);

    // Vault already holds pending secrets with fullyEnrolled: false
    const pendingAcc = store.getAccountRaw(acc.id);
    assert.equal(pendingAcc.sharedSecret, synShared);
    assert.equal(pendingAcc.revocationCode, synRev);
    assert.equal(pendingAcc.fullyEnrolled, false);

    // Hard server-enforced revocation code gate blocks finalize with wrong R-code!
    await assert.rejects(
      () => sda.finalizeEnrollment({ activationCode: '99999', confirmedRevocationCode: synWrongRev }),
      /must match/i
    );
    assert.equal(eventsOrder.includes('finalizeTwoFactor:99999'), false);

    // Bad SMS code (EResult 89) keeps pending secrets intact for retry
    sda.confirmRevocationCode(synRev);
    await assert.rejects(
      () => sda.finalizeEnrollment({ activationCode: 'BAD00', confirmedRevocationCode: synRev }),
      /EResult 89/i
    );
    assert.equal(store.getAccountRaw(acc.id).sharedSecret, synShared);

    // Valid SMS code finalizes cleanly
    const finRes = await sda.finalizeEnrollment({ activationCode: '77889', confirmedRevocationCode: synRev });
    assert.equal(finRes.fullyEnrolled, true);
    assert.equal(store.getAccountRaw(acc.id).fullyEnrolled, true);

    // Encrypted .maFile export requires step-up token and round-trips cleanly
    await assert.rejects(
      async () => sda.exportMaFile({ accountId: acc.id, format: 'encrypted', exportPassphrase: 'ExportPass1!', stepUpToken: 'invalid' }),
      /Step-up/i
    );
    const stepUp = store.createStepUpToken('SdaVaultMasterPass1!');
    const exported = sda.exportMaFile({
      accountId: acc.id,
      format: 'encrypted',
      exportPassphrase: 'ExportPass1!',
      stepUpToken: stepUp.token,
    });
    assert.equal(exported.filename.endsWith('.sas-mafile.enc'), true);
    assert.equal(exported.content.includes(synShared), false);

    const decrypted = decryptExportedMaFile(exported.content, 'ExportPass1!');
    assert.equal(decrypted.shared_secret, synShared);
    assert.equal(decrypted.identity_secret, synIdent);
    assert.equal(decrypted.revocation_code, synRev);
    assert.equal(decrypted.serial_number, '1234567890');
    assert.equal(decrypted.token_gid, 'gid12345');
    assert.equal(decrypted.secret_1, synSec1);

    // Direct encryptExportedMaFile round-trip rejects wrong passphrase
    const directEnc = encryptExportedMaFile({ shared_secret: 'abc' }, 'BackupPass1!', testScrypt);
    assert.throws(() => decryptExportedMaFile(directEnc, 'WrongBackupPass1!'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SdaManager: async 1-tap DeviceConfirmation advances automatically & built-in LoginApprover approves/denies sign-ins', async () => {
  const testScrypt = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-sda-approve-'));
  try {
    const store = new ConfigStore({ dataDir: tmpDir, scryptParams: testScrypt });
    store.setupVault('SdaApprovePass1!');
    const acc = store.addAccount({
      label: 'Phone Approval Acc',
      username: 'demo_phone_user',
      password: 'DemoPassword123!',
    });

    const synSteamId = ['7656', '1198', '000000002'].join('');
    const synShared = Buffer.from('unit-test-sda-shared-two').toString('base64');
    const synIdent = Buffer.from('unit-test-sda-ident-two!').toString('base64');
    const synRev = ['R', '67890'].join('');

    let triggerApprove = null;
    class DeferredApprovalLoginSession {
      constructor() {
        this._listeners = new Map();
        this.accessToken = 'fake_mobile_access_tok_2';
        this.refreshToken = 'fake_mobile_refresh_tok_2';
        this.steamID = { getSteamID64: () => synSteamId };
      }
      on(ev, fn) {
        this._listeners.set(ev, fn);
      }
      removeAllListeners() {
        this._listeners.clear();
      }
      async refreshAccessToken() {
        this.accessToken = 'fake_refreshed_mobile_access_tok';
      }
      async startWithCredentials() {
        triggerApprove = () => this._listeners.get('authenticated')?.();
        return {
          actionRequired: true,
          validActions: [{ type: 4 }], // EAuthSessionGuardType.DeviceConfirmation ONLY (no code!)
        };
      }
      async getWebCookies() {
        return ['steamLoginSecure=demo2'];
      }
    }

    class FakeCommunity {
      setCookies() {}
      setMobileAppAccessToken() {}
      enableTwoFactor(cb) {
        cb(null, {
          status: 1,
          shared_secret: synShared,
          identity_secret: synIdent,
          revocation_code: synRev,
          serial_number: '9876543210',
          token_gid: 'gid999',
          secret_1: Buffer.from('unit-test-sec1-val').toString('base64'),
          uri: 'otpauth://totp/Steam:demo_phone_user',
          server_time: '1700000000',
          account_name: 'demo_phone_user',
        });
      }
    }

    const approvedCalls = [];
    class FakeLoginApprover {
      constructor(accessToken, sharedSecret) {
        this.accessToken = accessToken;
        this.sharedSecret = sharedSecret;
      }
      async getAuthSessionInfo(url) {
        assert.ok(url.includes('9988776655'));
        return {
          ip: '203.0.113.10',
          location: { city: 'Seattle', state: 'WA', geoloc: 'US' },
          platformType: 1,
          deviceFriendlyName: 'Gaming-PC',
          version: 1,
          locationMismatch: false,
          highUsageLogin: false,
          requestedPersistence: 1,
        };
      }
      async approveAuthSession(req) {
        approvedCalls.push(req);
      }
    }

    const fakeFetch = async () => ({
      ok: true,
      status: 200,
      json: async () => ({ response: { client_ids: ['9988776655'] } }),
    });

    const sda = new SdaManager({
      configStore: store,
      dataDir: tmpDir,
      LoginSessionClass: DeferredApprovalLoginSession,
      LoginApproverClass: FakeLoginApprover,
      SteamCommunityClass: FakeCommunity,
      SteamTotpLib: {
        getTimeOffset: (cb) => cb(null, 0),
        getDeviceID: () => 'android:test-dev-2',
        generateAuthCode: () => 'XYZ89',
      },
      fetchFn: fakeFetch,
      scryptParams: testScrypt,
    });

    // 1. Start enrollment -> returns awaiting_login_guard with acceptsGuardCode=false (no code box!)
    const startRes = await sda.startEnrollment({ accountId: acc.id, acknowledgedHolds: true });
    assert.equal(startRes.state, 'awaiting_login_guard');
    assert.equal(startRes.awaitingDeviceConfirm, true);
    assert.equal(startRes.acceptsGuardCode, false);

    // 2. Simulate user tapping "Approve" on their phone -> advances automatically to awaiting_revocation_confirm!
    const advancedPromise = new Promise((resolve) => {
      const handler = (st) => {
        if (st.state === 'awaiting_revocation_confirm') {
          sda.off('status', handler);
          resolve(st);
        }
      };
      sda.on('status', handler);
    });
    triggerApprove();
    const advancedState = await advancedPromise;
    assert.equal(advancedState.state, 'awaiting_revocation_confirm');

    // UI can fetch pending revocation code after async transition
    const pendingRev = sda.getPendingRevocationCode();
    assert.equal(pendingRev.revocationCode, synRev);

    // 3. Built-in Sign-In Approvals: list pending sign-in and approve it with 1 click
    const pendingLogins = await sda.getPendingLoginApprovals(acc.id);
    assert.equal(pendingLogins.sessions.length, 1);
    assert.equal(pendingLogins.sessions[0].deviceFriendlyName, 'Gaming-PC');
    assert.equal(pendingLogins.sessions[0].city, 'Seattle');

    const appRes = await sda.respondToLoginApproval({
      accountId: acc.id,
      clientId: '9988776655',
      version: 1,
      approve: true,
    });
    assert.equal(appRes.approved, true);
    assert.equal(approvedCalls.length, 1);
    assert.equal(approvedCalls[0].qrChallengeUrl, 'https://s.team/q/1/9988776655');
    assert.equal(approvedCalls[0].approve, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('Emergency Unlink Token enforces least privilege and removes 2FA with zero passwords even while Vault is LOCKED', async () => {
  const testScrypt = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-sda-unlink-'));
  try {
    const store = new ConfigStore({ dataDir: tmpDir, scryptParams: testScrypt });
    store.setupVault('EmergencyVaultPass1!');

    const synSteamId = ['7656', '1198', '000000003'].join('');
    const synShared = Buffer.from('unit-test-unlink-shared!').toString('base64');
    const synIdent = Buffer.from('unit-test-unlink-ident!!').toString('base64');
    const synRev = ['R', '24680'].join('');

    const acc = store.addAccount({
      label: 'Locked Out Account',
      username: 'demo_locked_user',
      password: 'DemoPassword123!',
      sharedSecret: synShared,
      identitySecret: synIdent,
      revocationCode: synRev,
      mobileRefreshToken: 'mob_rt_emergency_123',
      steamId: synSteamId,
      fullyEnrolled: true,
      sdaManaged: true,
    });

    // Mock DPAPI layer to inspect exact encrypted payload
    const capturedProtected = [];
    const tokenStore = new RunnerTokenStore({ dataDir: tmpDir, platform: 'win32' });
    tokenStore._cachedSupport = { supported: true, backend: 'windows_dpapi', reason: null };
    tokenStore._dpapiProtect = (plain) => {
      capturedProtected.push(JSON.parse(plain));
      return Buffer.from(plain, 'utf8').toString('base64');
    };
    tokenStore._dpapiUnprotect = (b64) => Buffer.from(b64, 'base64').toString('utf8');

    const disabledRevCodes = [];
    class FakeRefreshLoginSession {
      constructor() {
        this.accessToken = '';
        this.refreshToken = '';
      }
      async refreshAccessToken() {
        assert.equal(this.refreshToken, 'mob_rt_emergency_123');
        this.accessToken = 'refreshed_access_tok_for_disable';
      }
      async getWebCookies() {
        return ['steamLoginSecure=demo_disable'];
      }
    }
    class FakeDisableCommunity {
      setCookies() {}
      setMobileAppAccessToken(tok) {
        assert.equal(tok, 'refreshed_access_tok_for_disable');
      }
      disableTwoFactor(revCode, cb) {
        disabledRevCodes.push(revCode);
        cb(null);
      }
    }

    const sda = new SdaManager({
      configStore: store,
      runnerTokenStore: tokenStore,
      dataDir: tmpDir,
      LoginSessionClass: FakeRefreshLoginSession,
      SteamCommunityClass: FakeDisableCommunity,
      scryptParams: testScrypt,
    });

    // Sync creates least-privilege Emergency Unlink Token (NO password/sharedSecret/identitySecret!)
    const synced = sda.syncAllEmergencyUnlinkTokens();
    assert.equal(synced, 1);
    assert.equal(capturedProtected.length, 1);
    assert.equal(capturedProtected[0].mobileRefreshToken, 'mob_rt_emergency_123');
    assert.equal(capturedProtected[0].revocationCode, synRev);
    assert.equal(capturedProtected[0].password, undefined);
    assert.equal(capturedProtected[0].sharedSecret, undefined);
    assert.equal(capturedProtected[0].identitySecret, undefined);

    // Public list NEVER exposes revocationCode or mobileRefreshToken
    const listed = sda.listEmergencyUnlinkAccounts();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].accountId, acc.id);
    assert.equal(listed[0].revocationCode, undefined);
    assert.equal(listed[0].mobileRefreshToken, undefined);

    // LOCK THE VAULT COMPLETELY!
    store.lockVault();
    assert.equal(store.isVaultUnlocked(), false);

    // Must require confirmedHold === true
    await assert.rejects(
      () => sda.emergencyDisableTwoFactor({ accountId: acc.id, confirmedHold: false }),
      /confirm/i
    );

    // Emergency remove succeeds while Vault is 100% LOCKED with ZERO passwords!
    const res = await sda.emergencyDisableTwoFactor({ accountId: acc.id, confirmedHold: true });
    assert.equal(res.disabled, true);
    assert.equal(res.emergency, true);
    assert.deepEqual(disabledRevCodes, [synRev]);

    // Token is shredded after successful unlink
    assert.equal(sda.listEmergencyUnlinkAccounts().length, 0);
    assert.equal(tokenStore.loadEmergencyUnlinkToken(acc.id), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('OS Quick-Unlock (Windows Hello / PIN), machine-change mandatory 2FA, and cross-OS encrypted transfer bundles', () => {
  const testScrypt = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-pc-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-pc-b-'));
  try {
    // 1. Verify RFC 6238 TOTP generation & verification
    const testSecret = generateTotpSecretBase32(20);
    const liveCode = generateTotpCode(testSecret);
    assert.match(liveCode, /^\d{6}$/);
    assert.equal(verifyTotpCode(testSecret, liveCode), true);
    assert.equal(verifyTotpCode(testSecret, '000000'), liveCode === '000000');

    const makeMockTokenStore = (dir) => {
      const ts = new RunnerTokenStore({ dataDir: dir, platform: 'win32' });
      ts._cachedSupport = { supported: true, backend: 'windows_dpapi', reason: null };
      ts._dpapiProtect = (plain) => Buffer.from(plain, 'utf8').toString('base64');
      ts._dpapiUnprotect = (b64) => Buffer.from(b64, 'base64').toString('utf8');
      return ts;
    };
    const mockOsAuth = {
      getSupportInfo: () => ({
        supported: true,
        method: 'windows_hello',
        label: 'Windows Hello (Face / Fingerprint / PIN)',
        reason: null,
      }),
    };

    const tsA = makeMockTokenStore(dirA);
    const storeA = new ConfigStore({
      dataDir: dirA,
      scryptParams: testScrypt,
      runnerTokenStore: tsA,
      osAuthService: mockOsAuth,
      machineFingerprint: 'machine-fingerprint-computer-A',
    });

    // Setup vault on Computer A -> OS Quick-Unlock auto-enrolled!
    storeA.setupVault('MasterPassComputerA1!');
    const synShared = Buffer.from('unit-test-transfer-shared').toString('base64');
    const synRev = ['R', '13579'].join('');
    storeA.addAccount({
      label: 'Transfer Main',
      username: 'demo_transfer_user',
      password: 'TransferSteamPassword!',
      sharedSecret: synShared,
      revocationCode: synRev,
      fullyEnrolled: true,
      sdaManaged: true,
    });
    storeA.updatePluginConfig('cs2', { enabled: false });
    storeA.upsertTimedSell({
      id: 'xferjob1',
      name: 'Daily Bananas',
      pluginId: 'banana',
      maxItems: 50,
      sellTime: '11:00',
    });

    // Lock & unlock via OS Quick-Unlock on Computer A (no Master Passphrase needed!)
    storeA.lockVault();
    assert.equal(storeA.getVaultStatus().osUnlockReady, true);
    assert.throws(() => storeA.unlockVaultWithOsAuth({ verified: false }), /did not succeed/i);
    storeA.unlockVaultWithOsAuth({ verified: true });
    assert.equal(storeA.isVaultUnlocked(), true);
    assert.equal(storeA.getSecrets().username, 'demo_transfer_user');

    // 2. Transfer Bundle WITHOUT Vault TOTP -> cryptographically binds 6-digit One-Time Transfer Code
    const stepUp1 = storeA.createStepUpToken('MasterPassComputerA1!');
    const exported1 = storeA.exportTransferBundle({
      stepUpToken: stepUp1.token,
      transferPassphrase: 'TransferBundlePass1!',
      includeHistory: true,
    });
    assert.equal(exported1.twoFactorMode, 'transfer_code');
    assert.match(exported1.transferCode, /^\d{6}$/);
    assert.equal(exported1.content.includes('TransferSteamPassword!'), false);

    // Import onto Computer B -> fails with missing/wrong 6-digit code, succeeds with right code!
    const tsB = makeMockTokenStore(dirB);
    const storeB = new ConfigStore({
      dataDir: dirB,
      scryptParams: testScrypt,
      runnerTokenStore: tsB,
      osAuthService: mockOsAuth,
      machineFingerprint: 'machine-fingerprint-computer-B',
    });
    assert.throws(
      () =>
        storeB.importTransferBundle({
          bundle: exported1.content,
          transferPassphrase: 'TransferBundlePass1!',
          twoFactorCode: '',
        }),
      /6-digit/i
    );
    assert.throws(
      () =>
        storeB.importTransferBundle({
          bundle: exported1.content,
          transferPassphrase: 'TransferBundlePass1!',
          twoFactorCode: exported1.transferCode === '111111' ? '222222' : '111111',
        }),
      /Incorrect/i
    );

    const impRes1 = storeB.importTransferBundle({
      bundle: exported1.content,
      transferPassphrase: 'TransferBundlePass1!',
      twoFactorCode: exported1.transferCode,
      newMasterPassphrase: 'NewComputerMasterPass2!',
    });
    assert.equal(impRes1.summary.accountCount, 1);
    assert.equal(impRes1.summary.sdaCount, 1);
    assert.equal(impRes1.summary.timedSellCount, 1);
    assert.equal(storeB.getSecrets().sharedSecret, synShared);
    assert.equal(storeB.getConfig().plugins.cs2.enabled, false);
    assert.equal(storeB.getConfig().disabledPlugins.includes('cs2'), true);

    // 3. Enable Vault TOTP 2FA on Computer B -> moving vault.json to Computer C forces 2FA!
    const setup2fa = storeB.beginVault2faSetup();
    const validTotp = generateTotpCode(setup2fa.secretBase32);
    const confirm2fa = storeB.confirmVault2faSetup(validTotp);
    assert.equal(confirm2fa.enabled, true);
    assert.equal(confirm2fa.recoveryCodes.length, 8);
    storeB.lockVault();

    // Simulate opening Computer B's exact data/ folder on a brand-new Computer C!
    const storeC = new ConfigStore({
      dataDir: dirB,
      scryptParams: testScrypt,
      runnerTokenStore: tsB,
      osAuthService: mockOsAuth,
      machineFingerprint: 'machine-fingerprint-computer-C',
    });
    const statusC = storeC.getVaultStatus();
    assert.equal(statusC.machineChanged, true);
    assert.equal(statusC.requires2faOnUnlock, true);
    assert.equal(statusC.osUnlockReady, false);

    // OS Quick-Unlock MUST be blocked on Computer C!
    assert.throws(() => storeC.unlockVaultWithOsAuth({ verified: true }), /New computer detected/i);
    // Master Passphrase alone MUST be blocked on Computer C without 2FA!
    assert.throws(() => storeC.unlockVault('NewComputerMasterPass2!'), /TWO_FACTOR|6-digit/i);
    // Wrong 2FA code MUST be blocked!
    assert.throws(
      () => storeC.unlockVault('NewComputerMasterPass2!', { twoFactorCode: '000001' }),
      /Invalid Vault 2FA code/i
    );
    // Valid single-use recovery code unlocks AND authorizes Computer C!
    const recCode = confirm2fa.recoveryCodes[0];
    storeC.unlockVault('NewComputerMasterPass2!', { twoFactorCode: recCode });
    assert.equal(storeC.isVaultUnlocked(), true);
    assert.equal(storeC.getVaultStatus().machineChanged, false);
    assert.equal(storeC.getVaultStatus().recoveryCodesRemaining, 7);

    // 4. Transfer Bundle WITH Vault TOTP enabled enforces TOTP on import!
    const stepUpC = storeC.createStepUpToken('NewComputerMasterPass2!');
    const exportedTotp = storeC.exportTransferBundle({
      stepUpToken: stepUpC.token,
      transferPassphrase: 'TotpTransferPass1!',
    });
    assert.equal(exportedTotp.twoFactorMode, 'totp');
    assert.equal(exportedTotp.transferCode, null);

    const dirD = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-pc-d-'));
    try {
      const storeD = new ConfigStore({
        dataDir: dirD,
        scryptParams: testScrypt,
        runnerTokenStore: makeMockTokenStore(dirD),
        osAuthService: mockOsAuth,
        machineFingerprint: 'machine-fingerprint-computer-D',
      });
      // Wrong TOTP fails BEFORE touching disk
      assert.throws(
        () =>
          storeD.importTransferBundle({
            bundle: exportedTotp.content,
            transferPassphrase: 'TotpTransferPass1!',
            twoFactorCode: '000001',
          }),
        /Invalid 6-digit Vault 2FA code/i
      );
      assert.equal(fs.existsSync(path.join(dirD, 'vault.json')), false);

      // Valid live TOTP succeeds!
      const liveTotpD = generateTotpCode(setup2fa.secretBase32);
      const impD = storeD.importTransferBundle({
        bundle: exportedTotp.content,
        transferPassphrase: 'TotpTransferPass1!',
        twoFactorCode: liveTotpD,
      });
      assert.equal(impD.summary.accountCount, 1);
      assert.equal(storeD.getVaultStatus().twoFactorEnabled, true);
    } finally {
      fs.rmSync(dirD, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  }
});

test('QR code generator: ISO/IEC 18004 format/version BCH, Reed-Solomon syndromes, and full Byte-mode round-trip decode', () => {
  // Independent GF(256) evaluator to verify Reed-Solomon syndromes on decoded QR blocks
  const exp = new Uint8Array(512);
  const log = new Uint8Array(256);
  for (let i = 0, x = 1; i < 255; i++) {
    exp[i] = x;
    log[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
  for (let i = 255; i < 512; i++) exp[i] = exp[i - 255];
  const gfMul = (a, b) => (a === 0 || b === 0 ? 0 : exp[log[a] + log[b]]);
  const evalPoly = (coeffs, xVal) => {
    let acc = 0;
    for (const c of coeffs) acc = gfMul(acc, xVal) ^ c;
    return acc;
  };

  const MASK_FNS = [
    (r, c) => (r + c) % 2 === 0,
    (r) => r % 2 === 0,
    (_r, c) => c % 3 === 0,
    (r, c) => (r + c) % 3 === 0,
    (r, c) => (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0,
    (r, c) => ((r * c) % 2) + ((r * c) % 3) === 0,
    (r, c) => (((r * c) % 2) + ((r * c) % 3)) % 2 === 0,
    (r, c) => (((r + c) % 2) + ((r * c) % 3)) % 2 === 0,
  ];

  // Expected EC Level M block shapes for tested versions
  const BLOCKS_M = {
    1: { ec: 10, g1: 1, d1: 16, g2: 0, d2: 0 },
    8: { ec: 22, g1: 2, d1: 38, g2: 2, d2: 39 },
    10: { ec: 26, g1: 4, d1: 43, g2: 1, d2: 44 },
  };

  const secret = generateTotpSecretBase32();
  const otpUri = buildTotpOtpAuthUri({ secretBase32: secret, accountLabel: 'Vault' });
  const longPayload = `${otpUri}&note=${'A'.repeat(60)}`;

  for (const payload of ['HELLO-QR', otpUri, longPayload]) {
    const qr = generateQrMatrix(payload);
    const { size, version, modules, isFunction } = qr;
    assert.equal(size, 17 + 4 * version);

    // 1. Verify dark module at (4*V + 9, 8)
    assert.equal(modules[4 * version + 9][8], 1);

    // 2. Read BOTH copies of 15-bit format info and verify they match & pass BCH(15,5)
    let fmt1 = 0;
    for (let i = 0; i <= 5; i++) fmt1 = (fmt1 << 1) | modules[8][i];
    fmt1 = (fmt1 << 1) | modules[8][7];
    fmt1 = (fmt1 << 1) | modules[8][8];
    fmt1 = (fmt1 << 1) | modules[7][8];
    for (let i = 5; i >= 0; i--) fmt1 = (fmt1 << 1) | modules[i][8];

    let fmt2 = 0;
    for (let i = 0; i < 7; i++) fmt2 = (fmt2 << 1) | modules[size - 1 - i][8];
    for (let i = 0; i < 8; i++) fmt2 = (fmt2 << 1) | modules[8][size - 8 + i];

    assert.equal(fmt1, fmt2, 'Both format info copies must be identical');
    const unmaskedFmt = fmt1 ^ 0x5412;
    let fmtRem = unmaskedFmt;
    for (let i = 14; i >= 10; i--) {
      if ((fmtRem >> i) & 1) fmtRem ^= 0x537 << (i - 10);
    }
    assert.equal(fmtRem, 0, 'Format info BCH(15,5) syndrome must be 0');
    const ecBits = (unmaskedFmt >> 13) & 3;
    const maskIdx = (unmaskedFmt >> 10) & 7;
    assert.equal(ecBits, 0b00, 'EC Level M indicator must be 00');
    assert.equal(maskIdx, qr.mask);

    // 3. For V >= 7, read BOTH version info blocks and verify BCH(18,6)
    if (version >= 7) {
      let v1 = 0;
      let v2 = 0;
      for (let i = 17; i >= 0; i--) {
        const a = size - 11 + (i % 3);
        const b = Math.floor(i / 3);
        v1 = (v1 << 1) | modules[a][b];
        v2 = (v2 << 1) | modules[b][a];
      }
      assert.equal(v1, v2, 'Both version info blocks must match');
      assert.equal(v1 >> 12, version);
      let vRem = v1;
      for (let i = 17; i >= 12; i--) {
        if ((vRem >> i) & 1) vRem ^= 0x1f25 << (i - 12);
      }
      assert.equal(vRem, 0, 'Version info BCH(18,6) syndrome must be 0');
    }

    // 4. Unmask and extract interleaved codewords in zig-zag order
    const maskFn = MASK_FNS[maskIdx];
    const bits = [];
    let upward = true;
    for (let rightCol = size - 1; rightCol >= 1; rightCol -= 2) {
      if (rightCol === 6) rightCol = 5;
      for (let step = 0; step < size; step++) {
        const r = upward ? size - 1 - step : step;
        for (let dc = 0; dc < 2; dc++) {
          const c = rightCol - dc;
          if (isFunction[r][c]) continue;
          bits.push(modules[r][c] ^ (maskFn(r, c) ? 1 : 0));
        }
      }
      upward = !upward;
    }

    const cwCount = Math.floor(bits.length / 8);
    const codewords = new Uint8Array(cwCount);
    for (let i = 0; i < cwCount; i++) {
      let val = 0;
      for (let b = 0; b < 8; b++) val = (val << 1) | bits[i * 8 + b];
      codewords[i] = val;
    }

    // 5. De-interleave blocks & verify EVERY Reed-Solomon block has zero syndrome at all roots
    const blkSpec = BLOCKS_M[version];
    assert.ok(blkSpec, `Test spec present for QR version ${version}`);
    const totalBlocks = blkSpec.g1 + blkSpec.g2;
    const dataBlocks = [];
    for (let i = 0; i < blkSpec.g1; i++) dataBlocks.push(new Uint8Array(blkSpec.d1));
    for (let i = 0; i < blkSpec.g2; i++) dataBlocks.push(new Uint8Array(blkSpec.d2));
    const ecBlocks = Array.from({ length: totalBlocks }, () => new Uint8Array(blkSpec.ec));

    let pos = 0;
    const maxD = Math.max(blkSpec.d1, blkSpec.d2);
    for (let i = 0; i < maxD; i++) {
      for (let b = 0; b < totalBlocks; b++) {
        if (i < dataBlocks[b].length) dataBlocks[b][i] = codewords[pos++];
      }
    }
    for (let i = 0; i < blkSpec.ec; i++) {
      for (let b = 0; b < totalBlocks; b++) {
        ecBlocks[b][i] = codewords[pos++];
      }
    }

    for (let b = 0; b < totalBlocks; b++) {
      const fullPoly = Uint8Array.from([...dataBlocks[b], ...ecBlocks[b]]);
      for (let r = 0; r < blkSpec.ec; r++) {
        assert.equal(
          evalPoly(fullPoly, exp[r]),
          0,
          `RS syndrome for block ${b} root ${r} must be 0`
        );
      }
    }

    // 6. Decode Byte-mode bitstream back to exact original UTF-8 string
    const flatData = Buffer.concat(dataBlocks.map((d) => Buffer.from(d)));
    const dataBits = [];
    for (const byte of flatData) {
      for (let b = 7; b >= 0; b--) dataBits.push((byte >> b) & 1);
    }
    let bp = 0;
    const readBits = (n) => {
      let v = 0;
      for (let i = 0; i < n; i++) v = (v << 1) | dataBits[bp++];
      return v;
    };
    const mode = readBits(4);
    assert.equal(mode, 0b0100, 'Mode indicator must be Byte (0100)');
    const len = readBits(version <= 9 ? 8 : 16);
    const decodedBytes = Buffer.alloc(len);
    for (let i = 0; i < len; i++) decodedBytes[i] = readBits(8);
    assert.equal(decodedBytes.toString('utf8'), payload);
  }

  // Verify SVG & Data URL formatting
  const svg = generateQrSvg(otpUri);
  assert.ok(svg.startsWith('<svg '));
  assert.ok(svg.includes('shape-rendering="crispEdges"'));
  const dataUrl = generateQrDataUrl(otpUri);
  assert.ok(dataUrl.startsWith('data:image/svg+xml;base64,'));
});

test('Sell failure reporting: AutoSeller surfaces failedCount/errors and SteamClient cleans HTML & HTTP status reasons', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-sell-err-'));
  try {
    const store = new ConfigStore({
      dataDir: dir,
      scryptParams: { N: 16384, r: 8, p: 1 },
    });
    store.setupVault('SellErrorTestPass1!');
    store.updateConfig({
      general: { dryRun: false, demoMode: false, listingDelayMs: 500 },
    });

    // 1. Test SteamClientService.sellMarketItem error cleanup (HTML message + HTTP 403/429/502)
    const steam = new SteamClientService(store);
    steam.status = 'connected';
    steam.steamId = ['7656', '1198', '000000001'].join('');
    steam.sessionId = 'sess123';
    steam.cookies = ['sessionid=sess123'];

    let nextMockResponse = {
      statusCode: 400,
      body: {
        success: false,
        message: 'You cannot sell any items until your <a href="#">previous action</a> completes.&nbsp;Try again.',
      },
    };
    steam.community = {
      httpRequestPost(_opts, cb) {
        cb(null, { statusCode: nextMockResponse.statusCode }, nextMockResponse.body);
      },
    };

    await assert.rejects(
      () =>
        steam.sellMarketItem({
          appId: 2923300,
          contextId: 2,
          assetId: '101',
          amount: 1,
          sellerReceivesCents: 1,
        }),
      /You cannot sell any items until your previous action completes\. Try again\./
    );

    nextMockResponse = { statusCode: 403, body: null };
    await assert.rejects(
      () =>
        steam.sellMarketItem({
          appId: 2923300,
          contextId: 2,
          assetId: '102',
          amount: 1,
          sellerReceivesCents: 1,
        }),
      /HTTP 403.*web session expired/i
    );

    nextMockResponse = { statusCode: 429, body: null };
    await assert.rejects(
      () =>
        steam.sellMarketItem({
          appId: 2923300,
          contextId: 2,
          assetId: '103',
          amount: 1,
          sellerReceivesCents: 1,
        }),
      /HTTP 429/i
    );

    // 2. Test AutoSellerService.sellItems returns failedCount + errors with exact Steam reason
    const mockSteam = {
      isLoggedIn: () => true,
      walletCurrency: getCurrencyInfo(1),
      async sellMarketItem({ assetId }) {
        if (assetId === 'fail-1') {
          throw new Error('Your account is currently restricted from using the Community Market.');
        }
        return { success: true, listingId: 'L999', requiresConfirmation: false };
      },
    };
    const mockConf = {
      registerExpectedListing: () => 'exp-1',
      unregisterExpectedListing: () => {},
      checkAndProcess: async () => {},
    };
    const seller = new AutoSellerService({
      steamClient: mockSteam,
      pricingEngine: { deleteItem: () => false },
      confirmationManager: mockConf,
      pluginManager: { getAll: () => [], get: () => null },
      configStore: store,
    });

    const batchRes = await seller.sellItems([
      {
        pluginId: 'banana',
        gameName: 'Banana',
        appId: 2923300,
        contextId: 2,
        assetId: 'fail-1',
        amount: 1,
        sellableAmount: 1,
        marketHashName: 'Banana',
        pricing: { strategy: 'fixed', basisLabel: 'Fixed $0.03', buyerPaysUsd: 0.03, sellerReceivesUsd: 0.01, sellerReceivesCents: 1 },
      },
      {
        pluginId: 'banana',
        gameName: 'Banana',
        appId: 2923300,
        contextId: 2,
        assetId: 'ok-1',
        amount: 1,
        sellableAmount: 1,
        marketHashName: 'Green Banana',
        pricing: { strategy: 'fixed', basisLabel: 'Fixed $0.03', buyerPaysUsd: 0.03, sellerReceivesUsd: 0.01, sellerReceivesCents: 1 },
      },
    ]);

    assert.equal(batchRes.processedCount, 1);
    assert.equal(batchRes.failedCount, 1);
    assert.equal(batchRes.errors.length, 1);
    assert.equal(batchRes.errors[0].itemName, 'Banana');
    assert.match(batchRes.errors[0].error, /restricted from using the Community Market/i);

    // History record also retains the exact error reason
    const histErr = store.getHistory().listings.find((l) => l.status === 'error');
    assert.ok(histErr);
    assert.match(histErr.error, /restricted from using the Community Market/i);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('Bongo Cat plugin: parses AppID 3419430 quality/itemslot/event tags, sells duplicate commons, and protects events & legendaries', async () => {
  const loaded = await pluginManager.loadAll();
  assert.ok(loaded.some((p) => p.id === 'bongo_cat' && p.appId === 3419430 && p.contextId === 2));

  const cfg = bongoCatPlugin.defaultConfig;
  const demoItems = bongoCatPlugin.getDemoInventory().map((r) => bongoCatPlugin.parseItem(r));

  const beanie = demoItems.find((i) => i.name === 'Beanie');
  assert.equal(beanie.rarity, 'Common');
  assert.equal(beanie.category, 'Hat');
  assert.equal(beanie.amount, 4);
  const beanieMatch = bongoCatPlugin.matchesCriteria(beanie, cfg, {
    seenUnitsBefore: 0,
    stackAmount: 4,
    totalCopies: 4,
  });
  assert.equal(beanieMatch.matched, true);
  assert.equal(beanieMatch.sellableAmount, 3); // Keep 1, sell 3

  const singleEmoji = demoItems.find((i) => i.name === 'Heart Eyes');
  assert.equal(singleEmoji.category, 'Emoji');
  const singleMatch = bongoCatPlugin.matchesCriteria(singleEmoji, cfg, {
    seenUnitsBefore: 0,
    stackAmount: 1,
    totalCopies: 1,
  });
  assert.equal(singleMatch.matched, false);

  const crown = demoItems.find((i) => i.name === 'Royal Crown');
  assert.equal(crown.rarity, 'Legendary');
  assert.equal(
    bongoCatPlugin.matchesCriteria(crown, cfg, { seenUnitsBefore: 0, stackAmount: 2, totalCopies: 2 }).matched,
    false
  );

  const pumpkin = demoItems.find((i) => i.name === 'Pumpkin Hat');
  assert.equal(pumpkin.event, 'Halloween 2025');
  const eventMatch = bongoCatPlugin.matchesCriteria(pumpkin, cfg, {
    seenUnitsBefore: 0,
    stackAmount: 3,
    totalCopies: 3,
  });
  assert.equal(eventMatch.matched, false);
  assert.match(eventMatch.reasons[0], /Event item/i);

  // Verify disabling a Game Plugin does NOT hide its items from Full Inventory Explorer!
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-inv-indep-'));
  try {
    const store = new ConfigStore({ dataDir: tmpDir, scryptParams: { N: 16384, r: 8, p: 1 } });
    store.setupVault('InvIndepPass123!');
    store.ensurePluginDefaults([bananaPlugin, bongoCatPlugin]);
    store.updatePluginConfig('bongo_cat', { ...bongoCatPlugin.defaultConfig, enabled: false });
    store.updateConfig({ general: { demoMode: true } });

    const mockPricing = {
      getCachedSummary: () => null,
      getActiveAccountCacheKey: () => 'demo',
      pruneUnownedItems: () => {},
    };
    const mockPluginMgr = {
      getAll: () => [bananaPlugin, bongoCatPlugin],
      get: (id) => (id === 'banana' ? bananaPlugin : id === 'bongo_cat' ? bongoCatPlugin : null),
    };
    const seller = new AutoSellerService({
      steamClient: { isLoggedIn: () => false, walletCurrency: getCurrencyInfo(1) },
      pricingEngine: mockPricing,
      confirmationManager: {},
      pluginManager: mockPluginMgr,
      configStore: store,
    });

    const fullInv = await seller.loadFullInventory();
    const bongoLoaded = fullInv.items.filter((i) => i.pluginId === 'bongo_cat');
    assert.ok(bongoLoaded.length > 0, 'Disabled plugin items must still appear in Full Inventory');
    assert.equal(bongoLoaded[0].ruleMatched, false);
    assert.match(bongoLoaded[0].ruleReasons[0], /Auto-Sell plugin disabled/i);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Multi-Device LAN Cluster: AES-256-GCM packets, Priority + Automatic Failover, Transfer key sharing, and Standby gating', async () => {
  // 1. Encrypted LAN packet round-trip, wrong key, tamper, and anti-replay rejection
  const clusterKey = crypto.randomBytes(32).toString('hex');
  const wrongKey = crypto.randomBytes(32).toString('hex');
  const now = Date.now();
  const payload = {
    type: 'heartbeat',
    nodeId: 'node_desktop_01',
    nodeName: 'Desktop',
    priority: 100,
    ts: now,
  };
  const pkt = encryptClusterPacket(payload, clusterKey);
  // Plaintext must NOT contain device name on the wire
  assert.equal(pkt.toString('utf8').includes('Desktop'), false);
  const decoded = decryptClusterPacket(pkt, clusterKey, now + 500);
  assert.equal(decoded?.nodeId, 'node_desktop_01');
  assert.equal(decoded?.priority, 100);
  // Wrong cluster key rejected
  assert.equal(decryptClusterPacket(pkt, wrongKey, now + 500), null);
  // Anti-replay (> 60s old) rejected
  assert.equal(decryptClusterPacket(pkt, clusterKey, now + 120_000), null);
  // Tampered ciphertext rejected
  const tampered = JSON.parse(pkt.toString('utf8'));
  tampered.ct = Buffer.from('tampered-bytes').toString('base64');
  assert.equal(decryptClusterPacket(Buffer.from(JSON.stringify(tampered)), clusterKey, now + 500), null);

  // 2. Deterministic Priority + Automatic Failover election
  const desktop = {
    nodeId: 'node_desktop',
    nodeName: 'Desktop',
    priority: 100,
    roleMode: 'auto',
    vaultUnlocked: true,
    steamConnected: true,
    isSelling: false,
    lastSeenAt: now,
  };
  const laptop = {
    nodeId: 'node_laptop',
    nodeName: 'Laptop',
    priority: 50,
    roleMode: 'auto',
    vaultUnlocked: true,
    steamConnected: true,
    isSelling: false,
    lastSeenAt: now,
  };

  // Both online: Desktop (100) is Primary, Laptop (50) is Standby
  const desktopView = electClusterLeader(desktop, [laptop], { failoverTimeoutMs: 20_000, nowMs: now });
  const laptopView = electClusterLeader(laptop, [desktop], { failoverTimeoutMs: 20_000, nowMs: now });
  assert.equal(desktopView.isPrimary, true);
  assert.equal(laptopView.isPrimary, false);
  assert.equal(laptopView.leader.nodeId, 'node_desktop');

  // Automatic Failover: Desktop misses heartbeats (> 20s ago) -> Laptop promotes to Primary!
  const staleDesktop = { ...desktop, lastSeenAt: now - 25_000 };
  const failoverView = electClusterLeader(laptop, [staleDesktop], { failoverTimeoutMs: 20_000, nowMs: now });
  assert.equal(failoverView.isPrimary, true);
  assert.equal(failoverView.leader.nodeId, 'node_laptop');

  // Standby-Only mode never promotes even when alone
  const codeOnly = { ...laptop, roleMode: 'standby_only' };
  const codeOnlyView = electClusterLeader(codeOnly, [], { failoverTimeoutMs: 20_000, nowMs: now });
  assert.equal(codeOnlyView.isPrimary, false);
  assert.equal(codeOnlyView.role, 'standby');

  // Yield mid-batch: if Laptop is actively selling when Desktop wakes up, Desktop briefly yields
  const sellingLaptop = { ...laptop, isSelling: true, lastSeenAt: now };
  const yieldView = electClusterLeader(desktop, [sellingLaptop], { failoverTimeoutMs: 20_000, nowMs: now });
  assert.equal(yieldView.isPrimary, false);
  assert.match(yieldView.reason, /finish its active selling batch/i);

  // 3. Transfer bundle preserves shared clusterKey across PCs while keeping unique nodeId & lower backup priority!
  const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-cl1-'));
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-cl2-'));
  try {
    const testScrypt = { N: 16384, r: 8, p: 1 };
    const store1 = new ConfigStore({ dataDir: dir1, scryptParams: testScrypt, machineFingerprint: 'fp-pc-1' });
    store1.setupVault('ClusterTestPass1!');
    const pc1NodeId = store1.getLocalNodeId();
    const pc1Key = store1.getClusterKey();
    assert.match(pc1Key, /^[0-9a-f]{64}$/);
    const stepUp1 = store1.createStepUpToken('ClusterTestPass1!');
    const exported = store1.exportTransferBundle({
      stepUpToken: stepUp1.token,
      transferPassphrase: 'ClusterTransfer1!',
    });

    const store2 = new ConfigStore({ dataDir: dir2, scryptParams: testScrypt, machineFingerprint: 'fp-pc-2' });
    store2.importTransferBundle({
      bundle: exported.content,
      transferPassphrase: 'ClusterTransfer1!',
      twoFactorCode: exported.transferCode,
    });
    assert.equal(store2.getClusterKey(), pc1Key, 'Cloned PC must share exact same encrypted LAN clusterKey');
    assert.equal(deriveClusterId(store2.getClusterKey()), deriveClusterId(pc1Key));
    assert.notEqual(store2.getLocalNodeId(), pc1NodeId, 'Cloned PC must have its own unique nodeId');
    assert.ok(store2.getConfig().cluster.priority < store1.getConfig().cluster.priority, 'Cloned PC starts at lower backup priority');

    // Test manual revealClusterKey & setClusterKey persistence to disk
    const revStep = store1.createStepUpToken('ClusterTestPass1!');
    assert.equal(store1.revealClusterKey({ stepUpToken: revStep.token }), pc1Key);
    const manualKey = crypto.randomBytes(32).toString('hex');
    const setStep = store2.createStepUpToken('ClusterTransfer1!');
    assert.equal(store2.setClusterKey(manualKey, { stepUpToken: setStep.token }), manualKey);
    assert.equal(store2.getClusterKey(), manualKey);
    const setBackStep = store2.createStepUpToken('ClusterTransfer1!');
    store2.setClusterKey(pc1Key, { stepUpToken: setBackStep.token });
    assert.equal(store2.getClusterKey(), pc1Key);

    // 4. Standby gating: scheduled Timed Sell & background Auto-Confirm skip cleanly when Standby
    const coord2 = new ClusterCoordinator({ configStore: store2 });
    // Inject a live higher-priority Primary peer
    coord2.peers.set(pc1NodeId, {
      nodeId: pc1NodeId,
      nodeName: 'Main Desktop',
      platform: 'win32',
      priority: 100,
      roleMode: 'auto',
      vaultUnlocked: true,
      steamConnected: true,
      isSelling: false,
      lastSeenAt: Date.now(),
    });
    assert.equal(coord2.shouldRunAutomation(), false);

    // Background confirmation poll skips calling Steam when Standby
    let steamConfCalls = 0;
    const cm = new ConfirmationManager(
      {
        isLoggedIn: () => true,
        getConfirmations: async () => {
          steamConfCalls += 1;
          return [];
        },
      },
      store2,
      { clusterCoordinator: coord2 }
    );
    await cm.checkAndProcess({ isBackgroundPoll: true });
    assert.equal(steamConfCalls, 0);

    // Scheduled Timed Sell skips cleanly with skipped_standby
    const savedJob = store2.upsertTimedSell({
      name: 'Daily Banana',
      mode: 'specific_item',
      pluginId: 'banana',
      targetItemName: 'Banana',
      pricingMode: 'fixed',
      fixedPriceUsd: 0.03,
      maxItems: 10,
      sellTime: '11:00',
    });
    const tsm = new TimedSellManager({
      configStore: store2,
      steamClient: { isLoggedIn: () => false },
      autoSeller: {},
      confirmationManager: cm,
      clusterCoordinator: coord2,
    });
    const skipRes = await tsm.executeJob(savedJob.id, { launchedForJob: false, skipWarmupWait: true, manual: false });
    assert.equal(skipRes.skippedStandby, true);
    assert.equal(store2.getTimedSellById(savedJob.id).lastRunStatus, 'skipped_standby');
    assert.match(store2.getTimedSellById(savedJob.id).lastRunSummary, /Main Desktop/);
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
    fs.rmSync(dir2, { recursive: true, force: true });
  }
});

test('FileVerifierService: validates healthy install, flags corrupt JS/JSON, and detects stale server process', async () => {
  const tmpData = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-verify-data-'));
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-verify-root-'));
  try {
    // 1. Verify current repo workspace is healthy (with empty temp dataDir)
    const liveVerifier = new FileVerifierService({ dataDir: tmpData });
    const liveReport = await liveVerifier.verifyInstallation();
    assert.equal(liveReport.checks.find((c) => c.id === 'core_files')?.status, 'ok');
    assert.equal(liveReport.checks.find((c) => c.id === 'js_syntax')?.status, 'ok');
    assert.equal(liveReport.checks.find((c) => c.id === 'dependencies')?.status, 'ok');
    assert.equal(liveReport.checks.find((c) => c.id === 'runtime_sync')?.status, 'ok');
    assert.equal(liveReport.needsRestart, false);

    // 2. Corrupted JS file + stale server hash + corrupted data/config.json are all caught!
    fs.mkdirSync(path.join(tmpRoot, 'src'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'public'), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, 'package.json'), JSON.stringify({ dependencies: { express: '^4.0.0' } }));
    fs.writeFileSync(path.join(tmpRoot, 'src', 'server.js'), 'export const ok = true;\n');
    fs.writeFileSync(path.join(tmpRoot, 'public', 'app.js'), 'const broken = (\n'); // syntax error!
    fs.writeFileSync(path.join(tmpData, 'config.json'), '{not-valid-json');

    const badVerifier = new FileVerifierService({ rootDir: tmpRoot, dataDir: tmpData });
    // Simulate disk file updated after server booted
    fs.writeFileSync(path.join(tmpRoot, 'src', 'server.js'), 'export const ok = 2;\n');

    const badReport = await badVerifier.verifyInstallation();
    assert.equal(badReport.overallStatus, 'error');
    assert.equal(badReport.needsRestart, true);
    assert.equal(badReport.checks.find((c) => c.id === 'js_syntax')?.status, 'error');
    assert.equal(badReport.checks.find((c) => c.id === 'runtime_sync')?.status, 'warn');
    assert.equal(badReport.checks.find((c) => c.id === 'dependencies')?.status, 'error');
    assert.equal(badReport.checks.find((c) => c.id === 'user_data')?.status, 'error');
  } finally {
    fs.rmSync(tmpData, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('ClusterCoordinator two-way LAN visibility detection flags 1-way peers and clears once peer sees us', () => {
  const testScrypt = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-cluster-2way-'));
  try {
    const store = new ConfigStore({ dataDir: tmpDir, scryptParams: testScrypt });
    store.setupVault('TwoWayTestPass123!');
    const key = store.getClusterKey();
    const localId = store.getLocalNodeId();
    const coord = new ClusterCoordinator({ configStore: store });

    // 1. Incoming packet from a peer whose knownPeerIds does NOT include our nodeId -> twoWay: false
    const oneWayPkt = encryptClusterPacket(
      {
        type: 'heartbeat',
        nodeId: 'peer-linux-server',
        nodeName: 'Linux Server',
        platform: 'linux',
        priority: 100,
        roleMode: 'auto',
        vaultUnlocked: true,
        steamConnected: true,
        isSelling: false,
        knownPeerIds: [],
        ts: Date.now(),
      },
      key
    );
    coord._handleIncomingDatagram(oneWayPkt, { address: '198.51.100.10', port: 34567 });
    const st1 = coord.getStatus();
    const peer1 = st1.nodes.find((n) => n.nodeId === 'peer-linux-server');
    assert.equal(peer1?.twoWay, false);
    assert.equal(st1.diagnostics.hasOneWayPeer, true);
    assert.equal(st1.diagnostics.packetsReceived, 1);

    // 2. Peer now includes our nodeId in knownPeerIds -> twoWay: true!
    const twoWayPkt = encryptClusterPacket(
      {
        type: 'heartbeat',
        nodeId: 'peer-linux-server',
        nodeName: 'Linux Server',
        platform: 'linux',
        priority: 100,
        roleMode: 'auto',
        vaultUnlocked: true,
        steamConnected: true,
        isSelling: false,
        knownPeerIds: [localId],
        ts: Date.now(),
      },
      key
    );
    coord._handleIncomingDatagram(twoWayPkt, { address: '198.51.100.10', port: 34567 });
    const st2 = coord.getStatus();
    const peer2 = st2.nodes.find((n) => n.nodeId === 'peer-linux-server');
    assert.equal(peer2?.twoWay, true);
    assert.equal(st2.diagnostics.hasOneWayPeer, false);
    assert.equal(st2.diagnostics.packetsReceived, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('SteamClientService handles LogonSessionReplaced calmly in Standby mode and uses unique per-PC logonID', () => {
  const testScrypt = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };
  const dir1 = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-steam-id1-'));
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-steam-id2-'));
  try {
    const store1 = new ConfigStore({ dataDir: dir1, scryptParams: testScrypt });
    const store2 = new ConfigStore({ dataDir: dir2, scryptParams: testScrypt });
    store1.setupVault('UniqueLogonPass1!');
    store2.setupVault('UniqueLogonPass2!');

    // Distinct PCs get distinct positive 32-bit logonIDs
    const fakeStandbyCoord = {
      shouldRunAutomation: () => false,
      getStatus: () => ({ leaderName: 'Main Server' }),
    };
    const sc1 = new SteamClientService(store1, { clusterCoordinator: fakeStandbyCoord });
    const sc2 = new SteamClientService(store2);
    const id1 = sc1._getUniqueLogonId();
    const id2 = sc2._getUniqueLogonId();
    assert.ok(Number.isInteger(id1) && id1 > 0);
    assert.ok(Number.isInteger(id2) && id2 > 0);
    assert.notEqual(id1, id2);

    // Standby PC receiving LogonSessionReplaced transitions calmly to 'disconnected' (NOT 'error') with null lastError
    sc1.status = 'connected';
    sc1.lastError = 'previous';
    let logOffCalled = false;
    sc1._handleLogonSessionReplaced({
      removeAllListeners() {},
      logOff() {
        logOffCalled = true;
      },
    });
    assert.equal(logOffCalled, true);
    assert.equal(sc1.status, 'disconnected');
    assert.equal(sc1.lastError, null);

    // Primary PC receiving LogonSessionReplaced transitions to 'disconnected' with clear explanation (NOT scary crash)
    sc2.status = 'connected';
    sc2._handleLogonSessionReplaced();
    assert.equal(sc2.status, 'disconnected');
    assert.match(sc2.lastError || '', /LogonSessionReplaced/);
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    fs.rmSync(dir2, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
