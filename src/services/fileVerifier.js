import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { DATA_DIR } from './configStore.js';
import { isProtectedUserPath } from '../utils/platform.js';
import { logger } from './logger.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_ROOT_DIR = path.resolve(__dirname, '../..');

const REQUIRED_CORE_FILES = [
  'package.json',
  'src/server.js',
  'src/plugins/pluginManager.js',
  'src/services/autoSeller.js',
  'src/services/clusterCoordinator.js',
  'src/services/configStore.js',
  'src/services/confirmationManager.js',
  'src/services/fileVerifier.js',
  'src/services/logger.js',
  'src/services/osAuthService.js',
  'src/services/pricingEngine.js',
  'src/services/runnerTokenStore.js',
  'src/services/sdaManager.js',
  'src/services/steamClient.js',
  'src/services/timedSellManager.js',
  'src/services/updater.js',
  'src/utils/currencies.js',
  'src/utils/platform.js',
  'src/utils/qrCode.js',
  'src/utils/security.js',
  'src/utils/steamFees.js',
  'public/index.html',
  'public/app.js',
  'public/styles.css',
];

function sha256File(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const buf = fs.readFileSync(filePath);
    return crypto.createHash('sha256').update(buf).digest('hex');
  } catch {
    return null;
  }
}

function listJsFilesRecursive(dirPath, rootDir) {
  const out = [];
  if (!fs.existsSync(dirPath)) return out;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const full = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      out.push(...listJsFilesRecursive(full, rootDir));
    } else if (entry.isFile() && /\.(?:m?js)$/i.test(entry.name)) {
      out.push(path.relative(rootDir, full).replace(/\\/g, '/'));
    }
  }
  return out;
}

async function checkJsSyntax(absPath) {
  try {
    await execFileAsync(process.execPath, ['--check', absPath], {
      timeout: 8000,
      windowsHide: true,
    });
    return { ok: true, error: null };
  } catch (err) {
    const raw = String(err?.stderr || err?.message || 'Syntax check failed').trim();
    const firstLine = raw.split(/\r?\n/).slice(0, 3).join(' | ');
    return { ok: false, error: firstLine || 'Syntax check failed' };
  }
}

async function findGitExecutable() {
  const candidates = ['git'];
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || '';
    if (localAppData) {
      candidates.push(
        path.join(
          localAppData,
          'Microsoft',
          'WinGet',
          'Packages',
          'Git.MinGit_Microsoft.Winget.Source_8wekyb3d8bbwe',
          'cmd',
          'git.exe'
        )
      );
    }
    candidates.push('C:\\Program Files\\Git\\cmd\\git.exe');
    candidates.push('C:\\Program Files (x86)\\Git\\cmd\\git.exe');
  }

  for (const bin of candidates) {
    try {
      await execFileAsync(bin, ['--version'], { timeout: 4000, windowsHide: true });
      return bin;
    } catch {
      // Try next candidate
    }
  }
  return null;
}

export class FileVerifierService {
  constructor({ rootDir = DEFAULT_ROOT_DIR, dataDir = DATA_DIR } = {}) {
    this.rootDir = path.resolve(rootDir);
    this.dataDir = path.resolve(dataDir);
    this.bootSnapshot = this._captureBootSnapshot();
  }

  _captureBootSnapshot() {
    return {
      bootedAt: new Date().toISOString(),
      serverJsHash: sha256File(path.join(this.rootDir, 'src', 'server.js')),
      appJsHash: sha256File(path.join(this.rootDir, 'public', 'app.js')),
      indexHtmlHash: sha256File(path.join(this.rootDir, 'public', 'index.html')),
    };
  }

  async verifyInstallation() {
    const startedAt = Date.now();
    const checks = [];
    const issues = [];
    let needsRestart = false;
    let canRepairAppFiles = false;
    let canInstallDeps = false;

    // 1. Core files presence & non-empty
    const missingFiles = [];
    const emptyFiles = [];
    for (const rel of REQUIRED_CORE_FILES) {
      const full = path.join(this.rootDir, rel);
      if (!fs.existsSync(full)) {
        missingFiles.push(rel);
      } else {
        const stat = fs.statSync(full);
        if (!stat.isFile() || stat.size === 0) {
          emptyFiles.push(rel);
        }
      }
    }

    // Also discover all plugin entrypoints
    const pluginsDir = path.join(this.rootDir, 'plugins');
    const pluginFiles = [];
    if (fs.existsSync(pluginsDir)) {
      for (const entry of fs.readdirSync(pluginsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        const entryFile = path.join(pluginsDir, entry.name, 'index.js');
        if (fs.existsSync(entryFile)) {
          pluginFiles.push(`plugins/${entry.name}/index.js`);
        }
      }
    }

    if (missingFiles.length > 0 || emptyFiles.length > 0) {
      canRepairAppFiles = true;
      const detail = [
        missingFiles.length > 0 ? `Missing: ${missingFiles.join(', ')}` : null,
        emptyFiles.length > 0 ? `Empty: ${emptyFiles.join(', ')}` : null,
      ]
        .filter(Boolean)
        .join(' · ');
      checks.push({
        id: 'core_files',
        label: 'Core Application Files',
        status: 'error',
        summary: `${missingFiles.length} missing, ${emptyFiles.length} empty file(s)`,
        details: detail,
      });
      issues.push(detail);
    } else {
      checks.push({
        id: 'core_files',
        label: 'Core Application Files',
        status: 'ok',
        summary: `All ${REQUIRED_CORE_FILES.length} core files & ${pluginFiles.length} game plugin(s) present`,
        details: null,
      });
    }

    // 2. JavaScript syntax integrity check across src/, plugins/, and public/app.js
    const jsFiles = Array.from(
      new Set([
        ...listJsFilesRecursive(path.join(this.rootDir, 'src'), this.rootDir),
        ...listJsFilesRecursive(path.join(this.rootDir, 'plugins'), this.rootDir),
        ...(fs.existsSync(path.join(this.rootDir, 'public', 'app.js')) ? ['public/app.js'] : []),
      ])
    ).sort();

    const syntaxErrors = [];
    // Run in small parallel batches of 6 so it finishes quickly without spawning too many node processes
    for (let i = 0; i < jsFiles.length; i += 6) {
      const slice = jsFiles.slice(i, i + 6);
      const resList = await Promise.all(
        slice.map(async (rel) => ({
          rel,
          ...(await checkJsSyntax(path.join(this.rootDir, rel))),
        }))
      );
      for (const r of resList) {
        if (!r.ok) {
          syntaxErrors.push(`${r.rel}: ${r.error}`);
        }
      }
    }

    if (syntaxErrors.length > 0) {
      canRepairAppFiles = true;
      checks.push({
        id: 'js_syntax',
        label: 'JavaScript Syntax & File Integrity',
        status: 'error',
        summary: `${syntaxErrors.length} corrupted or invalid JS file(s)`,
        details: syntaxErrors.join('\n'),
      });
      issues.push(...syntaxErrors);
    } else {
      checks.push({
        id: 'js_syntax',
        label: 'JavaScript Syntax & File Integrity',
        status: 'ok',
        summary: `Verified ${jsFiles.length} JavaScript file(s) — 0 syntax errors`,
        details: null,
      });
    }

    // 3. Dependencies check (package.json + node_modules)
    let pkgJson = null;
    const missingDeps = [];
    const corruptDeps = [];
    try {
      pkgJson = JSON.parse(fs.readFileSync(path.join(this.rootDir, 'package.json'), 'utf8'));
      const deps = Object.keys(pkgJson.dependencies || {});
      for (const dep of deps) {
        const depPkgPath = path.join(this.rootDir, 'node_modules', dep, 'package.json');
        if (!fs.existsSync(depPkgPath)) {
          missingDeps.push(dep);
        } else {
          try {
            JSON.parse(fs.readFileSync(depPkgPath, 'utf8'));
          } catch {
            corruptDeps.push(dep);
          }
        }
      }
      if (missingDeps.length > 0 || corruptDeps.length > 0) {
        canInstallDeps = true;
        const det = [
          missingDeps.length > 0 ? `Missing packages: ${missingDeps.join(', ')}` : null,
          corruptDeps.length > 0 ? `Corrupted packages: ${corruptDeps.join(', ')}` : null,
        ]
          .filter(Boolean)
          .join(' · ');
        checks.push({
          id: 'dependencies',
          label: 'Installed Packages (node_modules)',
          status: 'error',
          summary: `${missingDeps.length + corruptDeps.length} missing or damaged package(s)`,
          details: det,
        });
        issues.push(det);
      } else {
        checks.push({
          id: 'dependencies',
          label: 'Installed Packages (node_modules)',
          status: 'ok',
          summary: `All ${deps.length} required npm package(s) verified`,
          details: null,
        });
      }
    } catch (err) {
      canRepairAppFiles = true;
      checks.push({
        id: 'dependencies',
        label: 'Installed Packages (node_modules)',
        status: 'error',
        summary: 'package.json is unreadable or corrupt',
        details: err.message,
      });
      issues.push(`package.json error: ${err.message}`);
    }

    // 4. Running server process vs disk files check (catches stale server process causing "API endpoint not found")
    const currentServerHash = sha256File(path.join(this.rootDir, 'src', 'server.js'));
    const serverChangedOnDisk =
      Boolean(this.bootSnapshot.serverJsHash) &&
      Boolean(currentServerHash) &&
      currentServerHash !== this.bootSnapshot.serverJsHash;
    if (serverChangedOnDisk) {
      needsRestart = true;
      const msg =
        'App files on disk were updated while an older server process is still running in memory (this causes "API endpoint not found" errors). Click Restart Server to load the updated files.';
      checks.push({
        id: 'runtime_sync',
        label: 'Running Server vs Installed Files',
        status: 'warn',
        summary: 'Server restart required to load updated files',
        details: msg,
      });
      issues.push(msg);
    } else {
      checks.push({
        id: 'runtime_sync',
        label: 'Running Server vs Installed Files',
        status: 'ok',
        summary: 'Running server matches installed files on disk',
        details: null,
      });
    }

    // 5. Git working tree integrity (if installed via git)
    const hasGitDir = fs.existsSync(path.join(this.rootDir, '.git'));
    let gitAvailable = false;
    if (hasGitDir) {
      const gitBin = await findGitExecutable();
      if (gitBin) {
        gitAvailable = true;
        try {
          const { stdout } = await execFileAsync(gitBin, ['status', '--porcelain'], {
            cwd: this.rootDir,
            timeout: 8000,
            windowsHide: true,
          });
          const dirtyTracked = String(stdout || '')
            .split(/\r?\n/)
            .map((line) => line.trimEnd())
            .filter(Boolean)
            .filter((line) => !line.startsWith('??'))
            .map((line) => line.slice(3).trim().replace(/^"|"$/g, ''))
            .filter((rel) => rel && !isProtectedUserPath(rel) && rel !== 'package-lock.json');

          if (dirtyTracked.length > 0) {
            canRepairAppFiles = true;
            const det = `Modified/missing tracked files: ${dirtyTracked.join(', ')}`;
            checks.push({
              id: 'git_integrity',
              label: 'Clean Install Integrity (Git)',
              status: 'warn',
              summary: `${dirtyTracked.length} tracked app file(s) differ from clean release`,
              details: det,
            });
            issues.push(det);
          } else {
            checks.push({
              id: 'git_integrity',
              label: 'Clean Install Integrity (Git)',
              status: 'ok',
              summary: 'All tracked app files match clean Git release',
              details: null,
            });
          }
        } catch (err) {
          checks.push({
            id: 'git_integrity',
            label: 'Clean Install Integrity (Git)',
            status: 'warn',
            summary: 'Could not run Git status check',
            details: err.message,
          });
        }
      }
    }

    // 6. Read-only User Data & Vault Integrity Check (NEVER modifies data/)
    const dataProblems = [];
    const dataChecked = [];
    const checkJsonFile = (filename, { required = false, vaultCheck = false } = {}) => {
      const full = path.join(this.dataDir, filename);
      if (!fs.existsSync(full)) {
        if (required) dataProblems.push(`${filename} is missing`);
        return;
      }
      try {
        const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
        if (!parsed || typeof parsed !== 'object') {
          dataProblems.push(`${filename} is not a valid JSON object`);
          return;
        }
        if (vaultCheck) {
          if (parsed.version !== 3 || !parsed.cipher?.data || !parsed.cipher?.iv || !parsed.cipher?.tag) {
            dataProblems.push(`${filename} has an invalid encrypted vault envelope`);
            return;
          }
        }
        dataChecked.push(filename);
      } catch {
        dataProblems.push(`${filename} is corrupted (invalid JSON)`);
      }
    };

    checkJsonFile('vault.json', { required: false, vaultCheck: true });
    checkJsonFile('vault.json.bak', { required: false, vaultCheck: true });
    checkJsonFile('config.json', { required: false });
    checkJsonFile('history.json', { required: false });
    checkJsonFile('price-cache.json', { required: false });

    if (dataProblems.length > 0) {
      checks.push({
        id: 'user_data',
        label: 'Encrypted Vault & User Data (Read-Only)',
        status: 'error',
        summary: `${dataProblems.length} data file issue(s) detected`,
        details: dataProblems.join(' · '),
      });
      issues.push(...dataProblems);
    } else {
      checks.push({
        id: 'user_data',
        label: 'Encrypted Vault & User Data (Read-Only)',
        status: 'ok',
        summary:
          dataChecked.length > 0
            ? `Verified ${dataChecked.length} data file(s) (${dataChecked.join(', ')}) — all intact`
            : 'No user data files created yet',
        details: null,
      });
    }

    const hasError = checks.some((c) => c.status === 'error');
    const hasWarn = checks.some((c) => c.status === 'warn');
    const overallStatus = hasError ? 'error' : hasWarn ? 'warn' : 'ok';

    return {
      ok: overallStatus === 'ok',
      overallStatus,
      checkedAt: new Date().toISOString(),
      durationMs: Date.now() - startedAt,
      needsRestart,
      canRepair: Boolean((canRepairAppFiles && gitAvailable) || canInstallDeps),
      canRepairAppFiles: Boolean(canRepairAppFiles && gitAvailable),
      canInstallDeps,
      checks,
      issues,
    };
  }

  /**
   * Safely repair modified/missing tracked app files (via Git) and/or reinstall missing npm dependencies.
   * NEVER touches data/ or logs/.
   */
  async repairInstallation() {
    const actions = [];
    const hasGitDir = fs.existsSync(path.join(this.rootDir, '.git'));
    if (hasGitDir) {
      const gitBin = await findGitExecutable();
      if (gitBin) {
        await execFileAsync(gitBin, ['checkout', '--', '.'], {
          cwd: this.rootDir,
          timeout: 15_000,
          windowsHide: true,
        });
        actions.push('Restored tracked application files to clean release state (data/ untouched).');
      }
    }

    // Reinstall missing/corrupt npm packages if any
    let needsNpm = false;
    try {
      const pkg = JSON.parse(fs.readFileSync(path.join(this.rootDir, 'package.json'), 'utf8'));
      for (const dep of Object.keys(pkg.dependencies || {})) {
        const p = path.join(this.rootDir, 'node_modules', dep, 'package.json');
        if (!fs.existsSync(p)) {
          needsNpm = true;
          break;
        }
      }
    } catch {
      needsNpm = true;
    }

    if (needsNpm) {
      const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
      await execFileAsync(npmCmd, ['install', '--omit=dev'], {
        cwd: this.rootDir,
        timeout: 90_000,
        windowsHide: true,
        shell: process.platform === 'win32',
      });
      actions.push('Reinstalled missing Node.js dependencies.');
    }

    logger.success('system', `Installation repair finished: ${actions.join(' ') || 'No repairs needed.'}`);
    const verification = await this.verifyInstallation();
    return {
      actions,
      verification,
    };
  }
}
