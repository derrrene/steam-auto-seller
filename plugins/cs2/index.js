import { getSteamTag, parseKeywordList } from '../../src/plugins/pluginManager.js';

const RARITY_OPTIONS = [
  { value: 'Consumer Grade', label: 'Consumer Grade (Gray)', color: '#b0c3d9' },
  { value: 'Base Grade', label: 'Base Grade (Gray - Cases/Graffiti)', color: '#b0c3d9' },
  { value: 'Industrial Grade', label: 'Industrial Grade (Light Blue)', color: '#5e98d9' },
  { value: 'Mil-Spec Grade', label: 'Mil-Spec Grade (Blue)', color: '#4b69ff' },
  { value: 'High Grade', label: 'High Grade (Blue - Stickers/Pins)', color: '#4b69ff' },
  { value: 'Restricted', label: 'Restricted (Purple)', color: '#8847ff' },
  { value: 'Remarkable', label: 'Remarkable (Purple)', color: '#8847ff' },
  { value: 'Classified', label: 'Classified (Pink)', color: '#d32ce6' },
  { value: 'Exotic', label: 'Exotic (Pink)', color: '#d32ce6' },
  { value: 'Covert', label: 'Covert (Red)', color: '#eb4b4b' },
  { value: 'Extraordinary', label: 'Extraordinary (Red - Gloves)', color: '#eb4b4b' },
  { value: 'Contraband', label: 'Contraband (Gold)', color: '#e4ae39' },
];

const EXTERIOR_OPTIONS = [
  { value: 'Battle-Scarred', label: 'Battle-Scarred (BS)' },
  { value: 'Well-Worn', label: 'Well-Worn (WW)' },
  { value: 'Field-Tested', label: 'Field-Tested (FT)' },
  { value: 'Minimal Wear', label: 'Minimal Wear (MW)' },
  { value: 'Factory New', label: 'Factory New (FN)' },
  { value: 'None', label: 'No Exterior (Cases / Stickers / Graffiti)' },
];

const TYPE_OPTIONS = [
  { value: 'Weapon', label: 'Weapons (Pistols, Rifles, SMGs, etc.)' },
  { value: 'Container', label: 'Containers / Cases' },
  { value: 'Graffiti', label: 'Graffiti' },
  { value: 'Sticker', label: 'Stickers' },
  { value: 'Charm', label: 'Charms' },
  { value: 'Patch', label: 'Patches' },
  { value: 'Agent', label: 'Agents' },
  { value: 'Music Kit', label: 'Music Kits' },
  { value: 'Collectible', label: 'Collectibles / Pins' },
];

const WEAPON_SUBTYPES = new Set([
  'Pistol',
  'Rifle',
  'SMG',
  'Shotgun',
  'Machinegun',
  'Sniper Rifle',
  'Equipment',
]);

const PROTECTED_TYPES = new Set(['Knife', 'Gloves']);

const RARITY_COLOR_MAP = Object.fromEntries(RARITY_OPTIONS.map((r) => [r.value, r.color]));

function detectExterior(rawItem) {
  const tagExt = getSteamTag(rawItem, 'Exterior');
  if (tagExt && tagExt !== 'Not Painted') return tagExt;

  const name = rawItem.market_hash_name || rawItem.name || '';
  const match = name.match(/\((Factory New|Minimal Wear|Field-Tested|Well-Worn|Battle-Scarred)\)/i);
  return match ? match[1] : 'None';
}

function detectType(rawItem) {
  const rawType = getSteamTag(rawItem, 'Type') || '';
  if (PROTECTED_TYPES.has(rawType)) return rawType;
  if (WEAPON_SUBTYPES.has(rawType)) return 'Weapon';
  if (rawType) return rawType;

  const typeLine = String(rawItem.type || '');
  if (/Knife|★/i.test(typeLine) || String(rawItem.market_hash_name || '').startsWith('★')) return 'Knife';
  if (/Gloves/i.test(typeLine)) return 'Gloves';
  if (/Container|Case/i.test(typeLine)) return 'Container';
  if (/Graffiti/i.test(typeLine)) return 'Graffiti';
  if (/Sticker/i.test(typeLine)) return 'Sticker';
  if (/Charm|Keychain/i.test(typeLine)) return 'Charm';
  if (/Patch/i.test(typeLine)) return 'Patch';
  if (/Agent/i.test(typeLine)) return 'Agent';
  if (/Music Kit/i.test(typeLine)) return 'Music Kit';
  if (/Collectible|Pin|Coin|Medal/i.test(typeLine)) return 'Collectible';
  if (/\b(?:Pistol|Rifle|SMG|Shotgun|Machinegun|Sniper|Weapon)\b/i.test(typeLine)) return 'Weapon';
  return 'Other';
}

function hasAppliedStickers(rawItem) {
  const descriptions = Array.isArray(rawItem.descriptions) ? rawItem.descriptions : [];
  const hasDescCustomization = descriptions.some(
    (d) =>
      typeof d?.value === 'string' &&
      (d.value.includes('id="sticker_info"') ||
        d.value.includes('id="keychain_info"') ||
        /Name Tag:/i.test(d.value))
  );
  if (hasDescCustomization) return true;

  const fraudWarnings = Array.isArray(rawItem.fraudwarnings) ? rawItem.fraudwarnings : [];
  return fraudWarnings.some((w) => typeof w === 'string' && /Name Tag:/i.test(w));
}

const cs2Plugin = {
  id: 'cs2',
  name: 'Counter-Strike 2',
  shortName: 'CS2',
  appId: 730,
  contextId: 2,
  icon: 'CS2',
  publisherFeeRate: 0.10,
  description:
    'Sell CS2 skins, cases, graffiti, and stickers filtered by rarity (e.g. Gray / Consumer Grade), exterior wear (e.g. Well-Worn & Battle-Scarred), and safety guards.',

  defaultConfig: {
    enabled: true,
    pricingStrategy: 'week_max', // Max price of the past week
    lookbackDays: 7,
    trimOutliers: false,
    minBuyerPriceUsd: 0.03,
    maxAutoSellPriceUsd: 5.0,
    keepAtLeast: 0,
    criteria: {
      // "any" = matches rarity OR exterior (e.g. ALL gray items OR anything Well-Worn/Battle-Scarred)
      // "all" = must match BOTH selected rarity AND selected exterior
      matchLogic: 'any',
      rarities: ['Consumer Grade', 'Base Grade'],
      exteriors: ['Well-Worn', 'Battle-Scarred'],
      allowedTypes: ['Weapon', 'Graffiti'],
      excludeStatTrak: true,
      excludeSouvenir: true,
      excludeKnivesAndGloves: true,
      excludeWithStickers: true,
      nameIncludes: '',
      nameExcludes: 'Dragon Lore, Fade, Doppler, Case Hardened',
    },
  },

  presets: [
    {
      id: 'gray_or_ww_below',
      label: 'Gray OR ≤ Well-Worn (Default)',
      description: 'All Consumer/Base Grade (Gray) skins & graffiti plus any Well-Worn / Battle-Scarred weapons, priced at 7d max',
      patch: {
        pricingStrategy: 'week_max',
        criteria: {
          matchLogic: 'any',
          rarities: ['Consumer Grade', 'Base Grade'],
          exteriors: ['Well-Worn', 'Battle-Scarred'],
          allowedTypes: ['Weapon', 'Graffiti'],
          excludeStatTrak: true,
          excludeSouvenir: true,
          excludeKnivesAndGloves: true,
        },
      },
    },
    {
      id: 'gray_only',
      label: 'Consumer Grade (Gray) Only',
      description: 'Only Gray drops regardless of wear',
      patch: {
        criteria: {
          matchLogic: 'all',
          rarities: ['Consumer Grade', 'Base Grade'],
          exteriors: [],
          allowedTypes: ['Weapon', 'Graffiti'],
        },
      },
    },
    {
      id: 'gray_and_ww_below',
      label: 'Gray AND ≤ Well-Worn',
      description: 'Only items that are BOTH Gray AND Well-Worn or Battle-Scarred',
      patch: {
        criteria: {
          matchLogic: 'all',
          rarities: ['Consumer Grade'],
          exteriors: ['Well-Worn', 'Battle-Scarred'],
          allowedTypes: ['Weapon'],
        },
      },
    },
    {
      id: 'cases_and_graffiti',
      label: 'Weekly Drop Cases & Graffiti',
      description: 'Auto-sell sealed graffiti and weapon cases',
      patch: {
        criteria: {
          matchLogic: 'all',
          rarities: ['Base Grade'],
          exteriors: [],
          allowedTypes: ['Container', 'Graffiti'],
        },
      },
    },
  ],

  uiSchema: [
    {
      key: 'matchLogic',
      label: 'Rarity + Wear Match Logic',
      type: 'select',
      help: 'Choose "OR" to sell items matching EITHER selected rarities OR selected wears (e.g. all gray OR anything Well-Worn & below). Choose "AND" to require BOTH.',
      options: [
        { value: 'any', label: 'OR — Match selected Rarity OR selected Exterior' },
        { value: 'all', label: 'AND — Must match BOTH Rarity AND Exterior' },
      ],
    },
    {
      key: 'rarities',
      label: 'Target Rarities (leave empty to ignore rarity)',
      type: 'multiselect',
      options: RARITY_OPTIONS,
    },
    {
      key: 'exteriors',
      label: 'Target Exteriors / Wear (leave empty to ignore wear)',
      type: 'multiselect',
      options: EXTERIOR_OPTIONS,
    },
    {
      key: 'allowedTypes',
      label: 'Allowed Item Categories',
      type: 'multiselect',
      options: TYPE_OPTIONS,
    },
    {
      key: 'excludeKnivesAndGloves',
      label: 'Protect Knives & Gloves (Recommended)',
      type: 'boolean',
    },
    {
      key: 'excludeStatTrak',
      label: 'Protect StatTrak™ items',
      type: 'boolean',
    },
    {
      key: 'excludeSouvenir',
      label: 'Protect Souvenir items',
      type: 'boolean',
    },
    {
      key: 'excludeWithStickers',
      label: 'Protect skins with applied stickers, charms, or name tags',
      type: 'boolean',
    },
    {
      key: 'nameIncludes',
      label: 'Name Must Contain (comma-separated, optional)',
      type: 'text',
      placeholder: 'e.g. Sand Dune, Safari Mesh',
    },
    {
      key: 'nameExcludes',
      label: 'Never Sell If Name Contains (comma-separated)',
      type: 'text',
      placeholder: 'e.g. Fade, Doppler, Asiimov',
    },
  ],

  parseItem(rawItem) {
    const name = rawItem.market_hash_name || rawItem.name || 'Unknown CS2 Item';
    const rarity = getSteamTag(rawItem, 'Rarity') || 'Unknown';
    const exterior = detectExterior(rawItem);
    const category = detectType(rawItem);
    const quality = getSteamTag(rawItem, 'Quality') || '';
    const isStatTrak = name.includes('StatTrak™') || quality.includes('StatTrak');
    const isSouvenir = name.includes('Souvenir') || quality.includes('Souvenir');
    const isKnifeOrGloves =
      PROTECTED_TYPES.has(category) || name.startsWith('★') || quality.includes('★');
    const stickersApplied = hasAppliedStickers(rawItem);

    return {
      assetId: String(rawItem.assetid || rawItem.id),
      classId: String(rawItem.classid || ''),
      instanceId: String(rawItem.instanceid || '0'),
      appId: 730,
      contextId: 2,
      amount: Math.max(1, Number.parseInt(rawItem.amount, 10) || 1),
      name: rawItem.name || name,
      marketHashName: name,
      marketable: rawItem.marketable === 1 || rawItem.marketable === true || rawItem.marketable === '1',
      iconUrl: rawItem.icon_url
        ? rawItem.icon_url.startsWith('http')
          ? rawItem.icon_url
          : `https://community.steamstatic.com/economy/image/${rawItem.icon_url}/128fx128f`
        : '',
      rarity,
      rarityColor: RARITY_COLOR_MAP[rarity] || (rawItem.name_color ? `#${rawItem.name_color}` : '#94a3b8'),
      exterior,
      category,
      isStatTrak,
      isSouvenir,
      isKnifeOrGloves,
      stickersApplied,
      badges: [
        rarity,
        exterior !== 'None' ? exterior : null,
        isStatTrak ? 'StatTrak™' : null,
        isSouvenir ? 'Souvenir' : null,
        category,
      ].filter(Boolean),
      demoPriceHint: rawItem._demoPriceHint || null,
    };
  },

  matchesCriteria(item, pluginConfig, context = {}) {
    const c = pluginConfig.criteria || {};
    const reasons = [];

    if (!item.marketable) {
      return { matched: false, sellableAmount: 0, reasons: ['Not marketable on Steam'] };
    }

    // Hard safety guards
    if (c.excludeKnivesAndGloves !== false && item.isKnifeOrGloves) {
      return { matched: false, sellableAmount: 0, reasons: ['Protected: Knife/Gloves'] };
    }
    if (c.excludeStatTrak && item.isStatTrak) {
      return { matched: false, sellableAmount: 0, reasons: ['Protected: StatTrak™'] };
    }
    if (c.excludeSouvenir && item.isSouvenir) {
      return { matched: false, sellableAmount: 0, reasons: ['Protected: Souvenir'] };
    }
    if (c.excludeWithStickers && item.stickersApplied) {
      return { matched: false, sellableAmount: 0, reasons: ['Protected: Has applied stickers, charm, or name tag'] };
    }

    // Category filter
    const allowedTypes = Array.isArray(c.allowedTypes) ? c.allowedTypes : [];
    if (allowedTypes.length > 0 && !allowedTypes.includes(item.category)) {
      return { matched: false, sellableAmount: 0, reasons: [`Category "${item.category}" not in allowed list`] };
    }

    // Name whitelist / blacklist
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

    // Stack-aware keep-at-least-N copies guard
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

    // Rarity & Exterior logic (AND vs OR)
    const targetRarities = Array.isArray(c.rarities) ? c.rarities : [];
    const targetExteriors = Array.isArray(c.exteriors) ? c.exteriors : [];
    const hasRarityRule = targetRarities.length > 0;
    const hasExteriorRule = targetExteriors.length > 0;

    const rarityMatched = hasRarityRule ? targetRarities.includes(item.rarity) : true;
    const exteriorMatched = hasExteriorRule ? targetExteriors.includes(item.exterior) : true;

    let passed = false;
    if (!hasRarityRule && !hasExteriorRule) {
      passed = true;
      reasons.push('Matched category & name rules');
    } else if (c.matchLogic === 'any' && hasRarityRule && hasExteriorRule) {
      passed = rarityMatched || exteriorMatched;
      if (rarityMatched) reasons.push(`Rarity: ${item.rarity}`);
      if (exteriorMatched) reasons.push(`Wear: ${item.exterior}`);
    } else {
      passed = rarityMatched && exteriorMatched;
      if (passed) {
        if (hasRarityRule) reasons.push(`Rarity: ${item.rarity}`);
        if (hasExteriorRule) reasons.push(`Wear: ${item.exterior}`);
      }
    }

    if (!passed) {
      return {
        matched: false,
        sellableAmount: 0,
        reasons: [`Did not match rarity (${item.rarity}) / wear (${item.exterior})`],
      };
    }

    return { matched: true, sellableAmount, reasons };
  },

  getDemoInventory() {
    return [
      {
        assetid: '730001',
        name: 'P250 | Sand Dune',
        market_hash_name: 'P250 | Sand Dune (Battle-Scarred)',
        marketable: 1,
        tags: [
          { category: 'Rarity', localized_tag_name: 'Consumer Grade' },
          { category: 'Exterior', localized_tag_name: 'Battle-Scarred' },
          { category: 'Type', localized_tag_name: 'Pistol' },
        ],
        _demoPriceHint: { base: 0.04, spread: 0.5 },
      },
      {
        assetid: '730002',
        name: 'SCAR-20 | Storm',
        market_hash_name: 'SCAR-20 | Storm (Field-Tested)',
        marketable: 1,
        tags: [
          { category: 'Rarity', localized_tag_name: 'Consumer Grade' },
          { category: 'Exterior', localized_tag_name: 'Field-Tested' },
          { category: 'Type', localized_tag_name: 'Sniper Rifle' },
        ],
        _demoPriceHint: { base: 0.05, spread: 0.45 },
      },
      {
        assetid: '730003',
        name: 'MP9 | Slide',
        market_hash_name: 'MP9 | Slide (Well-Worn)',
        marketable: 1,
        tags: [
          { category: 'Rarity', localized_tag_name: 'Industrial Grade' },
          { category: 'Exterior', localized_tag_name: 'Well-Worn' },
          { category: 'Type', localized_tag_name: 'SMG' },
        ],
        _demoPriceHint: { base: 0.14, spread: 0.3 },
      },
      {
        assetid: '730004',
        name: 'AK-47 | Slate',
        market_hash_name: 'AK-47 | Slate (Well-Worn)',
        marketable: 1,
        tags: [
          { category: 'Rarity', localized_tag_name: 'Restricted' },
          { category: 'Exterior', localized_tag_name: 'Well-Worn' },
          { category: 'Type', localized_tag_name: 'Rifle' },
        ],
        _demoPriceHint: { base: 2.35, spread: 0.2 }, // Triggers > $1.00 confirmation safety cap!
      },
      {
        assetid: '730005',
        name: 'StatTrak™ M4A4 | Magnesium',
        market_hash_name: 'StatTrak™ M4A4 | Magnesium (Battle-Scarred)',
        marketable: 1,
        tags: [
          { category: 'Rarity', localized_tag_name: 'Mil-Spec Grade' },
          { category: 'Exterior', localized_tag_name: 'Battle-Scarred' },
          { category: 'Type', localized_tag_name: 'Rifle' },
          { category: 'Quality', localized_tag_name: 'StatTrak™' },
        ],
        _demoPriceHint: { base: 0.85, spread: 0.25 },
      },
      {
        assetid: '730006',
        name: 'Kilowatt Case',
        market_hash_name: 'Kilowatt Case',
        marketable: 1,
        tags: [
          { category: 'Rarity', localized_tag_name: 'Base Grade' },
          { category: 'Type', localized_tag_name: 'Container' },
        ],
        _demoPriceHint: { base: 0.72, spread: 0.18 },
      },
      {
        assetid: '730007',
        name: 'Sealed Graffiti | GGWP (Shark White)',
        market_hash_name: 'Sealed Graffiti | GGWP (Shark White)',
        marketable: 1,
        tags: [
          { category: 'Rarity', localized_tag_name: 'Base Grade' },
          { category: 'Type', localized_tag_name: 'Graffiti' },
        ],
        _demoPriceHint: { base: 0.04, spread: 0.3 },
      },
      {
        assetid: '730008',
        name: '★ Karambit | Doppler',
        market_hash_name: '★ Karambit | Doppler (Factory New)',
        marketable: 1,
        tags: [
          { category: 'Rarity', localized_tag_name: 'Covert' },
          { category: 'Exterior', localized_tag_name: 'Factory New' },
          { category: 'Type', localized_tag_name: 'Knife' },
          { category: 'Quality', localized_tag_name: '★' },
        ],
        _demoPriceHint: { base: 1450.0, spread: 0.08 },
      },
    ];
  },
};

export default cs2Plugin;
