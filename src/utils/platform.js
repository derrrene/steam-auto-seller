import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/**
 * Parse /etc/os-release contents into a clean key/value map (pure helper for unit tests).
 */
export function parseOsRelease(content = '') {
  const out = {};
  for (const rawLine of String(content || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

/**
 * Classify a Windows release string (e.g. "10.0.26100", "10.0.19045", "6.3.9600")
 * into a human-friendly version label and legacy flag.
 */
export function classifyWindowsRelease(releaseStr = '') {
  const parts = String(releaseStr || '').split('.').map((n) => Number.parseInt(n, 10));
  const major = Number.isFinite(parts[0]) ? parts[0] : 0;
  const minor = Number.isFinite(parts[1]) ? parts[1] : 0;
  const build = Number.isFinite(parts[2]) ? parts[2] : 0;

  if (major > 10 || (major === 10 && build >= 22000)) {
    return { osName: 'Windows 11', major, minor, build, isLegacy: false };
  }
  if (major === 10) {
    return { osName: 'Windows 10', major, minor, build, isLegacy: false };
  }
  if (major === 6 && minor === 3) {
    return { osName: 'Windows 8.1', major, minor, build, isLegacy: true };
  }
  if (major === 6 && minor === 2) {
    return { osName: 'Windows 8', major, minor, build, isLegacy: true };
  }
  if (major === 6 && minor === 1) {
    return { osName: 'Windows 7', major, minor, build, isLegacy: true };
  }
  return { osName: 'Windows', major, minor, build, isLegacy: major > 0 && major < 10 };
}

/**
 * Choose the best OS task scheduler backend given platform and probe results (pure helper for unit tests).
 */
export function selectTaskSchedulerBackend({
  platform = process.platform,
  hasSchtasks = false,
  hasSystemdUser = false,
  hasCrontab = false,
} = {}) {
  if (platform === 'win32') {
    return hasSchtasks ? 'windows_schtasks' : 'in_app_only';
  }
  if (platform === 'linux') {
    if (hasSystemdUser) return 'linux_systemd';
    if (hasCrontab) return 'linux_cron';
    return 'in_app_only';
  }
  return 'in_app_only';
}

async function commandWorks(cmd, args = [], timeout = 4000) {
  try {
    await execFileAsync(cmd, args, { timeout });
    return true;
  } catch {
    return false;
  }
}

export function findWindowsCscPath() {
  if (process.platform !== 'win32') return null;
  const systemRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
  const candidates = [
    path.win32.join(systemRoot, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.win32.join(systemRoot, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  return candidates.find((p) => fs.existsSync(p)) || null;
}

/**
 * Detect generic OS family, version, legacy status, and task scheduler backend.
 * Privacy-safe: never exposes usernames, hostnames, or local home paths.
 */
export async function detectPlatformInfo() {
  const platform = process.platform;
  const arch = process.arch;
  const release = os.release();

  if (platform === 'win32') {
    const win = classifyWindowsRelease(release);
    const hasCsc = Boolean(findWindowsCscPath());
    const hasSchtasks = await commandWorks('schtasks.exe', ['/?'], 4000);
    const scheduler = selectTaskSchedulerBackend({ platform, hasSchtasks });
    return {
      platform,
      arch,
      family: 'windows',
      osName: win.osName,
      version: release,
      distroId: 'windows',
      isLegacy: win.isLegacy,
      isWsl: false,
      hasGui: true,
      hasTrayCompiler: hasCsc,
      scheduler,
      schedulerLabel:
        scheduler === 'windows_schtasks' ? 'Windows Task Scheduler' : 'In-App Scheduler Only',
    };
  }

  if (platform === 'linux') {
    let osRel = {};
    try {
      if (fs.existsSync('/etc/os-release')) {
        osRel = parseOsRelease(fs.readFileSync('/etc/os-release', 'utf8'));
      }
    } catch {
      // Ignore unreadable /etc/os-release
    }

    let isWsl = false;
    try {
      const procVer = fs.readFileSync('/proc/version', 'utf8').toLowerCase();
      isWsl = procVer.includes('microsoft') || procVer.includes('wsl');
    } catch {
      isWsl = Boolean(process.env.WSL_DISTRO_NAME);
    }

    const distroId = String(osRel.ID || 'linux').toLowerCase();
    const versionId = String(osRel.VERSION_ID || '').trim();
    const osName = osRel.PRETTY_NAME || (versionId ? `${osRel.NAME || 'Linux'} ${versionId}` : osRel.NAME || 'Linux');

    // Check whether systemd --user is genuinely active (not just installed as a binary)
    let hasSystemdUser = false;
    if (fs.existsSync('/run/systemd/system')) {
      hasSystemdUser = await commandWorks('systemctl', ['--user', 'show-environment'], 4000);
    }

    // Check whether crontab binary exists without relying on `which`
    const hasCrontab =
      (await commandWorks('sh', ['-c', 'command -v crontab >/dev/null 2>&1'], 3000)) ||
      fs.existsSync('/usr/bin/crontab') ||
      fs.existsSync('/bin/crontab');
    const scheduler = selectTaskSchedulerBackend({ platform, hasSystemdUser, hasCrontab });

    const hasGui = Boolean(
      process.env.DISPLAY ||
        process.env.WAYLAND_DISPLAY ||
        process.env.XDG_CURRENT_DESKTOP
    );

    const majorVer = Number.parseInt(versionId.split('.')[0], 10);
    const isLegacy =
      (!hasSystemdUser && !isWsl) ||
      (distroId === 'ubuntu' && Number.isFinite(majorVer) && majorVer < 20) ||
      (distroId === 'debian' && Number.isFinite(majorVer) && majorVer < 11);

    const schedulerLabel =
      scheduler === 'linux_systemd'
        ? 'Linux systemd --user timers'
        : scheduler === 'linux_cron'
        ? 'Linux cron (crontab)'
        : 'In-App Scheduler Only';

    return {
      platform,
      arch,
      family: 'linux',
      osName: isWsl ? `${osName} (WSL)` : osName,
      version: versionId || release,
      distroId,
      isLegacy,
      isWsl,
      hasGui,
      hasTrayCompiler: false,
      scheduler,
      schedulerLabel,
    };
  }

  return {
    platform,
    arch,
    family: platform === 'darwin' ? 'macos' : 'other',
    osName: platform === 'darwin' ? 'macOS' : platform,
    version: release,
    distroId: platform,
    isLegacy: false,
    isWsl: false,
    hasGui: true,
    hasTrayCompiler: false,
    scheduler: 'in_app_only',
    schedulerLabel: 'In-App Scheduler Only',
  };
}

/**
 * Helper to check if a file path should never be overwritten during legacy ZIP/tar updates.
 * Normalized and lowercased so case variations (DATA/, ./data/.key, .GIT/) cannot bypass.
 */
export function isProtectedUserPath(relPath = '') {
  const raw = String(relPath || '').trim();
  if (!raw) return false;
  if (/^[a-zA-Z]:/.test(raw)) return true;

  const slashed = raw.replace(/\\/g, '/').replace(/^\/+/, '');
  const normalized = path.posix.normalize(slashed).replace(/^\.\/+/, '').replace(/^\/+/, '').toLowerCase();
  if (!normalized || normalized === '.') return false;
  if (normalized === '..' || normalized.startsWith('../')) return true;

  if (
    normalized === 'data' ||
    normalized.startsWith('data/') ||
    normalized === 'logs' ||
    normalized.startsWith('logs/') ||
    normalized === 'node_modules' ||
    normalized.startsWith('node_modules/') ||
    normalized === '.git' ||
    normalized.startsWith('.git/')
  ) {
    return true;
  }

  const segments = normalized.split('/');
  if (segments.includes('data') || segments.includes('logs') || segments.includes('.git')) {
    return true;
  }

  const base = path.posix.basename(normalized);
  if (
    base === 'vault.json' ||
    base === 'vault.json.bak' ||
    base === 'secrets.json' ||
    base === '.key' ||
    base.endsWith('.enc') ||
    base.endsWith('.dpapi') ||
    base.endsWith('.mafile') ||
    base === '.env' ||
    (base.startsWith('.env.') && base !== '.env.example')
  ) {
    return true;
  }

  return false;
}
