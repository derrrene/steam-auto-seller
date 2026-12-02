#!/usr/bin/env node
/**
 * CLI helper used by uninstall.ps1 / uninstall.sh (and manual recovery) to list or
 * passwordlessly remove Built-in Steam Authenticators using OS-protected Emergency Unlink Tokens
 * (Windows DPAPI / Linux libsecret) WITHOUT unlocking the Master Vault or prompting for passwords.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ConfigStore } from '../src/services/configStore.js';
import { RunnerTokenStore } from '../src/services/runnerTokenStore.js';
import { SdaManager } from '../src/services/sdaManager.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DATA_DIR = path.resolve(__dirname, '../data');

function parseArgs(argv) {
  let mode = null;
  let dataDir = DEFAULT_DATA_DIR;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--list') {
      mode = 'list';
    } else if (arg === '--unlink-all') {
      mode = 'unlink-all';
    } else if (arg === '--data-dir' && argv[i + 1]) {
      dataDir = path.resolve(argv[i + 1]);
      i++;
    } else if (arg.startsWith('--data-dir=')) {
      dataDir = path.resolve(arg.slice('--data-dir='.length));
    }
  }
  return { mode, dataDir };
}

async function main() {
  const { mode, dataDir } = parseArgs(process.argv.slice(2));
  if (!mode) {
    process.stdout.write(JSON.stringify({ ok: false, error: 'Usage: unlink-sda.mjs --list | --unlink-all [--data-dir <dir>]' }) + '\n');
    process.exit(1);
  }

  const runnerTokenStore = new RunnerTokenStore({ dataDir });
  const accounts = runnerTokenStore.listEmergencyUnlinkAccounts();

  if (mode === 'list') {
    process.stdout.write(
      JSON.stringify({
        ok: true,
        count: accounts.length,
        accounts,
      }) + '\n'
    );
    process.exit(0);
  }

  if (accounts.length === 0) {
    process.stdout.write(JSON.stringify({ ok: true, removed: [], failed: [] }) + '\n');
    process.exit(0);
  }

  // Instantiate ConfigStore read-only (stays locked!) + SdaManager for emergencyDisableTwoFactor
  const configStore = new ConfigStore({ dataDir });
  const sdaManager = new SdaManager({ configStore, runnerTokenStore, dataDir });

  const removed = [];
  const failed = [];

  for (const acc of accounts) {
    try {
      const res = await sdaManager.emergencyDisableTwoFactor({
        accountId: acc.accountId,
        confirmedHold: true,
      });
      removed.push({
        accountId: acc.accountId,
        label: res.label || acc.label || acc.username || acc.accountId,
        steamId: res.steamId || acc.steamId || '',
      });
    } catch (err) {
      failed.push({
        accountId: acc.accountId,
        label: acc.label || acc.username || acc.accountId,
        error: err?.message || 'Unknown error',
      });
    }
  }

  const allOk = failed.length === 0;
  process.stdout.write(
    JSON.stringify({
      ok: allOk,
      removed,
      failed,
    }) + '\n'
  );
  process.exit(allOk ? 0 : 2);
}

main().catch((err) => {
  process.stdout.write(JSON.stringify({ ok: false, error: err?.message || String(err), removed: [], failed: [] }) + '\n');
  process.exit(2);
});
