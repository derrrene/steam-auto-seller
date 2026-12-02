import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DATA_DIR } from './configStore.js';
import {
  detectPlatformInfo,
  findWindowsCscPath,
  isProtectedUserPath,
} from '../utils/platform.js';
import { logger } from './logger.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../..');
const INSTALLED_COMMIT_PATH = path.join(DATA_DIR, '.installed-commit');

const REPO_SLUG = 'derrrene/steam-auto-seller';
const REPO_URL = `https://github.com/${REPO_SLUG}`;
const ERROR_CHECK_COOLDOWN_MS = 15 * 60 * 1000; // Check at most once every 15 mins on Steam errors

/**
 * Pure comparison helper (exported for unit tests).
 */
export function evaluateUpdateState({
  localVersion,
  remoteVersion,
  localCommit,
  remoteCommit,
  isLegacyNoCommit = false,
}) {
  const hasCommitInfo = Boolean(localCommit && remoteCommit);
  if (hasCommitInfo) {
    const updateAvailable = localCommit.toLowerCase() !== remoteCommit.toLowerCase();
    return { updateAvailable, upToDate: !updateAvailable };
  }
  if (isLegacyNoCommit && !localCommit && remoteCommit) {
    return { updateAvailable: true, upToDate: false };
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
  constructor({ onPostUpdate = null } = {}) {
    super();
    this.onPostUpdate = onPostUpdate;
    this.localVersion = this._readLocalVersion();
    this.localCommit = null;
    this.isGitRepo = fs.existsSync(path.join(ROOT_DIR, '.git'));
    this.platformInfo = null;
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
      updateMethod: this.isGitRepo ? 'git' : 'archive',
      platform: null,
      repoUrl: REPO_URL,
    };

    // Clean up any leftover Windows .old tray binary from a previous self-update
    if (process.platform === 'win32') {
      try {
        fs.rmSync(path.join(ROOT_DIR, 'SteamAutoSeller.exe.old'), { force: true });
      } catch {}
    }

    // Read local commit hash & OS info once quietly (no network calls at startup!)
    this._readLocalCommit().then((sha) => {
      this.localCommit = sha;
      this.state.localCommit = sha;
    });
    detectPlatformInfo()
      .then((info) => {
        this.platformInfo = info;
        this.state.platform = info;
      })
      .catch(() => {});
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
    if (this.isGitRepo) {
      try {
        const { stdout } = await execFileAsync('git', ['rev-parse', '--short', 'HEAD'], {
          cwd: ROOT_DIR,
          timeout: 4000,
        });
        return stdout.trim() || null;
      } catch {
        // Fall through to .installed-commit marker
      }
    }
    try {
      if (fs.existsSync(INSTALLED_COMMIT_PATH)) {
        const saved = fs.readFileSync(INSTALLED_COMMIT_PATH, 'utf8').trim();
        if (saved) return saved;
      }
    } catch {}
    return null;
  }

  _writeInstalledCommit(sha) {
    if (!sha) return;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
      fs.writeFileSync(INSTALLED_COMMIT_PATH, String(sha).trim(), { encoding: 'utf8', mode: 0o600 });
    } catch {}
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
        isLegacyNoCommit: !this.isGitRepo,
      });

      if (!this.platformInfo) {
        this.platformInfo = await detectPlatformInfo().catch(() => null);
      }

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
        platform: this.platformInfo,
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
   * Copy extracted update files into ROOT_DIR while strictly preserving data/, logs/, node_modules/, .git/.
   */
  _copyUpdateTree(srcDir, dstDir, relBase = '') {
    const entries = fs.readdirSync(srcDir, { withFileTypes: true });
    for (const entry of entries) {
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (isProtectedUserPath(rel)) continue;
      const srcPath = path.join(srcDir, entry.name);
      const dstPath = path.join(dstDir, entry.name);
      if (entry.isDirectory()) {
        fs.mkdirSync(dstPath, { recursive: true });
        this._copyUpdateTree(srcPath, dstPath, rel);
      } else if (entry.isFile()) {
        fs.copyFileSync(srcPath, dstPath);
      }
    }
  }

  /**
   * Legacy / non-Git update path: downloads the latest GitHub archive and updates files safely
   * without touching data/ (settings, encrypted accounts, history, price cache) or logs/.
   */
  async _applyArchiveUpdate() {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-update-'));
    try {
      const isWin = process.platform === 'win32';
      const archiveUrl = isWin
        ? `https://github.com/${REPO_SLUG}/archive/refs/heads/main.zip`
        : `https://github.com/${REPO_SLUG}/archive/refs/heads/main.tar.gz`;
      const archiveFile = path.join(tmpRoot, isWin ? 'update.zip' : 'update.tar.gz');
      const extractDir = path.join(tmpRoot, 'extracted');
      fs.mkdirSync(extractDir, { recursive: true });

      logger.info('updater', `Downloading latest update archive (${isWin ? 'ZIP' : 'tar.gz'})...`);
      const resp = await fetch(archiveUrl, { headers: { 'User-Agent': 'steam-auto-seller' } });
      if (!resp.ok) {
        throw new Error(`Archive download failed (HTTP ${resp.status})`);
      }
      const buf = Buffer.from(await resp.arrayBuffer());
      fs.writeFileSync(archiveFile, buf);

      if (isWin) {
        await execFileAsync(
          'powershell.exe',
          [
            '-NoProfile',
            '-Command',
            `Expand-Archive -LiteralPath '${archiveFile.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(
              /'/g,
              "''"
            )}' -Force`,
          ],
          { timeout: 60000 }
        );
      } else {
        await execFileAsync('tar', ['-xzf', archiveFile, '-C', extractDir], { timeout: 60000 });
      }

      const innerDirs = fs.readdirSync(extractDir, { withFileTypes: true }).filter((d) => d.isDirectory());
      if (innerDirs.length === 0) {
        throw new Error('Downloaded update archive was empty.');
      }
      const innerPath = path.join(extractDir, innerDirs[0].name);
      this._copyUpdateTree(innerPath, ROOT_DIR);

      if (this.state.remoteCommit) {
        this._writeInstalledCommit(this.state.remoteCommit);
      }
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  /**
   * Run OS-version-aware post-update setup so both modern and legacy Windows/Linux installs
   * get the exact binaries, scripts, shortcuts, uninstaller, and scheduler hooks for their OS.
   */
  async _applyOsPostUpdateSetup(platformInfo, { traySourceChanged = false } = {}) {
    const info = platformInfo || (await detectPlatformInfo());
    logger.info('updater', `Applying OS-specific setup for ${info.osName} (${info.schedulerLabel})...`);

    if (info.family === 'windows') {
      const exePath = path.join(ROOT_DIR, 'SteamAutoSeller.exe');
      const oldExePath = path.join(ROOT_DIR, 'SteamAutoSeller.exe.old');
      const csPath = path.join(ROOT_DIR, 'tray', 'SteamAutoSellerTray.cs');
      const iconPath = path.join(ROOT_DIR, 'assets', 'icon.ico');
      const cscPath = findWindowsCscPath();

      // Recompile SteamAutoSeller.exe if tray code changed OR upgrading a legacy start.bat install
      if (cscPath && fs.existsSync(csPath) && (traySourceChanged || !fs.existsSync(exePath))) {
        try {
          fs.rmSync(oldExePath, { force: true });
        } catch {}
        let movedRunningExe = false;
        if (fs.existsSync(exePath)) {
          try {
            fs.renameSync(exePath, oldExePath);
            movedRunningExe = true;
          } catch {
            // If rename fails, try compiling directly
          }
        }
        const cscArgs = [
          '/nologo',
          '/target:winexe',
          '/optimize+',
          '/r:System.Windows.Forms.dll',
          '/r:System.Drawing.dll',
          '/r:System.dll',
          `/out:${exePath}`,
        ];
        if (fs.existsSync(iconPath)) {
          cscArgs.push(`/win32icon:${iconPath}`);
        }
        cscArgs.push(csPath);

        try {
          await execFileAsync(cscPath, cscArgs, { cwd: ROOT_DIR, timeout: 30000 });
          logger.success('updater', 'Built updated Windows tray launcher (SteamAutoSeller.exe).');
        } catch (err) {
          if (movedRunningExe && !fs.existsSync(exePath) && fs.existsSync(oldExePath)) {
            try {
              fs.renameSync(oldExePath, exePath);
            } catch {}
          }
          logger.warn('updater', `Could not rebuild SteamAutoSeller.exe: ${err.message}`);
        }
      }

      // Ensure Windows Installed Apps entry & Start Menu Uninstall shortcut exist (upgrades legacy installs!)
      const uninstallPs1 = path.join(ROOT_DIR, 'uninstall.ps1');
      if (fs.existsSync(uninstallPs1)) {
        const ver = this._readLocalVersion();
        const rootEsc = ROOT_DIR.replace(/'/g, "''");
        const unEsc = uninstallPs1.replace(/'/g, "''");
        const iconRef = fs.existsSync(exePath)
          ? `${exePath},0`
          : fs.existsSync(iconPath)
          ? `${iconPath},0`
          : '';
        const iconRefEsc = iconRef.replace(/'/g, "''");
        const psCmd = [
          "$regPath = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\SteamAutoSeller'",
          'if (-not (Test-Path $regPath)) { New-Item -Path $regPath -Force | Out-Null }',
          "Set-ItemProperty -Path $regPath -Name 'DisplayName' -Value 'Steam Auto-Seller'",
          `Set-ItemProperty -Path $regPath -Name 'DisplayVersion' -Value '${ver.replace(/'/g, "''")}'`,
          "Set-ItemProperty -Path $regPath -Name 'Publisher' -Value 'Steam Auto-Seller'",
          `Set-ItemProperty -Path $regPath -Name 'InstallLocation' -Value '${rootEsc}'`,
          iconRefEsc ? `Set-ItemProperty -Path $regPath -Name 'DisplayIcon' -Value '${iconRefEsc}'` : '',
          `Set-ItemProperty -Path $regPath -Name 'UninstallString' -Value "powershell.exe -NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \`"${unEsc}\`""`,
          "Set-ItemProperty -Path $regPath -Name 'NoModify' -Type DWord -Value 1",
          "Set-ItemProperty -Path $regPath -Name 'NoRepair' -Type DWord -Value 1",
          '$shell = New-Object -ComObject WScript.Shell',
          "$unScPath = Join-Path ([Environment]::GetFolderPath('Programs')) 'Uninstall Steam Auto-Seller.lnk'",
          '$unSc = $shell.CreateShortcut($unScPath)',
          "$unSc.TargetPath = 'powershell.exe'",
          `$unSc.Arguments = "-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File \`"${unEsc}\`""`,
          '$unSc.WorkingDirectory = $env:TEMP',
          "$unSc.Description = 'Uninstall Steam Auto-Seller'",
          "$unSc.IconLocation = 'shell32.dll,31'",
          '$unSc.Save()',
        ]
          .filter(Boolean)
          .join('; ');
        await execFileAsync('powershell.exe', ['-NoProfile', '-Command', psCmd], { timeout: 15000 }).catch(
          () => {}
        );
      }
      return;
    }

    if (info.family === 'linux') {
      // Ensure Linux shell scripts use LF and +x permissions
      for (const scriptName of ['start.sh', 'install.sh', 'uninstall.sh']) {
        const p = path.join(ROOT_DIR, scriptName);
        if (!fs.existsSync(p)) continue;
        try {
          const raw = fs.readFileSync(p, 'utf8');
          if (raw.includes('\r')) {
            fs.writeFileSync(p, raw.replace(/\r\n/g, '\n').replace(/\r/g, '\n'), 'utf8');
          }
          fs.chmodSync(p, 0o755);
        } catch {}
      }

      // Refresh Linux desktop entries & icon when running on a desktop environment (skip on headless servers)
      const xdgData = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
      const appDir = path.join(xdgData, 'applications');
      const iconDir = path.join(xdgData, 'icons', 'hicolor', '256x256', 'apps');
      if (info.hasGui || fs.existsSync(appDir)) {
        try {
          fs.mkdirSync(appDir, { recursive: true });
          fs.mkdirSync(iconDir, { recursive: true });
          const fav = path.join(ROOT_DIR, 'public', 'favicon.png');
          if (fs.existsSync(fav)) {
            fs.copyFileSync(fav, path.join(iconDir, 'steam-auto-seller.png'));
          }
          const startSh = path.join(ROOT_DIR, 'start.sh');
          const uninstallSh = path.join(ROOT_DIR, 'uninstall.sh');
          const appDesktop = [
            '[Desktop Entry]',
            'Type=Application',
            'Name=Steam Auto-Seller',
            'Comment=Local Steam Community Market Auto-Seller & Inventory Viewer',
            `Exec=${startSh}`,
            `Path=${ROOT_DIR}`,
            'Icon=steam-auto-seller',
            'Terminal=false',
            'Categories=Utility;Game;',
            '',
          ].join('\n');
          fs.writeFileSync(path.join(appDir, 'steam-auto-seller.desktop'), appDesktop, { mode: 0o755 });

          const unDesktop = [
            '[Desktop Entry]',
            'Type=Application',
            'Name=Uninstall Steam Auto-Seller',
            'Comment=Remove Steam Auto-Seller and optionally keep settings & accounts',
            `Exec=${uninstallSh}`,
            'Path=/tmp',
            'Icon=user-trash',
            'Terminal=false',
            'Categories=Utility;',
            '',
          ].join('\n');
          fs.writeFileSync(path.join(appDir, 'steam-auto-seller-uninstall.desktop'), unDesktop, { mode: 0o755 });
        } catch (err) {
          logger.warn('updater', `Could not refresh Linux desktop entries: ${err.message}`);
        }
      }
    }
  }

  /**
   * Apply update from GitHub (supports both Git repos and legacy ZIP/tar installs),
   * reinstall npm dependencies if needed, and run OS-specific post-update setup.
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
      const oldPkgRaw = fs.existsSync(path.join(ROOT_DIR, 'package.json'))
        ? fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')
        : '';
      const trayCsPath = path.join(ROOT_DIR, 'tray', 'SteamAutoSellerTray.cs');
      const oldTrayRaw = fs.existsSync(trayCsPath) ? fs.readFileSync(trayCsPath, 'utf8') : '';

      if (this.isGitRepo) {
        logger.info('updater', 'Pulling latest changes from GitHub (git pull --ff-only)...');
        await execFileAsync('git', ['pull', '--ff-only', 'origin', 'main'], {
          cwd: ROOT_DIR,
          timeout: 60000,
        });
      } else {
        await this._applyArchiveUpdate();
      }

      const newPkgRaw = fs.existsSync(path.join(ROOT_DIR, 'package.json'))
        ? fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')
        : '';
      if (oldPkgRaw !== newPkgRaw || !fs.existsSync(path.join(ROOT_DIR, 'node_modules'))) {
        logger.info('updater', 'package.json changed — running npm install...');
        const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
        await execFileAsync(npmCmd, ['install', '--no-audit', '--no-fund'], {
          cwd: ROOT_DIR,
          timeout: 180000,
        });
      }

      const newTrayRaw = fs.existsSync(trayCsPath) ? fs.readFileSync(trayCsPath, 'utf8') : '';
      const traySourceChanged = oldTrayRaw !== newTrayRaw;

      this.platformInfo = await detectPlatformInfo().catch(() => this.platformInfo);
      await this._applyOsPostUpdateSetup(this.platformInfo, { traySourceChanged });

      if (typeof this.onPostUpdate === 'function') {
        await this.onPostUpdate(this.platformInfo).catch(() => {});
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
        platform: this.platformInfo,
        appliedNeedsRestart: true,
        lastError: null,
      };

      logger.success(
        'updater',
        `Updated to ${this.localCommit || `v${this.localVersion}`} (${
          this.platformInfo?.osName || process.platform
        }). Restart the app to use the updated code.`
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
