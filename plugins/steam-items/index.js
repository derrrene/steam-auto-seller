import { getSteamTag, parseKeywordList } from '../../src/plugins/pluginManager.js';

const ITEM_CLASS_OPTIONS = [
  { value: 'Trading Card', label: 'Trading Cards' },
  { value: 'Profile Background', label: 'Profile Backgrounds' },
  { value: 'Emoticon', label: 'Emoticons' },
  { value: 'Booster Pack', label: 'Booster Packs' },
  { value: 'Sale Item', label: 'Steam Sale / Event Items' },
  { value: 'Gems', label: 'Sack of Gems' },
];

const RARITY_COLOR_MAP = {
  Common: '#b0c3d9',
  Uncommon: '#5e98d9',
  Rare: '#8847ff',
  Foil: '#e4ae39',
};

function detectItemClass(rawItem) {
  const tagClass = getSteamTag(rawItem, 'item_class') || getSteamTag(rawItem, 'Item Type');
  if (tagClass) return tagClass;

  const typeStr = String(rawItem.type || '');
  if (/Trading Card/i.test(typeStr)) return 'Trading Card';
  if (/Profile Background/i.test(typeStr)) return 'Profile Background';
  if (/Emoticon/i.test(typeStr)) return 'Emoticon';
  if (/Booster Pack/i.test(typeStr)) return 'Booster Pack';
  if (/Gems/i.test(rawItem.name || '')) return 'Gems';
  return 'Other';
}

const steamItemsPlugin = {
  id: 'steam-items',
  name: 'Steam Community Items',
  shortName: 'Steam Items',
  appId: 753,
  contextId: 6,
  icon: 'STM',
  publisherFeeRate: 0.10,
  description:
    'Sell Steam Trading Cards, Profile Backgrounds, Emoticons, and Booster Packs with duplicate-keeping and Foil protection.',

  defaultConfig: {
    enabled: true,
    pricingStrategy: 'week_max',
    lookbackDays: 7,
    trimOutliers: false,
    minBuyerPriceUsd: 0.03,
    maxAutoSellPriceUsd: 3.0,
    keepAtLeast: 0,
    criteria: {
      itemClasses: ['Trading Card', 'Emoticon', 'Profile Background'],
      excludeFoilCards: true,
      excludeGems: true,
      gameIncludes: '',
      gameExcludes: '',
      nameExcludes: '',
    },
  },

  presets: [
    {
      id: 'all_cards',
      label: 'All Normal Trading Cards',
      description: 'Sell all regular Steam trading cards (protects Foil cards)',
      patch: {
        keepAtLeast: 0,
        criteria: {
          itemClasses: ['Trading Card'],
          excludeFoilCards: true,
          excludeGems: true,
        },
      },
    },
    {
      id: 'duplicate_cards_only',
      label: 'Duplicate Cards Only (Keep 1)',
      description: 'Keep 1 of each card for crafting badges and sell extras',
      patch: {
        keepAtLeast: 1,
        criteria: {
          itemClasses: ['Trading Card'],
          excludeFoilCards: true,
          excludeGems: true,
        },
      },
    },
    {
      id: 'backgrounds_emoticons',
      label: 'Backgrounds & Emoticons',
      description: 'Clean out unused Steam profile backgrounds and emoticons',
      patch: {
        keepAtLeast: 0,
        criteria: {
          itemClasses: ['Profile Background', 'Emoticon'],
          excludeFoilCards: true,
          excludeGems: true,
        },
      },
    },
  ],

  uiSchema: [
    {
      key: 'itemClasses',
      label: 'Steam Item Types to Sell',
      type: 'multiselect',
      options: ITEM_CLASS_OPTIONS,
    },
    {
      key: 'excludeFoilCards',
      label: 'Protect Foil Trading Cards',
      type: 'boolean',
    },
    {
      key: 'excludeGems',
      label: 'Protect Sacks of Gems',
      type: 'boolean',
    },
    {
      key: 'gameIncludes',
      label: 'Only From These Games (comma-separated, optional)',
      type: 'text',
      placeholder: 'e.g. Counter-Strike 2, Stardew Valley',
    },
    {
      key: 'gameExcludes',
      label: 'Never Sell Items From These Games (comma-separated)',
      type: 'text',
      placeholder: 'e.g. Half-Life 2',
    },
    {
      key: 'nameExcludes',
      label: 'Never Sell If Name Contains (comma-separated)',
      type: 'text',
      placeholder: 'e.g. Foil, Rare',
    },
  ],

  parseItem(rawItem) {
    const name = rawItem.name || rawItem.market_hash_name || 'Steam Item';
    const marketHashName = rawItem.market_hash_name || name;
    const itemClass = detectItemClass(rawItem);
    const cardBorder = getSteamTag(rawItem, 'cardborder') || '';
    const isFoil = cardBorder.toLowerCase().includes('foil') || /\(Foil/i.test(marketHashName) || /Foil Trading Card/i.test(rawItem.type || '');
    const sourceGameName = getSteamTag(rawItem, 'Game') || rawItem._gameName || 'Steam';
    const dropRate = getSteamTag(rawItem, 'droprate') || (isFoil ? 'Foil' : 'Common');

    return {
      assetId: String(rawItem.assetid || rawItem.id),
      classId: String(rawItem.classid || ''),
      instanceId: String(rawItem.instanceid || '0'),
      appId: 753,
      contextId: 6,
      amount: Math.max(1, Number.parseInt(rawItem.amount, 10) || 1),
      name,
      marketHashName,
      marketable: rawItem.marketable === 1 || rawItem.marketable === true || rawItem.marketable === '1',
      iconUrl: rawItem.icon_url
        ? rawItem.icon_url.startsWith('http')
          ? rawItem.icon_url
          : `https://community.steamstatic.com/economy/image/${rawItem.icon_url}/128fx128f`
        : '',
      itemClass,
      sourceGameName,
      gameName: sourceGameName,
      isFoil,
      rarity: isFoil ? 'Foil' : dropRate,
      rarityColor: RARITY_COLOR_MAP[isFoil ? 'Foil' : dropRate] || '#66c0f4',
      badges: [itemClass, sourceGameName, isFoil ? 'Foil' : null].filter(Boolean),
      demoPriceHint: rawItem._demoPriceHint || null,
    };
  },

  matchesCriteria(item, pluginConfig, context = {}) {
    const c = pluginConfig.criteria || {};
    if (!item.marketable) {
      return { matched: false, sellableAmount: 0, reasons: ['Not marketable on Steam'] };
    }
    if (c.excludeFoilCards && item.isFoil) {
      return { matched: false, sellableAmount: 0, reasons: ['Protected: Foil Trading Card'] };
    }
    if (c.excludeGems && item.itemClass === 'Gems') {
      return { matched: false, sellableAmount: 0, reasons: ['Protected: Gems'] };
    }

    const allowedClasses = Array.isArray(c.itemClasses) ? c.itemClasses : [];
    if (allowedClasses.length > 0 && !allowedClasses.includes(item.itemClass)) {
      return { matched: false, sellableAmount: 0, reasons: [`Item type "${item.itemClass}" not selected`] };
    }

    const itemGameName = String(item.sourceGameName || item.gameName || 'Steam');
    const lowerGame = itemGameName.toLowerCase();
    const gameIncludes = parseKeywordList(c.gameIncludes);
    if (gameIncludes.length > 0 && !gameIncludes.some((g) => lowerGame.includes(g))) {
      return { matched: false, sellableAmount: 0, reasons: [`Game "${itemGameName}" not in allowed list`] };
    }

    const gameExcludes = parseKeywordList(c.gameExcludes);
    const hitGameExclude = gameExcludes.find((g) => lowerGame.includes(g));
    if (hitGameExclude) {
      return { matched: false, sellableAmount: 0, reasons: [`Protected game "${hitGameExclude}"`] };
    }

    const lowerName = item.marketHashName.toLowerCase();
    const nameExcludes = parseKeywordList(c.nameExcludes);
    const hitNameExclude = nameExcludes.find((kw) => lowerName.includes(kw));
    if (hitNameExclude) {
      return { matched: false, sellableAmount: 0, reasons: [`Protected by keyword "${hitNameExclude}"`] };
    }

    const stackAmount = Math.max(1, Number(context.stackAmount ?? item.amount ?? 1));
    const totalCopies = Math.max(stackAmount, Number(context.totalCopies ?? stackAmount));
    const seenBefore = Number(context.seenUnitsBefore ?? context.copyIndexFromZero ?? 0);
    const keepAtLeast = Math.max(0, Number(pluginConfig.keepAtLeast || 0));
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
      reasons: [`${item.itemClass} (${itemGameName})`],
    };
  },

  getDemoInventory() {
    return [
      {
        assetid: '753001',
        name: 'Balkan',
        market_hash_name: '730-Balkan',
        type: 'Counter-Strike 2 Trading Card',
        marketable: 1,
        tags: [
          { category: 'item_class', localized_tag_name: 'Trading Card' },
          { category: 'Game', localized_tag_name: 'Counter-Strike 2' },
          { category: 'cardborder', localized_tag_name: 'Normal' },
        ],
        _demoPriceHint: { base: 0.07, spread: 0.35 },
      },
      {
        assetid: '753002',
        name: 'Balkan',
        market_hash_name: '730-Balkan',
        type: 'Counter-Strike 2 Trading Card',
        marketable: 1,
        tags: [
          { category: 'item_class', localized_tag_name: 'Trading Card' },
          { category: 'Game', localized_tag_name: 'Counter-Strike 2' },
          { category: 'cardborder', localized_tag_name: 'Normal' },
        ],
        _demoPriceHint: { base: 0.07, spread: 0.35 },
      },
      {
        assetid: '753003',
        name: 'SWAT (Foil)',
        market_hash_name: '730-SWAT (Foil Trading Card)',
        type: 'Counter-Strike 2 Foil Trading Card',
        marketable: 1,
        tags: [
          { category: 'item_class', localized_tag_name: 'Trading Card' },
          { category: 'Game', localized_tag_name: 'Counter-Strike 2' },
          { category: 'cardborder', localized_tag_name: 'Foil' },
        ],
        _demoPriceHint: { base: 0.65, spread: 0.4 },
      },
      {
        assetid: '753004',
        name: ':csgo_headshot:',
        market_hash_name: '730-:csgo_headshot:',
        type: 'Counter-Strike 2 Emoticon',
        marketable: 1,
        tags: [
          { category: 'item_class', localized_tag_name: 'Emoticon' },
          { category: 'Game', localized_tag_name: 'Counter-Strike 2' },
        ],
        _demoPriceHint: { base: 0.05, spread: 0.4 },
      },
      {
        assetid: '753005',
        name: 'Sack of Gems',
        market_hash_name: '753-Sack of Gems',
        type: 'Gems',
        marketable: 1,
        tags: [{ category: 'item_class', localized_tag_name: 'Gems' }],
        _demoPriceHint: { base: 0.42, spread: 0.1 },
      },
    ];
  },
};

export default steamItemsPlugin;
