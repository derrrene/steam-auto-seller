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
const API_TIMEOUT_MS = 15_000;
const DOWNLOAD_TIMEOUT_MS = 60_000;
const MAX_ARCHIVE_BYTES = 50 * 1024 * 1024; // 50 MB cap
const SAFE_VERSION_REGEX = /^[0-9A-Za-z.+-]{1,40}$/;
const FULL_SHA_REGEX = /^[0-9a-f]{40}$/i;

// Static PowerShell script for safe ZIP inspection + extraction (works on Windows 7/8/10/11 via .NET ZipFile).
// All dynamic values are supplied exclusively through environment variables ($env:SAS_ARCHIVE, $env:SAS_DEST).
const PS_SAFE_EXTRACT_ZIP_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName System.IO.Compression.FileSystem',
  '$archivePath = $env:SAS_ARCHIVE',
  '$destRoot = [System.IO.Path]::GetFullPath($env:SAS_DEST)',
  'if (-not $destRoot.EndsWith([System.IO.Path]::DirectorySeparatorChar)) { $destRoot = $destRoot + [System.IO.Path]::DirectorySeparatorChar }',
  '$zip = [System.IO.Compression.ZipFile]::OpenRead($archivePath)',
  'try {',
  '  [long]$totalBytes = 0',
  '  [long]$maxBytes = 157286400',
  '  foreach ($entry in $zip.Entries) {',
  '    $name = $entry.FullName',
  '    if ([string]::IsNullOrEmpty($name)) { continue }',
  "    if ($name.Contains([char]0) -or $name.StartsWith('/') -or $name.StartsWith('\\') -or ($name -match '^[A-Za-z]:')) {",
  '      throw "Unsafe archive entry path: $name"',
  '    }',
  "    $norm = $name.Replace('\\', '/')",
  "    $parts = $norm.Split('/')",
  "    foreach ($part in $parts) { if ($part -eq '..') { throw \"Path traversal in archive entry: $name\" } }",
  '    $unixMode = (($entry.ExternalAttributes -shr 16) -band 0xF000)',
  '    if ($unixMode -eq 0xA000 -or (($entry.ExternalAttributes -band 0x400) -ne 0)) {',
  '      throw "Refusing to extract symlink from archive: $name"',
  '    }',
  '    $targetFull = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($destRoot, $name))',
  '    if (-not $targetFull.StartsWith($destRoot, [System.StringComparison]::OrdinalIgnoreCase)) {',
  '      throw "Archive entry escapes destination directory: $name"',
  '    }',
  '    $totalBytes += [long]$entry.Length',
  '    if ($totalBytes -gt $maxBytes) { throw "Archive uncompressed size exceeds safety limit." }',
  '  }',
  '  foreach ($entry in $zip.Entries) {',
  '    $name = $entry.FullName',
  '    if ([string]::IsNullOrEmpty($name)) { continue }',
  '    $targetFull = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($destRoot, $name))',
  "    if ($name.EndsWith('/') -or $name.EndsWith('\\')) {",
  '      [System.IO.Directory]::CreateDirectory($targetFull) | Out-Null',
  '      continue',
  '    }',
  '    $parentDir = [System.IO.Path]::GetDirectoryName($targetFull)',
  '    if ($parentDir) { [System.IO.Directory]::CreateDirectory($parentDir) | Out-Null }',
  '    $inStream = $entry.Open()',
  '    try {',
  '      $outStream = [System.IO.File]::Open($targetFull, [System.IO.FileMode]::Create, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)',
  '      try { $inStream.CopyTo($outStream) } finally { $outStream.Dispose() }',
  '    } finally { $inStream.Dispose() }',
  '  }',
  '} finally { $zip.Dispose() }',
].join('\n');

// Static PowerShell script for Windows Uninstall registry + Start Menu shortcut.
// Zero dynamic interpolation — reads SAS_ROOT, SAS_UNINSTALL, SAS_VER, SAS_ICON from $env:*.
const PS_REGISTER_UNINSTALL_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$regPath = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\SteamAutoSeller'",
  'if (-not (Test-Path -LiteralPath $regPath)) { New-Item -Path $regPath -Force | Out-Null }',
  "Set-ItemProperty -LiteralPath $regPath -Name 'DisplayName' -Value 'Steam Auto-Seller'",
  "Set-ItemProperty -LiteralPath $regPath -Name 'DisplayVersion' -Value $env:SAS_VER",
  "Set-ItemProperty -LiteralPath $regPath -Name 'Publisher' -Value 'Steam Auto-Seller'",
  "Set-ItemProperty -LiteralPath $regPath -Name 'InstallLocation' -Value $env:SAS_ROOT",
  "if ($env:SAS_ICON) { Set-ItemProperty -LiteralPath $regPath -Name 'DisplayIcon' -Value $env:SAS_ICON }",
  '$unArgs = \'-NoProfile -ExecutionPolicy Bypass -WindowStyle Hidden -File "\' + $env:SAS_UNINSTALL + \'"\'',
  "Set-ItemProperty -LiteralPath $regPath -Name 'UninstallString' -Value ('powershell.exe ' + $unArgs)",
  "Set-ItemProperty -LiteralPath $regPath -Name 'NoModify' -Type DWord -Value 1",
  "Set-ItemProperty -LiteralPath $regPath -Name 'NoRepair' -Type DWord -Value 1",
  '$shell = New-Object -ComObject WScript.Shell',
  "$unScPath = Join-Path ([Environment]::GetFolderPath('Programs')) 'Uninstall Steam Auto-Seller.lnk'",
  '$unSc = $shell.CreateShortcut($unScPath)',
  "$unSc.TargetPath = 'powershell.exe'",
  '$unSc.Arguments = $unArgs',
  '$unSc.WorkingDirectory = $env:TEMP',
  "$unSc.Description = 'Uninstall Steam Auto-Seller'",
  "$unSc.IconLocation = 'shell32.dll,31'",
  '$unSc.Save()',
].join('\n');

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
    const a = String(localCommit).trim().toLowerCase();
    const b = String(remoteCommit).trim().toLowerCase();
    const sameCommit =
      a === b || (a.length >= 7 && b.length >= 7 && (a.startsWith(b) || b.startsWith(a)));
    return { updateAvailable: !sameCommit, upToDate: sameCommit };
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
    'vault is locked',
  ];
  if (ignorePatterns.some((p) => msg.includes(p))) {
    return false;
  }
  return true;
}

/**
 * Validate a single archive member path to block Zip Slip / tar path traversal / absolute paths.
 */
export function validateArchiveEntryPath(entryName) {
  if (typeof entryName !== 'string' || !entryName) return false;
  if (entryName.includes('\0') || /[\r\n]/.test(entryName)) return false;
  if (entryName.startsWith('/') || entryName.startsWith('\\')) return false;
  if (/^[A-Za-z]:/.test(entryName)) return false;

  const slashed = entryName.replace(/\\/g, '/');
  const segments = slashed.split('/');
  for (const seg of segments) {
    if (seg === '..') return false;
  }
  const normalized = path.posix.normalize(slashed);
  if (normalized === '..' || normalized.startsWith('../') || normalized.startsWith('/')) {
    return false;
  }
  return true;
}

/**
 * Quote and escape a path for Freedesktop `.desktop` Exec= entries.
 */
export function formatDesktopExecPath(execPath) {
  const escaped = String(execPath || '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/`/g, '\\`')
    .replace(/\$/g, '\\$')
    .replace(/%/g, '%%');
  return `"${escaped}"`;
}

function findNpmCliPath() {
  const nodeDir = path.dirname(process.execPath);
  const candidates = [
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(nodeDir, '..', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  if (process.env.npm_execpath && process.env.npm_execpath.endsWith('npm-cli.js')) {
    candidates.unshift(process.env.npm_execpath);
  }
  return candidates.find((p) => {
    try {
      return fs.existsSync(p);
    } catch {
      return false;
    }
  }) || null;
}

async function readStreamWithLimit(response, maxBytes) {
  const contentLength = Number(response.headers.get('content-length') || 0);
  if (Number.isFinite(contentLength) && contentLength > maxBytes) {
    throw new Error(`Update archive exceeds maximum allowed size (${Math.round(maxBytes / 1024 / 1024)} MB).`);
  }
  if (!response.body) {
    const ab = await response.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      throw new Error(`Update archive exceeds maximum allowed size (${Math.round(maxBytes / 1024 / 1024)} MB).`);
    }
    return Buffer.from(ab);
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of response.body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error(`Update archive exceeds maximum allowed size (${Math.round(maxBytes / 1024 / 1024)} MB).`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

export class UpdaterService extends EventEmitter {
  constructor({ onPostUpdate = null } = {}) {
    super();
    this.onPostUpdate = onPostUpdate;
    this.localVersion = this._readLocalVersion();
    this.localCommit = null;
    this.remoteFullCommit = null;
    this.isGitRepo = fs.existsSync(path.join(ROOT_DIR, '.git'));
    this.platformInfo = null;
    this.checking = false;
    this.applying = false;
    this._localCommitResolvedByOp = false;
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
    this._readLocalCommit()
      .then((sha) => {
        if (!this._localCommitResolvedByOp && !this.applying) {
          this.localCommit = sha;
          this.state.localCommit = sha;
        }
      })
      .catch(() => {});
    detectPlatformInfo()
      .then((info) => {
        if (!this.platformInfo) {
          this.platformInfo = info;
          this.state.platform = info;
        }
      })
      .catch(() => {});
  }

  _readLocalVersion() {
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8'));
      const ver = String(pkg.version || '1.0.0').trim();
      return SAFE_VERSION_REGEX.test(ver) ? ver : '1.0.0';
    } catch {
      return '1.0.0';
    }
  }

  async _readLocalCommit() {
    if (this.isGitRepo) {
      try {
        const { stdout } = await execFileAsync('git', ['rev-parse', '--short=7', 'HEAD'], {
          cwd: ROOT_DIR,
          timeout: 4000,
        });
        const sha = stdout.trim();
        if (sha) return sha.slice(0, 7);
      } catch {
        // Fall through to .installed-commit marker
      }
    }
    try {
      if (fs.existsSync(INSTALLED_COMMIT_PATH)) {
        const saved = fs.readFileSync(INSTALLED_COMMIT_PATH, 'utf8').trim();
        if (saved) return saved.slice(0, 7);
      }
    } catch {}
    return null;
  }

  _writeInstalledCommit(sha) {
    if (!sha) return;
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
      fs.writeFileSync(INSTALLED_COMMIT_PATH, String(sha).trim().slice(0, 7), {
        encoding: 'utf8',
        mode: 0o600,
      });
    } catch {}
  }

  getState() {
    return { ...this.state };
  }

  /**
   * Called automatically ONLY when a Steam interface error occurs.
   * Throttled so repeated errors do not spam GitHub and blocked while applying updates.
   */
  notifySteamError(source, errorMessage) {
    if (!isSteamInterfaceError(errorMessage)) return;
    const now = Date.now();
    if (this.checking || this.applying || now - this.lastAutoCheckAt < ERROR_CHECK_COOLDOWN_MS) {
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

  async _fetchLatestRemoteMeta() {
    const headers = {
      Accept: 'application/vnd.github+json',
      'User-Agent': 'steam-auto-seller',
    };

    const [commitRes, pkgRes] = await Promise.all([
      fetch(`https://api.github.com/repos/${REPO_SLUG}/commits/main`, {
        headers,
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      }),
      fetch(`https://raw.githubusercontent.com/${REPO_SLUG}/main/package.json`, {
        headers,
        signal: AbortSignal.timeout(API_TIMEOUT_MS),
      }).catch(() => null),
    ]);

    if (!commitRes.ok) {
      throw new Error(`GitHub returned HTTP ${commitRes.status}`);
    }

    const commitData = await commitRes.json();
    const fullSha = String(commitData.sha || '').trim();
    if (!FULL_SHA_REGEX.test(fullSha)) {
      throw new Error('GitHub returned an invalid commit SHA.');
    }

    const remoteCommit = fullSha.slice(0, 7);
    const latestCommitMessage = String(commitData.commit?.message || '').split('\n')[0];
    const latestCommitDate = commitData.commit?.committer?.date || null;

    let remoteVersion = this.localVersion;
    if (pkgRes && pkgRes.ok) {
      try {
        const remotePkg = await pkgRes.json();
        const v = String(remotePkg.version || '').trim();
        if (SAFE_VERSION_REGEX.test(v)) remoteVersion = v;
      } catch {
        // Ignore malformed remote package.json
      }
    }

    return {
      fullSha,
      remoteCommit,
      remoteVersion,
      latestCommitMessage,
      latestCommitDate,
    };
  }

  async checkForUpdates({ triggerReason = 'manual', steamErrorContext = null } = {}) {
    if (this.checking || this.applying) return this.getState();

    this.checking = true;
    this.state.checking = true;
    this.state.lastError = null;
    this.emit('status', this.getState());

    try {
      this.localVersion = this._readLocalVersion();
      this.localCommit = await this._readLocalCommit();
      this._localCommitResolvedByOp = true;

      const remote = await this._fetchLatestRemoteMeta();
      this.remoteFullCommit = remote.fullSha;

      const comparison = evaluateUpdateState({
        localVersion: this.localVersion,
        remoteVersion: remote.remoteVersion,
        localCommit: this.localCommit,
        remoteCommit: remote.remoteCommit,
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
        remoteVersion: remote.remoteVersion,
        localCommit: this.localCommit,
        remoteCommit: remote.remoteCommit,
        latestCommitMessage: remote.latestCommitMessage,
        latestCommitDate: remote.latestCommitDate,
        triggerReason,
        steamErrorContext,
        platform: this.platformInfo,
        lastError: null,
      };

      if (comparison.updateAvailable) {
        logger.warn(
          'updater',
          `Update available on GitHub (${remote.remoteCommit || remote.remoteVersion}): "${remote.latestCommitMessage}"`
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
   * Copy extracted update files into ROOT_DIR while strictly preserving protected user paths,
   * rejecting symlinks, and verifying destination containment inside ROOT_DIR.
   */
  _copyUpdateTree(srcDir, dstDir, relBase = '') {
    const resolvedRoot = path.resolve(ROOT_DIR);
    const rootPrefix = resolvedRoot.endsWith(path.sep) ? resolvedRoot : `${resolvedRoot}${path.sep}`;
    const entries = fs.readdirSync(srcDir, { withFileTypes: true });

    for (const entry of entries) {
      const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
      if (isProtectedUserPath(rel)) continue;

      const srcPath = path.join(srcDir, entry.name);
      const srcStat = fs.lstatSync(srcPath);
      if (srcStat.isSymbolicLink()) {
        throw new Error(`Refusing to copy symlink from update archive: ${rel}`);
      }

      const dstPath = path.resolve(dstDir, entry.name);
      if (dstPath !== resolvedRoot && !dstPath.startsWith(rootPrefix)) {
        throw new Error(`Update path escaped installation root: ${rel}`);
      }

      if (fs.existsSync(dstPath)) {
        const dstStat = fs.lstatSync(dstPath);
        if (dstStat.isSymbolicLink()) {
          throw new Error(`Refusing to overwrite symlink at destination: ${rel}`);
        }
      }

      if (srcStat.isDirectory()) {
        fs.mkdirSync(dstPath, { recursive: true });
        this._copyUpdateTree(srcPath, dstPath, rel);
      } else if (srcStat.isFile()) {
        fs.copyFileSync(srcPath, dstPath);
      }
    }
  }

  async _validateAndExtractTarGz(archiveFile, extractDir) {
    // 1. Inspect entry types via `tar -tzvf` (reject symlinks, hardlinks, devices, FIFOs)
    const { stdout: verboseList } = await execFileAsync('tar', ['-tzvf', archiveFile], {
      timeout: 30_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    for (const rawLine of String(verboseList || '').split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const typeChar = line[0];
      if (typeChar !== '-' && typeChar !== 'd') {
        throw new Error(`Refusing to extract unsafe archive member type ("${typeChar}") from tar archive.`);
      }
    }

    // 2. Inspect exact entry paths via `tar -tzf` (reject .., absolute paths, drive letters)
    const { stdout: plainList } = await execFileAsync('tar', ['-tzf', archiveFile], {
      timeout: 30_000,
      maxBuffer: 10 * 1024 * 1024,
    });
    for (const rawLine of String(plainList || '').split(/\r?\n/)) {
      if (!rawLine) continue;
      if (!validateArchiveEntryPath(rawLine)) {
        throw new Error(`Refusing to extract unsafe tar archive path: ${rawLine}`);
      }
    }

    // 3. Extract validated tar archive cleanly
    await execFileAsync('tar', ['-xzf', archiveFile, '-C', extractDir], { timeout: 60_000 });
  }

  /**
   * Legacy / non-Git update path: downloads a commit-SHA-pinned GitHub archive, validates
   * every member before extraction, and updates files without touching protected user paths.
   */
  async _applyArchiveUpdate() {
    let targetFullSha = this.remoteFullCommit;
    if (!targetFullSha || !FULL_SHA_REGEX.test(targetFullSha)) {
      const remote = await this._fetchLatestRemoteMeta();
      targetFullSha = remote.fullSha;
      this.remoteFullCommit = remote.fullSha;
      this.state.remoteCommit = remote.remoteCommit;
      this.state.remoteVersion = remote.remoteVersion;
      this.state.latestCommitMessage = remote.latestCommitMessage;
      this.state.latestCommitDate = remote.latestCommitDate;
    }

    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sas-update-'));
    try {
      const isWin = process.platform === 'win32';
      const archiveUrl = isWin
        ? `https://github.com/${REPO_SLUG}/archive/${targetFullSha}.zip`
        : `https://github.com/${REPO_SLUG}/archive/${targetFullSha}.tar.gz`;
      const archiveFile = path.join(tmpRoot, isWin ? 'update.zip' : 'update.tar.gz');
      const extractDir = path.join(tmpRoot, 'extracted');
      fs.mkdirSync(extractDir, { recursive: true });

      logger.info(
        'updater',
        `Downloading commit-pinned update archive ${targetFullSha.slice(0, 7)} (${isWin ? 'ZIP' : 'tar.gz'})...`
      );
      const resp = await fetch(archiveUrl, {
        headers: { 'User-Agent': 'steam-auto-seller' },
        signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
      });
      if (!resp.ok) {
        throw new Error(`Archive download failed (HTTP ${resp.status})`);
      }

      const buf = await readStreamWithLimit(resp, MAX_ARCHIVE_BYTES);
      fs.writeFileSync(archiveFile, buf);

      if (isWin) {
        await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', PS_SAFE_EXTRACT_ZIP_SCRIPT],
          {
            timeout: 60_000,
            windowsHide: true,
            env: {
              ...process.env,
              SAS_ARCHIVE: archiveFile,
              SAS_DEST: extractDir,
            },
          }
        );
      } else {
        await this._validateAndExtractTarGz(archiveFile, extractDir);
      }

      const innerDirs = fs.readdirSync(extractDir, { withFileTypes: true }).filter((d) => d.isDirectory());
      if (innerDirs.length === 0) {
        throw new Error('Downloaded update archive was empty.');
      }
      const innerPath = path.join(extractDir, innerDirs[0].name);
      this._copyUpdateTree(innerPath, ROOT_DIR);

      this._writeInstalledCommit(targetFullSha.slice(0, 7));
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  }

  async _runNpmInstall() {
    const hasLockfile = fs.existsSync(path.join(ROOT_DIR, 'package-lock.json'));
    const npmArgs = hasLockfile
      ? ['ci', '--no-audit', '--no-fund', '--ignore-scripts']
      : ['install', '--no-audit', '--no-fund', '--ignore-scripts'];

    const npmCliPath = findNpmCliPath();
    if (npmCliPath) {
      await execFileAsync(process.execPath, [npmCliPath, ...npmArgs], {
        cwd: ROOT_DIR,
        timeout: 180_000,
        windowsHide: true,
      });
      return;
    }

    if (process.platform === 'win32') {
      throw new Error('Could not locate npm-cli.js next to Node.js executable.');
    }

    await execFileAsync('npm', npmArgs, {
      cwd: ROOT_DIR,
      timeout: 180_000,
    });
  }

  async _hasLinuxGuiDialogTool() {
    for (const cmd of ['zenity', 'kdialog']) {
      try {
        await execFileAsync('sh', ['-c', `command -v ${cmd} >/dev/null 2>&1`], { timeout: 3000 });
        return true;
      } catch {
        // Continue checking
      }
    }
    return false;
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
          await execFileAsync(cscPath, cscArgs, { cwd: ROOT_DIR, timeout: 30_000, windowsHide: true });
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

      // Register Windows Installed Apps entry & Start Menu Uninstall shortcut via env vars (zero injection risk!)
      const uninstallPs1 = path.join(ROOT_DIR, 'uninstall.ps1');
      if (fs.existsSync(uninstallPs1)) {
        const ver = this._readLocalVersion();
        const iconRef = fs.existsSync(exePath)
          ? `${exePath},0`
          : fs.existsSync(iconPath)
          ? `${iconPath},0`
          : '';
        await execFileAsync(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', PS_REGISTER_UNINSTALL_SCRIPT],
          {
            timeout: 15_000,
            windowsHide: true,
            env: {
              ...process.env,
              SAS_ROOT: ROOT_DIR,
              SAS_UNINSTALL: uninstallPs1,
              SAS_VER: ver,
              SAS_ICON: iconRef,
            },
          }
        ).catch(() => {});
      }
      return;
    }

    if (info.family === 'linux') {
      // Only rewrite CRLF / chmod scripts on non-Git archive installs (avoid dirtying Git trees!)
      if (!this.isGitRepo) {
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
          const hasDialogTool = await this._hasLinuxGuiDialogTool();

          const appDesktop = [
            '[Desktop Entry]',
            'Type=Application',
            'Name=Steam Auto-Seller',
            'Comment=Local Steam Community Market Auto-Seller & Inventory Viewer',
            `Exec=${formatDesktopExecPath(startSh)}`,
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
            `Exec=${formatDesktopExecPath(uninstallSh)}`,
            'Path=/tmp',
            'Icon=user-trash',
            `Terminal=${hasDialogTool ? 'false' : 'true'}`,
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
          timeout: 60_000,
        });
      } else {
        await this._applyArchiveUpdate();
      }

      const newPkgRaw = fs.existsSync(path.join(ROOT_DIR, 'package.json'))
        ? fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')
        : '';
      if (oldPkgRaw !== newPkgRaw || !fs.existsSync(path.join(ROOT_DIR, 'node_modules'))) {
        logger.info('updater', 'Updating npm dependencies...');
        await this._runNpmInstall();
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
      this._localCommitResolvedByOp = true;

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
