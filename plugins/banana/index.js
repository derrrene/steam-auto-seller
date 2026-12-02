import { getSteamTag, parseKeywordList } from '../../src/plugins/pluginManager.js';

const RARITY_OPTIONS = [
  { value: 'Common', label: 'Common / Unspecified', color: '#b0c3d9' },
  { value: 'Uncommon', label: 'Uncommon', color: '#5e98d9' },
  { value: 'Rare', label: 'Rare', color: '#8847ff' },
  { value: 'Epic', label: 'Epic', color: '#d32ce6' },
  { value: 'Legendary', label: 'Legendary / Ultra Rare', color: '#e4ae39' },
];

const RARITY_COLOR_MAP = {
  ...Object.fromEntries(RARITY_OPTIONS.map((r) => [r.value, r.color])),
  Unknown: '#94a3b8',
};

function normalizeBananaRarityTag(tag) {
  const lower = String(tag || '').trim().toLowerCase();
  if (!lower || lower === 'banana') return null;
  if (lower === 'ultra rare' || lower === 'ultrarare' || lower === 'legendary') return 'Legendary';
  if (lower === 'epic') return 'Epic';
  if (lower === 'rare') return 'Rare';
  if (lower === 'uncommon') return 'Uncommon';
  if (lower === 'common') return 'Common';
  return String(tag).trim();
}

function detectBananaRarity(rawItem) {
  const tagRarity = getSteamTag(rawItem, 'Rarity') || getSteamTag(rawItem, 'rarity');
  const normalizedTag = normalizeBananaRarityTag(tagRarity);
  if (normalizedTag) return normalizedTag;

  const text = [
    rawItem.type || '',
    ...(Array.isArray(rawItem.descriptions) ? rawItem.descriptions.map((d) => d.value || '') : []),
  ]
    .join(' ')
    .toLowerCase();

  if (/\b(?:legendary|ultra\s*rare)\b/i.test(text)) return 'Legendary';
  if (/\bepic\b/i.test(text)) return 'Epic';
  if (/\brare\b/i.test(text) && !/\buncommon\b/i.test(text)) return 'Rare';
  if (/\buncommon\b/i.test(text)) return 'Uncommon';
  if (/\bcommon\b/i.test(text)) return 'Common';

  // Standard Common Banana items on Steam carry Rarity tag "Banana" or type "Banana"
  if (
    (tagRarity && tagRarity.trim().toLowerCase() === 'banana') ||
    String(rawItem.type || '').trim().toLowerCase() === 'banana'
  ) {
    return 'Common';
  }

  return 'Unknown';
}

const bananaPlugin = {
  id: 'banana',
  name: 'Banana',
  shortName: 'Banana',
  appId: 2923300,
  contextId: 2,
  icon: 'BNA',
  publisherFeeRate: 0.10,
  description:
    'Auto-sell duplicate or common Banana drops (AppID 2923300) while keeping 1 of each unique banana and protecting rare drops.',

  defaultConfig: {
    enabled: true,
    pricingStrategy: 'week_max',
    lookbackDays: 7,
    trimOutliers: false,
    minBuyerPriceUsd: 0.03,
    maxAutoSellPriceUsd: 1.0,
    keepAtLeast: 1, // Keep 1 copy of each banana by default, sell all extra duplicates!
    criteria: {
      rarities: ['Common', 'Uncommon'],
      onlyDuplicates: true,
      nameIncludes: '',
      nameExcludes: 'Golden, Diamond, Cryptic, Shiny, Special',
    },
  },

  presets: [
    {
      id: 'sell_duplicates',
      label: 'Sell Duplicate Bananas (Keep 1)',
      description: 'Keep 1 of each banana and auto-sell all common/uncommon extras at 7d max',
      patch: {
        keepAtLeast: 1,
        criteria: {
          rarities: ['Common', 'Uncommon'],
          onlyDuplicates: true,
          nameExcludes: 'Golden, Diamond, Cryptic, Shiny, Special',
        },
      },
    },
    {
      id: 'sell_all_common',
      label: 'Sell ALL Common Bananas',
      description: 'Sell every Common Banana (including single copies)',
      patch: {
        keepAtLeast: 0,
        criteria: {
          rarities: ['Common'],
          onlyDuplicates: false,
        },
      },
    },
    {
      id: 'quick_clear_3_cent',
      label: 'Quick-Sell Lowest Listing',
      description: 'List duplicate bananas at the lowest active market price for faster sales',
      patch: {
        pricingStrategy: 'lowest_match',
        keepAtLeast: 1,
        criteria: {
          rarities: ['Common', 'Uncommon'],
          onlyDuplicates: true,
        },
      },
    },
  ],

  uiSchema: [
    {
      key: 'rarities',
      label: 'Target Rarities (leave empty for all rarities)',
      type: 'multiselect',
      options: RARITY_OPTIONS,
    },
    {
      key: 'onlyDuplicates',
      label: 'Only Sell When You Own Multiple Copies (2+)',
      type: 'boolean',
    },
    {
      key: 'nameIncludes',
      label: 'Name Must Contain (comma-separated, optional)',
      type: 'text',
      placeholder: 'e.g. Banana, Sad Banana',
    },
    {
      key: 'nameExcludes',
      label: 'Never Sell If Name Contains (comma-separated)',
      type: 'text',
      placeholder: 'e.g. Golden, Diamond, Cryptic',
    },
  ],

  parseItem(rawItem) {
    const name = rawItem.name || rawItem.market_hash_name || 'Banana';
    const marketHashName = rawItem.market_hash_name || name;
    const rarity = detectBananaRarity(rawItem);
    const amount = Math.max(1, Number.parseInt(rawItem.amount, 10) || 1);

    return {
      assetId: String(rawItem.assetid || rawItem.id),
      classId: String(rawItem.classid || ''),
      instanceId: String(rawItem.instanceid || '0'),
      appId: 2923300,
      contextId: 2,
      amount,
      name,
      marketHashName,
      marketable: rawItem.marketable === 1 || rawItem.marketable === true || rawItem.marketable === '1',
      iconUrl: rawItem.icon_url
        ? rawItem.icon_url.startsWith('http')
          ? rawItem.icon_url
          : `https://community.steamstatic.com/economy/image/${rawItem.icon_url}/128fx128f`
        : '',
      rarity,
      rarityColor: RARITY_COLOR_MAP[rarity] || '#facc15',
      badges: [rarity],
      demoPriceHint: rawItem._demoPriceHint || null,
    };
  },

  matchesCriteria(item, pluginConfig, context = {}) {
    const c = pluginConfig.criteria || {};
    if (!item.marketable) {
      return { matched: false, sellableAmount: 0, reasons: ['Not marketable on Steam'] };
    }

    const lowerName = item.marketHashName.toLowerCase();
    const excludes = parseKeywordList(c.nameExcludes);
    const hitExclude = excludes.find((kw) => lowerName.includes(kw));
    if (hitExclude) {
      return { matched: false, sellableAmount: 0, reasons: [`Protected by keyword "${hitExclude}"`] };
    }

    const includes = parseKeywordList(c.nameIncludes);
    if (includes.length > 0 && !includes.some((kw) => lowerName.includes(kw))) {
      return { matched: false, sellableAmount: 0, reasons: ['Name did not match required keywords'] };
    }

    const targetRarities = Array.isArray(c.rarities) ? c.rarities : [];
    if (targetRarities.length > 0 && !targetRarities.includes(item.rarity)) {
      return { matched: false, sellableAmount: 0, reasons: [`Rarity "${item.rarity}" not selected`] };
    }

    const stackAmount = Math.max(1, Number(context.stackAmount ?? item.amount ?? 1));
    const totalCopies = Math.max(stackAmount, Number(context.totalCopies ?? stackAmount));
    const seenBefore = Number(context.seenUnitsBefore ?? context.copyIndexFromZero ?? 0);
    const keepAtLeast = Math.max(Number(pluginConfig.keepAtLeast || 0), c.onlyDuplicates ? 1 : 0);

    if (c.onlyDuplicates && totalCopies < 2) {
      return { matched: false, sellableAmount: 0, reasons: ['Only 1 copy owned (duplicates-only enabled)'] };
    }

    const keepInThisStack = Math.max(0, keepAtLeast - seenBefore);
    const sellableAmount = Math.max(0, stackAmount - keepInThisStack);

    if (sellableAmount <= 0) {
      return {
        matched: false,
        sellableAmount: 0,
        reasons: [`Keeping copy #${seenBefore + 1} of ${totalCopies.toLocaleString()} (keep ${keepAtLeast})`],
      };
    }

    return {
      matched: true,
      sellableAmount,
      reasons: [
        `Rarity: ${item.rarity}`,
        stackAmount > 1
          ? `Sell ${sellableAmount.toLocaleString()} of ${stackAmount.toLocaleString()} in stack (total owned: ${totalCopies.toLocaleString()})`
          : totalCopies > 1
          ? `Duplicate #${seenBefore + 1} of ${totalCopies.toLocaleString()}`
          : 'Matched rules',
      ],
    };
  },

  getDemoInventory() {
    return [
      {
        assetid: '292301',
        name: 'Banana',
        market_hash_name: 'Banana',
        type: 'Common',
        marketable: 1,
        _demoPriceHint: { base: 0.03, spread: 0.35 },
      },
      {
        assetid: '292302',
        name: 'Banana',
        market_hash_name: 'Banana',
        type: 'Common',
        marketable: 1,
        _demoPriceHint: { base: 0.03, spread: 0.35 },
      },
      {
        assetid: '292303',
        name: 'Banana',
        market_hash_name: 'Banana',
        type: 'Common',
        marketable: 1,
        _demoPriceHint: { base: 0.03, spread: 0.35 },
      },
      {
        assetid: '292304',
        name: 'Sad Banana',
        market_hash_name: 'Sad Banana',
        type: 'Uncommon',
        marketable: 1,
        _demoPriceHint: { base: 0.05, spread: 0.4 },
      },
      {
        assetid: '292305',
        name: 'Sad Banana',
        market_hash_name: 'Sad Banana',
        type: 'Uncommon',
        marketable: 1,
        _demoPriceHint: { base: 0.05, spread: 0.4 },
      },
      {
        assetid: '292306',
        name: 'Golden Banana',
        market_hash_name: 'Golden Banana',
        type: 'Legendary',
        marketable: 1,
        _demoPriceHint: { base: 18.5, spread: 0.2 },
      },
    ];
  },
};

export default bananaPlugin;
