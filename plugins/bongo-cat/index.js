import { getSteamTag, parseKeywordList } from '../../src/plugins/pluginManager.js';

const QUALITY_OPTIONS = [
  { value: 'Base', label: 'Base (Gray)', color: '#9aa5b1' },
  { value: 'Common', label: 'Common (Light Gray)', color: '#b0c3d9' },
  { value: 'Uncommon', label: 'Uncommon (Green)', color: '#3fb950' },
  { value: 'Rare', label: 'Rare (Blue)', color: '#5e98d9' },
  { value: 'Epic', label: 'Epic (Purple)', color: '#a335ee' },
  { value: 'Legendary', label: 'Legendary (Gold)', color: '#e4ae39' },
  { value: 'Unique', label: 'Unique (Red / Special)', color: '#ff7b72' },
];

const TYPE_OPTIONS = [
  { value: 'Hat', label: 'Hats' },
  { value: 'Skin', label: 'Skins' },
  { value: 'Emoji', label: 'Emojis' },
  { value: 'Bongos', label: 'Bongos' },
  { value: 'UI Theme', label: 'UI Themes' },
  { value: 'Consumable', label: 'Consumables' },
];

const QUALITY_COLOR_MAP = {
  ...Object.fromEntries(QUALITY_OPTIONS.map((q) => [q.value, q.color])),
  Unknown: '#94a3b8',
};

function normalizeQuality(raw) {
  const lower = String(raw || '').trim().toLowerCase();
  if (!lower) return null;
  if (lower === 'base') return 'Base';
  if (lower === 'common') return 'Common';
  if (lower === 'uncommon') return 'Uncommon';
  if (lower === 'rare') return 'Rare';
  if (lower === 'epic') return 'Epic';
  if (lower === 'legendary') return 'Legendary';
  if (lower === 'unique') return 'Unique';
  return String(raw).trim();
}

function detectBongoQuality(rawItem) {
  const tagQuality =
    getSteamTag(rawItem, 'quality') ||
    getSteamTag(rawItem, 'Quality') ||
    getSteamTag(rawItem, 'Rarity') ||
    getSteamTag(rawItem, 'rarity');
  const normTag = normalizeQuality(tagQuality);
  if (normTag) return normTag;

  const text = [
    rawItem.type || '',
    ...(Array.isArray(rawItem.descriptions) ? rawItem.descriptions.map((d) => d.value || '') : []),
  ]
    .join(' ')
    .toLowerCase();

  if (/\blegendary\b/i.test(text)) return 'Legendary';
  if (/\bunique\b/i.test(text)) return 'Unique';
  if (/\bepic\b/i.test(text)) return 'Epic';
  if (/\brare\b/i.test(text) && !/\buncommon\b/i.test(text)) return 'Rare';
  if (/\buncommon\b/i.test(text)) return 'Uncommon';
  if (/\bcommon\b/i.test(text)) return 'Common';
  if (/\bbase\b/i.test(text)) return 'Base';

  return 'Unknown';
}

function normalizeItemSlot(raw) {
  const lower = String(raw || '').trim().toLowerCase();
  if (!lower) return null;
  if (lower === 'hat' || lower === 'hats') return 'Hat';
  if (lower === 'skin' || lower === 'skins') return 'Skin';
  if (lower === 'emoji' || lower === 'emojis' || lower === 'emote' || lower === 'emotes') return 'Emoji';
  if (lower === 'bongos' || lower === 'bongo') return 'Bongos';
  if (lower === 'ui theme' || lower === 'uitheme' || lower === 'theme') return 'UI Theme';
  if (lower === 'consumable' || lower === 'consumables') return 'Consumable';
  return String(raw).trim();
}

function detectBongoType(rawItem) {
  const tagSlot =
    getSteamTag(rawItem, 'itemslot') ||
    getSteamTag(rawItem, 'Type') ||
    getSteamTag(rawItem, 'type');
  const normSlot = normalizeItemSlot(tagSlot);
  if (normSlot) return normSlot;

  const typeLine = String(rawItem.type || '').toLowerCase();
  if (/\bhat\b/.test(typeLine)) return 'Hat';
  if (/\bskin\b/.test(typeLine)) return 'Skin';
  if (/\b(?:emoji|emote)\b/.test(typeLine)) return 'Emoji';
  if (/\bbongos?\b/.test(typeLine)) return 'Bongos';
  if (/\bui\s*theme\b/.test(typeLine)) return 'UI Theme';
  if (/\bconsumable\b/.test(typeLine)) return 'Consumable';

  return 'Other';
}

function detectBongoEvent(rawItem) {
  const tagEvent = getSteamTag(rawItem, 'event') || getSteamTag(rawItem, 'Event');
  return tagEvent ? String(tagEvent).trim() : '';
}

const bongoCatPlugin = {
  id: 'bongo_cat',
  name: 'Bongo Cat',
  shortName: 'Bongo Cat',
  appId: 3419430,
  contextId: 2,
  icon: 'BGC',
  publisherFeeRate: 0.10,
  description:
    'Auto-sell duplicate or common Bongo Cat hats, skins, emojis, and drops (AppID 3419430) while keeping 1 of each item and protecting Rare+, Unique, and Event items.',

  defaultConfig: {
    enabled: true,
    pricingStrategy: 'week_max',
    lookbackDays: 7,
    trimOutliers: false,
    minBuyerPriceUsd: 0.03,
    maxAutoSellPriceUsd: 1.0,
    keepAtLeast: 1,
    criteria: {
      rarities: ['Base', 'Common', 'Uncommon'],
      allowedTypes: ['Hat', 'Skin', 'Emoji'],
      onlyDuplicates: true,
      excludeEvents: true,
      nameIncludes: '',
      nameExcludes: 'Golden, Diamond, Demo, Founder, Supporter',
    },
  },

  presets: [
    {
      id: 'sell_duplicates',
      label: 'Sell Duplicate Drops (Keep 1)',
      description: 'Keep 1 of each cosmetic and auto-sell Base/Common/Uncommon extras while protecting Events & Rare+',
      patch: {
        keepAtLeast: 1,
        criteria: {
          rarities: ['Base', 'Common', 'Uncommon'],
          allowedTypes: ['Hat', 'Skin', 'Emoji'],
          onlyDuplicates: true,
          excludeEvents: true,
          nameExcludes: 'Golden, Diamond, Demo, Founder, Supporter',
        },
      },
    },
    {
      id: 'sell_all_common',
      label: 'Sell ALL Base & Common Drops',
      description: 'Sell every Base and Common hat, skin, and emoji (including single copies)',
      patch: {
        keepAtLeast: 0,
        criteria: {
          rarities: ['Base', 'Common'],
          allowedTypes: ['Hat', 'Skin', 'Emoji'],
          onlyDuplicates: false,
          excludeEvents: true,
        },
      },
    },
    {
      id: 'quick_clear_lowest',
      label: 'Quick-Sell Lowest Listing',
      description: 'List duplicate Base/Common/Uncommon drops at the lowest active market price for faster sales',
      patch: {
        pricingStrategy: 'lowest_match',
        keepAtLeast: 1,
        criteria: {
          rarities: ['Base', 'Common', 'Uncommon'],
          allowedTypes: ['Hat', 'Skin', 'Emoji'],
          onlyDuplicates: true,
          excludeEvents: true,
        },
      },
    },
  ],

  uiSchema: [
    {
      key: 'rarities',
      label: 'Target Qualities / Rarities (leave empty for all)',
      type: 'multiselect',
      options: QUALITY_OPTIONS,
    },
    {
      key: 'allowedTypes',
      label: 'Target Item Types (leave empty for all)',
      type: 'multiselect',
      options: TYPE_OPTIONS,
    },
    {
      key: 'onlyDuplicates',
      label: 'Only Sell When You Own Multiple Copies (2+)',
      type: 'boolean',
    },
    {
      key: 'excludeEvents',
      label: 'Protect Event & Seasonal Drops (Recommended)',
      type: 'boolean',
    },
    {
      key: 'nameIncludes',
      label: 'Name Must Contain (comma-separated, optional)',
      type: 'text',
      placeholder: 'e.g. Hat, Cap, Cat',
    },
    {
      key: 'nameExcludes',
      label: 'Never Sell If Name Contains (comma-separated)',
      type: 'text',
      placeholder: 'e.g. Golden, Diamond, Demo, Supporter',
    },
  ],

  parseItem(rawItem) {
    const name = rawItem.name || rawItem.market_hash_name || 'Bongo Cat Item';
    const marketHashName = rawItem.market_hash_name || name;
    const rarity = detectBongoQuality(rawItem);
    const category = detectBongoType(rawItem);
    const event = detectBongoEvent(rawItem);
    const amount = Math.max(1, Number.parseInt(rawItem.amount, 10) || 1);

    const rawColor =
      typeof rawItem.name_color === 'string' && /^[0-9a-fA-F]{6}$/.test(rawItem.name_color.trim())
        ? `#${rawItem.name_color.trim()}`
        : null;

    return {
      assetId: String(rawItem.assetid || rawItem.id),
      classId: String(rawItem.classid || ''),
      instanceId: String(rawItem.instanceid || '0'),
      appId: 3419430,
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
      rarityColor: QUALITY_COLOR_MAP[rarity] || rawColor || '#94a3b8',
      category,
      event,
      badges: [rarity, category !== 'Other' ? category : null, event || null].filter(Boolean),
      demoPriceHint: rawItem._demoPriceHint || null,
    };
  },

  matchesCriteria(item, pluginConfig, context = {}) {
    const c = pluginConfig.criteria || {};
    if (!item.marketable) {
      return { matched: false, sellableAmount: 0, reasons: ['Not marketable on Steam'] };
    }

    if (c.excludeEvents && item.event) {
      return { matched: false, sellableAmount: 0, reasons: [`Protected: Event item (${item.event})`] };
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

    const allowedTypes = Array.isArray(c.allowedTypes) ? c.allowedTypes : [];
    if (allowedTypes.length > 0 && !allowedTypes.includes(item.category)) {
      return { matched: false, sellableAmount: 0, reasons: [`Item type "${item.category}" not selected`] };
    }

    const targetRarities = Array.isArray(c.rarities) ? c.rarities : [];
    if (targetRarities.length > 0 && !targetRarities.includes(item.rarity)) {
      return { matched: false, sellableAmount: 0, reasons: [`Quality "${item.rarity}" not selected`] };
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
        `Quality: ${item.rarity}`,
        item.category !== 'Other' ? `Type: ${item.category}` : null,
        stackAmount > 1
          ? `Sell ${sellableAmount.toLocaleString()} of ${stackAmount.toLocaleString()} in stack (total owned: ${totalCopies.toLocaleString()})`
          : totalCopies > 1
          ? `Duplicate #${seenBefore + 1} of ${totalCopies.toLocaleString()}`
          : 'Matched rules',
      ].filter(Boolean),
    };
  },

  getDemoInventory() {
    return [
      {
        assetid: '341901',
        name: 'Beanie',
        market_hash_name: 'Beanie',
        marketable: 1,
        amount: 4,
        tags: [
          { category: 'quality', localized_tag_name: 'Common' },
          { category: 'itemslot', localized_tag_name: 'Hat' },
        ],
        _demoPriceHint: { base: 0.03, spread: 0.35 },
      },
      {
        assetid: '341902',
        name: 'Calico Cat',
        market_hash_name: 'Calico Cat',
        marketable: 1,
        amount: 2,
        tags: [
          { category: 'quality', localized_tag_name: 'Uncommon' },
          { category: 'itemslot', localized_tag_name: 'Skin' },
        ],
        _demoPriceHint: { base: 0.07, spread: 0.3 },
      },
      {
        assetid: '341903',
        name: 'Heart Eyes',
        market_hash_name: 'Heart Eyes',
        marketable: 1,
        amount: 1,
        tags: [
          { category: 'quality', localized_tag_name: 'Common' },
          { category: 'itemslot', localized_tag_name: 'Emoji' },
        ],
        _demoPriceHint: { base: 0.04, spread: 0.3 },
      },
      {
        assetid: '341904',
        name: 'Royal Crown',
        market_hash_name: 'Royal Crown',
        marketable: 1,
        amount: 2,
        tags: [
          { category: 'quality', localized_tag_name: 'Legendary' },
          { category: 'itemslot', localized_tag_name: 'Hat' },
        ],
        _demoPriceHint: { base: 14.5, spread: 0.2 },
      },
      {
        assetid: '341905',
        name: 'Pumpkin Hat',
        market_hash_name: 'Pumpkin Hat',
        marketable: 1,
        amount: 3,
        tags: [
          { category: 'quality', localized_tag_name: 'Common' },
          { category: 'itemslot', localized_tag_name: 'Hat' },
          { category: 'event', localized_tag_name: 'Halloween 2025' },
        ],
        _demoPriceHint: { base: 0.25, spread: 0.25 },
      },
    ];
  },
};

export default bongoCatPlugin;
