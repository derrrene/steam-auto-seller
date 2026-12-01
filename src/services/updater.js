import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { logger } from './logger.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../..');

const REPO_SLUG = 'derrrene/steam-auto-seller';
const REPO_URL = `https://github.com/${REPO_SLUG}`;
const ERROR_CHECK_COOLDOWN_MS = 15 * 60 * 1000; // Check at most once every 15 mins on Steam errors

/**
 * Pure comparison helper (exported for unit tests).
 */
export function evaluateUpdateState({ localVersion, remoteVersion, localCommit, remoteCommit }) {
  const hasCommitInfo = Boolean(localCommit && remoteCommit);
  if (hasCommitInfo) {
    const updateAvailable = localCommit.toLowerCase() !== remoteCommit.toLowerCase();
    return { updateAvailable, upToDate: !updateAvailable };
  }
  if (localVersion && remoteVersion) {
    const updateAvailable = localVersion.trim() !== remoteVersion.trim();
    return { updateAvailable, upToDate: !updateAvailable };
  }
  return { updateAvailable: false, upToDate: true };
}

/**
 * Determine whether an error looks like a Steam interface / API issue worth checking updates for.
 */
export function isSteamInterfaceError(errorMessage = '') {
  const msg = String(errorMessage).toLowerCase();
  if (!msg) return false;
  // Ignore expected user-configuration or local validation messages
  const ignorePatterns = [
    'not logged into steam',
    'must be configured first',
    'identity_secret is required',
    'username and password are required',
    'no game plugins enabled',
    'not currently waiting for a guard code',
    'already running',
    'already in progress',
    'logonsessionreplaced',
    'already occurred in the past',
  ];
  if (ignorePatterns.some((p) => msg.includes(p))) {
    return false;
  }
  return true;
}

export class UpdaterService extends EventEmitter {
  constructor() {
    super();
    this.localVersion = this._readLocalVersion();
    this.localCommit = null;
    this.isGitRepo = fs.existsSync(path.join(ROOT_DIR, '.git'));
    this.checking = false;
    this.applying = false;
    this.lastAutoCheckAt = 0;
    this.state = {
      checkedAt: null,
      checking: false,
      applying: false,
      updateAvailable: false,
      upToDate: false,
      localVersion: this.localVersion,
      remoteVersion: null,
      localCommit: null,
      remoteCommit: null,
      latestCommitMessage: null,
      latestCommitDate: null,
      triggerReason: null, // 'manual' | 'steam_error'
      steamErrorContext: null,
      lastError: null,
      appliedNeedsRestart: false,
      isGitRepo: this.isGitRepo,
      repoUrl: REPO_URL,
    };

    // Read local commit hash once quietly (no network calls at startup!)
    this._readLocalCommit().then((sha) => {
      this.localCommit = sha;
      this.state.localCommit = sha;
    });
  }

  _readLocalVersion() {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
      return pkg.version || '1.0.0';
    } catch {
      return '1.0.0';
    }
  }

  async _readLocalCommit() {
    if (!this.isGitRepo) return null;
    try {
      const { stdout } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], {
        cwd: ROOT_DIR,
        timeout: 4000,
      });
      return stdout.trim() || null;
    } catch {
      return null;
    }
  }

  getState() {
    return { ...this.state };
  }

  /**
   * Called automatically ONLY when a Steam interface error occurs.
   * Throttled so repeated errors do not spam GitHub.
   */
  notifySteamError(source, errorMessage) {
    if (!isSteamInterfaceError(errorMessage)) return;
    const now = Date.now();
    if (this.checking || now - this.lastAutoCheckAt < ERROR_CHECK_COOLDOWN_MS) {
      return;
    }
    this.lastAutoCheckAt = now;
    logger.info(
      'updater',
      `Steam interface error in ${source} ("${errorMessage}") — checking GitHub for updates...`
    );
    this.checkForUpdates({
      triggerReason: 'steam_error',
      steamErrorContext: `${source}: ${errorMessage}`,
    }).catch(() => {});
  }

  async checkForUpdates({ triggerReason = 'manual', steamErrorContext = null } = {}) {
    if (this.checking) return this.getState();

    this.checking = true;
    this.state.checking = true;
    this.state.lastError = null;
    this.emit('status', this.getState());

    try {
      this.localVersion = this._readLocalVersion();
      this.localCommit = await this._readLocalCommit();

      const headers = {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'steam-auto-seller',
      };

      const [commitRes, pkgRes] = await Promise.all([
        fetch(`https://api.github.com/repos/${REPO_SLUG}/commits/main`, { headers }),
        fetch(`https://raw.githubusercontent.com/${REPO_SLUG}/main/package.json`, { headers }),
      ]);

      if (!commitRes.ok) {
        throw new Error(`GitHub returned HTTP ${commitRes.status}`);
      }

      const commitData = await commitRes.json();
      const remoteCommit = String(commitData.sha || '').slice(0, 7) || null;
      const latestCommitMessage = String(commitData.commit?.message || '').split('\n')[0];
      const latestCommitDate = commitData.commit?.committer?.date || null;

      let remoteVersion = this.localVersion;
      if (pkgRes.ok) {
        try {
          const remotePkg = await pkgRes.json();
          if (remotePkg.version) remoteVersion = remotePkg.version;
        } catch {
          // Ignore malformed remote package.json
        }
      }

      const comparison = evaluateUpdateState({
        localVersion: this.localVersion,
        remoteVersion,
        localCommit: this.localCommit,
        remoteCommit,
      });

      this.state = {
        ...this.state,
        checkedAt: new Date().toISOString(),
        checking: false,
        updateAvailable: comparison.updateAvailable,
        upToDate: comparison.upToDate,
        localVersion: this.localVersion,
        remoteVersion,
        localCommit: this.localCommit,
        remoteCommit,
        latestCommitMessage,
        latestCommitDate,
        triggerReason,
        steamErrorContext,
        lastError: null,
      };

      if (comparison.updateAvailable) {
        logger.warn(
          'updater',
          `Update available on GitHub (${remoteCommit || remoteVersion}): "${latestCommitMessage}"`
        );
      } else if (triggerReason === 'manual') {
        logger.success(
          'updater',
          `You are up to date (${this.localCommit || `v${this.localVersion}`}).`
        );
      }

      this.emit('status', this.getState());
      return this.getState();
    } catch (err) {
      this.state.checking = false;
      this.state.lastError = err.message;
      logger.error('updater', `Update check failed: ${err.message}`);
      this.emit('status', this.getState());
      throw err;
    } finally {
      this.checking = false;
    }
  }

  /**
   * Apply update from GitHub (git pull if repo, otherwise instruct/run installer)
   * and reinstall npm dependencies if package.json changed.
   */
  async applyUpdate() {
    if (this.applying) {
      throw new Error('An update is already being installed.');
    }

    this.applying = true;
    this.state.applying = true;
    this.state.lastError = null;
    this.emit('status', this.getState());

    try {
      if (!this.isGitRepo) {
        throw new Error(
          'This folder was not installed with Git. Re-run install.ps1 or download the latest ZIP from GitHub to update.'
        );
      }

      const oldPkgRaw = fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8');

      logger.info('updater', 'Pulling latest changes from GitHub (git pull --ff-only)...');
      await execFileAsync('git', ['pull', '--ff-only', 'origin', 'main'], {
        cwd: ROOT_DIR,
        timeout: 60000,
      });

      const newPkgRaw = fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8');
      if (oldPkgRaw !== newPkgRaw) {
        logger.info('updater', 'package.json changed — running npm install...');
        const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
        await execFileAsync(npmCmd, ['install', '--no-audit', '--no-fund'], {
          cwd: ROOT_DIR,
          timeout: 180000,
        });
      }

      this.localVersion = this._readLocalVersion();
      this.localCommit = await this._readLocalCommit();

      this.state = {
        ...this.state,
        applying: false,
        updateAvailable: false,
        upToDate: true,
        localVersion: this.localVersion,
        localCommit: this.localCommit,
        appliedNeedsRestart: true,
        lastError: null,
      };

      logger.success(
        'updater',
        `Updated to ${this.localCommit || `v${this.localVersion}`}. Restart the app to use the updated code.`
      );
      this.emit('status', this.getState());
      return this.getState();
    } catch (err) {
      this.state.applying = false;
      this.state.lastError = err.message;
      logger.error('updater', `Failed to apply update: ${err.message}`);
      this.emit('status', this.getState());
      throw err;
    } finally {
      this.applying = false;
    }
  }
}
