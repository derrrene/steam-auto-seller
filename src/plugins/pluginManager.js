import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { logger } from '../services/logger.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const PLUGINS_DIR = path.resolve(__dirname, '../../plugins');

/**
 * Shared helper to read a Steam item's tag by category name.
 */
export function getSteamTag(rawItem, categoryName) {
  if (!Array.isArray(rawItem?.tags)) return null;
  const target = categoryName.toLowerCase();
  const tag = rawItem.tags.find(
    (t) =>
      String(t.category || '').toLowerCase() === target ||
      String(t.category_name || '').toLowerCase() === target
  );
  return tag ? tag.localized_tag_name || tag.name || tag.internal_name : null;
}

/**
 * Normalize comma/newline separated keyword strings into lowercase trimmed array.
 */
export function parseKeywordList(input) {
  if (Array.isArray(input)) {
    return input.map((s) => String(s).trim().toLowerCase()).filter(Boolean);
  }
  if (typeof input === 'string') {
    return input
      .split(/[\n,]/)
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean);
  }
  return [];
}

class PluginManager {
  constructor() {
    this.plugins = new Map();
  }

  async loadAll(configStore) {
    this.plugins.clear();

    if (!fs.existsSync(PLUGINS_DIR)) {
      logger.warn('plugins', `Plugins directory not found at ${PLUGINS_DIR}`);
      return [];
    }

    const entries = fs.readdirSync(PLUGINS_DIR, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const entryFile = path.join(PLUGINS_DIR, entry.name, 'index.js');
      if (!fs.existsSync(entryFile)) continue;

      try {
        const mod = await import(pathToFileURL(entryFile).href);
        const plugin = mod.default || mod.plugin;
        this._validatePlugin(plugin, entry.name);
        if (this.plugins.has(plugin.id)) {
          throw new Error(`Duplicate plugin ID "${plugin.id}" in folder "${entry.name}"`);
        }
        this.plugins.set(plugin.id, plugin);
        logger.info('plugins', `Loaded game plugin: ${plugin.name} (${plugin.id}, AppID ${plugin.appId})`);
      } catch (err) {
        logger.error('plugins', `Failed to load plugin "${entry.name}": ${err.message}`);
      }
    }

    const list = this.getAll();
    if (configStore) {
      configStore.ensurePluginDefaults(list);
    }
    return list;
  }

  _validatePlugin(plugin, folderName) {
    if (!plugin || typeof plugin !== 'object') {
      throw new Error(`Plugin in "${folderName}" must export a default object`);
    }
    const required = ['id', 'name', 'appId', 'contextId', 'defaultConfig', 'parseItem', 'matchesCriteria'];
    for (const field of required) {
      if (plugin[field] === undefined) {
        throw new Error(`Plugin "${folderName}" missing required property "${field}"`);
      }
    }
    if (typeof plugin.id !== 'string' || !plugin.id.trim()) {
      throw new Error(`Plugin "${folderName}" must have a non-empty string "id"`);
    }
    if (typeof plugin.name !== 'string' || !plugin.name.trim()) {
      throw new Error(`Plugin "${folderName}" must have a non-empty string "name"`);
    }
    if (!plugin.defaultConfig || typeof plugin.defaultConfig !== 'object' || Array.isArray(plugin.defaultConfig)) {
      throw new Error(`Plugin "${folderName}" property "defaultConfig" must be an object`);
    }
    if (typeof plugin.parseItem !== 'function') {
      throw new Error(`Plugin "${folderName}" property "parseItem" must be a function`);
    }
    if (typeof plugin.matchesCriteria !== 'function') {
      throw new Error(`Plugin "${folderName}" property "matchesCriteria" must be a function`);
    }
  }

  getAll() {
    return Array.from(this.plugins.values());
  }

  get(id) {
    return this.plugins.get(id) || null;
  }

  getMetadataList(configStore) {
    const config = configStore.getConfig();
    return this.getAll().map((p) => ({
      id: p.id,
      name: p.name,
      shortName: p.shortName || p.name,
      appId: p.appId,
      contextId: p.contextId,
      icon: p.icon || 'APP',
      description: p.description || '',
      publisherFeeRate: p.publisherFeeRate ?? 0.10,
      presets: p.presets || [],
      uiSchema: p.uiSchema || [],
      defaultConfig: p.defaultConfig,
      config: config.plugins[p.id] || p.defaultConfig,
    }));
  }
}

export const pluginManager = new PluginManager();
