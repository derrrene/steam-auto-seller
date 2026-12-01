# Game Plugins Guide

Every folder inside `plugins/<game-id>/` containing an `index.js` is automatically discovered and loaded when **Steam Auto-Seller** starts, and its filter UI is rendered dynamically in the Web Dashboard.

## Plugin Interface

Export a default object with the following fields:

```js
export default {
  id: 'tf2',                // Unique folder/plugin slug
  name: 'Team Fortress 2',  // Display name in dashboard
  shortName: 'TF2',
  appId: 440,               // Steam AppID
  contextId: 2,             // Steam Inventory ContextID (usually 2, or 6 for Steam items)
  icon: 'TF2',              // Short badge label shown in the dashboard
  publisherFeeRate: 0.10,   // Game fee rate (usually 0.10 = 10%, plus Steam's 5%)
  description: 'Short explanation shown in the dashboard.',

  defaultConfig: {
    enabled: true,
    pricingStrategy: 'week_max',
    lookbackDays: 7,
    trimOutliers: false,
    minBuyerPriceUsd: 0.03,
    maxAutoSellPriceUsd: 5.0,
    keepAtLeast: 0,
    criteria: {
      // Any game-specific filter keys referenced in uiSchema
    },
  },

  presets: [
    // Optional 1-click preset buttons
  ],

  uiSchema: [
    // Field definitions: type = 'select' | 'multiselect' | 'boolean' | 'text' | 'number'
  ],

  parseItem(rawSteamItem) {
    // Convert raw Steam inventory item into normalized attributes
  },

  matchesCriteria(parsedItem, pluginConfig, context) {
    // Return { matched: boolean, reasons: string[] }
  },

  getDemoInventory() {
    // Optional sample items for testing in Demo Mode
    return [];
  },
};
```
