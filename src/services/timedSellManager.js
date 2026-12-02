import { EventEmitter } from 'node:events';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { detectPlatformInfo } from '../utils/platform.js';
import { logger } from './logger.js';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '../..');

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const JOB_ID_RE = /^[a-zA-Z0-9_-]{3,40}$/;

export function assertValidJobId(jobId) {
  const id = String(jobId ?? '').trim();
  if (!JOB_ID_RE.test(id)) {
    throw new Error(`Invalid timed sell job ID "${jobId}" (must match /^[a-zA-Z0-9_-]{3,40}$/).`);
  }
  return id;
}

function parseTimeToMinutes(hhmm, fallbackMins = 11 * 60) {
  const [hh, mm] = String(hhmm || '').split(':').map(Number);
  if (!Number.isFinite(hh) || !Number.isFinite(mm)) return fallbackMins;
  return ((Math.floor(hh) % 24) + 24) % 24 * 60 + (((Math.floor(mm) % 60) + 60) % 60);
}

/**
 * Return true if subtracting warmupMinutes from sellTime crosses midnight backward
 * (e.g. sellTime "00:02", warmupMinutes 5 -> warmup "23:57" on the previous day).
 */
export function warmupCrossesMidnight(sellTime = '11:00', warmupMinutes = 5) {
  const sellMins = parseTimeToMinutes(sellTime);
  const offset = Math.max(0, Math.min(60, Number(warmupMinutes) || 0));
  if (offset === 0) return false;
  const warmupMins = ((sellMins - offset) % 1440 + 1440) % 1440;
  return warmupMins > sellMins;
}

function computeNextWarmupDate(warmupHHMM, now = new Date()) {
  const [hh, mm] = String(warmupHHMM).split(':').map(Number);
  const target = new Date(now.getTime());
  target.setHours(Number.isFinite(hh) ? hh : 11, Number.isFinite(mm) ? mm : 0, 0, 0);
  if (target.getTime() <= now.getTime()) {
    target.setDate(target.getDate() + 1);
  }
  return target;
}

function sanitizeSystemdDescription(value, fallback) {
  const clean = String(value || '')
    .replace(/[\r\n\x00-\x1f\x7f]/g, ' ')
    .trim();
  return (clean || fallback).replace(/%/g, '%%');
}

function escapeSystemdPath(p) {
  return String(p || '')
    .replace(/[\r\n\x00-\x1f\x7f]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/%/g, '%%');
}

function escapeCronShellArg(value) {
  const clean = String(value || '').replace(/[\r\n\x00-\x1f\x7f]/g, '');
  const singleQuoted = `'${clean.replace(/'/g, "'\\''")}'`;
  return singleQuoted.replace(/%/g, '\\%');
}

function buildCronMarkerRegex(safeId) {
  return new RegExp(`# SteamAutoSeller_Job_${safeId}\\s*$`);
}

/**
 * Compute HH:MM warmup start time given a target HH:MM sell time and warmupMinutes.
 * Example: computeWarmupTime("11:00", 5) -> "10:55"
 */
export function computeWarmupTime(sellTime = '11:00', warmupMinutes = 5) {
  const [hh, mm] = String(sellTime).split(':').map(Number);
  const baseMins = (Number.isFinite(hh) ? hh : 11) * 60 + (Number.isFinite(mm) ? mm : 0);
  const offset = Math.max(0, Math.min(60, Number(warmupMinutes) || 0));
  const total = ((baseMins - offset) % 1440 + 1440) % 1440;
  const outH = Math.floor(total / 60);
  const outM = total % 60;
  return `${String(outH).padStart(2, '0')}:${String(outM).padStart(2, '0')}`;
}

/**
 * Compute milliseconds from `now` until `sellTime` today if we woke up early during the warmup window.
 * If warmupMinutes <= 0 or sellTime is already reached, returns 0 so selling begins immediately.
 */
export function computeWarmupWaitMs(sellTime = '11:00', warmupMinutes = 5, now = new Date()) {
  const numericWarmup = Number(warmupMinutes);
  if (Number.isFinite(numericWarmup) && numericWarmup <= 0) {
    return 0;
  }

  const [hh, mm] = String(sellTime).split(':').map(Number);
  if (!Number.isFinite(hh) || !Number.isFinite(mm)) return 0;

  const target = new Date(now.getTime());
  target.setHours(hh, mm, 0, 0);

  // Handle midnight wrap (e.g. warmup 23:55 for 00:00 sell)
  let diffMs = target.getTime() - now.getTime();
  if (diffMs < -12 * 60 * 60 * 1000) {
    target.setDate(target.getDate() + 1);
    diffMs = target.getTime() - now.getTime();
  }

  const effectiveWarmup = Number.isFinite(numericWarmup) ? numericWarmup : 5;
  const maxWarmupMs = effectiveWarmup * 60 * 1000 + 90 * 1000;
  if (diffMs > 0 && diffMs <= maxWarmupMs) {
    return diffMs;
  }
  return 0;
}

/**
 * Check whether a target sell date's weekday matches a job's frequency.
 */
export function matchesJobDay(frequency, date = new Date()) {
  const day = date.getDay(); // 0 = Sun, 6 = Sat
  if (frequency === 'weekdays') return day >= 1 && day <= 5;
  if (frequency === 'weekends') return day === 0 || day === 6;
  return true; // 'daily' | 'once'
}

export function getWindowsTaskName(jobId) {
  const safe = assertValidJobId(jobId);
  return `SteamAutoSeller_Job_${safe}`;
}

export function getLinuxUnitBaseName(jobId) {
  const safe = assertValidJobId(jobId).toLowerCase();
  return `steam-auto-seller-job-${safe}`;
}

/**
 * Build safe schtasks.exe arguments for registering a Timed Sell job on Windows.
 */
export function buildWindowsSchtasksArgs(job, commandString, { now = new Date() } = {}) {
  const taskName = getWindowsTaskName(job.id);
  const startTime = computeWarmupTime(job.sellTime, job.warmupMinutes);
  const crossesMidnight = warmupCrossesMidnight(job.sellTime, job.warmupMinutes);

  const args = ['/Create', '/TN', taskName, '/TR', commandString, '/ST', startTime, '/F'];
  if (job.frequency === 'weekdays') {
    args.push('/SC', 'WEEKLY', '/D', crossesMidnight ? 'SUN,MON,TUE,WED,THU' : 'MON,TUE,WED,THU,FRI');
  } else if (job.frequency === 'weekends') {
    args.push('/SC', 'WEEKLY', '/D', crossesMidnight ? 'FRI,SAT' : 'SAT,SUN');
  } else if (job.frequency === 'once') {
    const targetDate = computeNextWarmupDate(startTime, now);
    const sd = `${String(targetDate.getMonth() + 1).padStart(2, '0')}/${String(
      targetDate.getDate()
    ).padStart(2, '0')}/${targetDate.getFullYear()}`;
    args.push('/SC', 'ONCE', '/SD', sd);
  } else {
    args.push('/SC', 'DAILY');
  }
  return args;
}

/**
 * Build Linux systemd --user service and timer unit files for a Timed Sell job.
 */
export function buildLinuxSystemdUnitFiles(
  job,
  { nodePath = process.execPath, rootDir = ROOT_DIR, now = new Date() } = {}
) {
  const safeId = assertValidJobId(job.id);
  const baseName = getLinuxUnitBaseName(safeId);
  const warmup = computeWarmupTime(job.sellTime, job.warmupMinutes);
  const crossesMidnight = warmupCrossesMidnight(job.sellTime, job.warmupMinutes);
  const [hh, mm] = warmup.split(':');

  let onCalendar = `*-*-* ${hh}:${mm}:00`;
  if (job.frequency === 'weekdays') {
    onCalendar = `${crossesMidnight ? 'Sun..Thu' : 'Mon..Fri'} *-*-* ${hh}:${mm}:00`;
  } else if (job.frequency === 'weekends') {
    onCalendar = `${crossesMidnight ? 'Fri,Sat' : 'Sat,Sun'} *-*-* ${hh}:${mm}:00`;
  } else if (job.frequency === 'once') {
    const target = computeNextWarmupDate(warmup, now);
    const yyyy = target.getFullYear();
    const mo = String(target.getMonth() + 1).padStart(2, '0');
    const dd = String(target.getDate()).padStart(2, '0');
    onCalendar = `${yyyy}-${mo}-${dd} ${hh}:${mm}:00`;
  }

  const safeDesc = sanitizeSystemdDescription(job.name, safeId);
  const safeRootDir = escapeSystemdPath(rootDir);
  const safeNodePath = escapeSystemdPath(nodePath);
  const serverJs = path.posix.join(String(rootDir).replace(/\\/g, '/'), 'src', 'server.js');
  const safeServerJs = escapeSystemdPath(serverJs);

  const serviceContent = [
    '[Unit]',
    `Description=Steam Auto-Seller Timed Job (${safeDesc})`,
    '',
    '[Service]',
    'Type=oneshot',
    `WorkingDirectory="${safeRootDir}"`,
    `ExecStart="${safeNodePath}" "${safeServerJs}" --run-job ${safeId}`,
    '',
  ].join('\n');

  const timerContent = [
    '[Unit]',
    `Description=Schedule for Steam Auto-Seller Timed Job (${safeDesc})`,
    '',
    '[Timer]',
    `OnCalendar=${onCalendar}`,
    'Persistent=false',
    '',
    '[Install]',
    'WantedBy=timers.target',
    '',
  ].join('\n');

  return {
    baseName,
    serviceName: `${baseName}.service`,
    timerName: `${baseName}.timer`,
    onCalendar,
    serviceContent,
    timerContent,
  };
}

/**
 * Build a crontab line fallback for Linux systems without systemd --user.
 */
export function buildLinuxCronLine(
  job,
  { nodePath = process.execPath, rootDir = ROOT_DIR, now = new Date() } = {}
) {
  const safeId = assertValidJobId(job.id);
  const marker = getWindowsTaskName(safeId);
  const warmup = computeWarmupTime(job.sellTime, job.warmupMinutes);
  const crossesMidnight = warmupCrossesMidnight(job.sellTime, job.warmupMinutes);
  const [hh, mm] = warmup.split(':').map((n) => String(Number(n)));

  let dom = '*';
  let month = '*';
  let dow = '*';
  if (job.frequency === 'once') {
    const target = computeNextWarmupDate(warmup, now);
    dom = String(target.getDate());
    month = String(target.getMonth() + 1);
    dow = '*';
  } else if (job.frequency === 'weekdays') {
    dow = crossesMidnight ? '0-4' : '1-5';
  } else if (job.frequency === 'weekends') {
    dow = crossesMidnight ? '5,6' : '0,6';
  }

  const serverJs = path.posix.join(String(rootDir).replace(/\\/g, '/'), 'src', 'server.js');
  const qRoot = escapeCronShellArg(rootDir);
  const qNode = escapeCronShellArg(nodePath);
  const qServer = escapeCronShellArg(serverJs);
  return `${mm} ${hh} ${dom} ${month} ${dow} cd ${qRoot} && ${qNode} ${qServer} --run-job ${safeId} >/dev/null 2>&1 # ${marker}`;
}

function writeCrontabText(text) {
  return new Promise((resolve, reject) => {
    const child = spawn('crontab', ['-'], { stdio: ['pipe', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', (d) => {
      stderr += String(d);
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve();
      else reject(new Error(stderr.trim() || `crontab exited with code ${code}`));
    });
    child.stdin.end(text);
  });
}

export class TimedSellManager extends EventEmitter {
  constructor({
    configStore,
    steamClient,
    autoSeller,
    confirmationManager,
    runnerTokenStore = null,
    clusterCoordinator = null,
    onAutoShutdown,
  }) {
    super();
    this.configStore = configStore;
    this.steamClient = steamClient;
    this.autoSeller = autoSeller;
    this.confirmationManager = confirmationManager;
    this.runnerTokenStore = runnerTokenStore;
    this.clusterCoordinator = clusterCoordinator;
    this.onAutoShutdown = onAutoShutdown;

    this.activeRun = null;
    this._isShuttingDown = false;
    this.cancelRequested = false;
    this.ticker = null;
    this.lastTriggeredDateByJob = new Map(); // jobId -> sellDateKey (YYYY-M-D)
    this.pendingQueue = []; // [{ jobId, launchedForJob, skipWarmupWait }]
    this.taskSyncStatus = new Map(); // jobId -> { synced, taskName, warmupTime, error }
    this.platformInfo = null;

    if (this.autoSeller) {
      this.autoSeller.isExternalJobActive = () => Boolean(this.activeRun || this._isShuttingDown);
    }

    detectPlatformInfo()
      .then((info) => {
        this.platformInfo = info;
      })
      .catch(() => {});
  }

  getState() {
    const jobs = this.configStore.getTimedSells().map((j) => {
      let defaultTaskName = `SteamAutoSeller_Job_${String(j.id || '')}`;
      try {
        defaultTaskName = getWindowsTaskName(j.id);
      } catch {
        // Keep display-safe fallback if a legacy job ID is invalid
      }
      return {
        ...j,
        warmupTime: computeWarmupTime(j.sellTime, j.warmupMinutes),
        windowsTask: this.taskSyncStatus.get(j.id) || {
          synced: false,
          taskName: defaultTaskName,
          warmupTime: computeWarmupTime(j.sellTime, j.warmupMinutes),
          error: null,
        },
      };
    });

    return {
      platform: process.platform,
      isWindows: process.platform === 'win32',
      isLinux: process.platform === 'linux',
      platformInfo: this.platformInfo,
      jobs,
      activeRun: this.activeRun ? { ...this.activeRun } : null,
      queuedJobIds: this.pendingQueue.map((q) => q.jobId),
    };
  }

  _emitState() {
    this.emit('updated', this.getState());
  }

  _getLauncherCommand(jobId) {
    const safeId = assertValidJobId(jobId);
    const exePath = path.join(ROOT_DIR, 'SteamAutoSeller.exe');
    if (fs.existsSync(exePath)) {
      return `"${exePath}" --run-job ${safeId}`;
    }
    return `"${process.execPath}" "${path.join(ROOT_DIR, 'src', 'server.js')}" --run-job ${safeId}`;
  }

  /**
   * Register, update, or remove the OS auto-start task (Windows Task Scheduler or Linux systemd/cron).
   */
  async syncWindowsTask(job) {
    const safeId = assertValidJobId(job.id);
    const taskName = getWindowsTaskName(safeId);
    const warmupTime = computeWarmupTime(job.sellTime, job.warmupMinutes);

    if (!job.enabled || !job.autoStartWithWindowsTask) {
      await this.deleteWindowsTask(safeId);
      this.taskSyncStatus.set(safeId, {
        synced: false,
        taskName,
        warmupTime,
        error: null,
      });
      this._emitState();
      return this.taskSyncStatus.get(safeId);
    }

    if (process.platform === 'win32') {
      const cmd = this._getLauncherCommand(safeId);
      const args = buildWindowsSchtasksArgs({ ...job, id: safeId }, cmd);

      try {
        await execFileAsync('schtasks.exe', args, { timeout: 10000 });
        logger.success(
          'timed-sell',
          `Scheduled Windows auto-start task "${taskName}" for ${warmupTime} (${job.frequency}, sells at ${job.sellTime})`
        );
        this.taskSyncStatus.set(safeId, {
          synced: true,
          taskName,
          warmupTime,
          backend: 'windows_schtasks',
          error: null,
        });
      } catch (err) {
        const msg = err.stderr?.trim() || err.message;
        logger.warn('timed-sell', `Could not register Windows task "${taskName}": ${msg}`);
        this.taskSyncStatus.set(safeId, {
          synced: false,
          taskName,
          warmupTime,
          error: msg,
        });
      }

      this._emitState();
      return this.taskSyncStatus.get(safeId);
    }

    if (process.platform === 'linux') {
      const result = await this._syncLinuxTask({ ...job, id: safeId }, safeId, taskName, warmupTime);
      this.taskSyncStatus.set(safeId, result);
      this._emitState();
      return result;
    }

    this.taskSyncStatus.set(safeId, {
      synced: false,
      taskName,
      warmupTime,
      error: 'OS auto-start is supported on Windows and Linux',
    });
    this._emitState();
    return this.taskSyncStatus.get(safeId);
  }

  async _syncLinuxTask(job, safeId, taskName, warmupTime) {
    // 1. Prefer systemd --user timers on modern Linux desktops/servers
    try {
      const units = buildLinuxSystemdUnitFiles(job);
      const systemdDir = path.join(os.homedir(), '.config', 'systemd', 'user');
      fs.mkdirSync(systemdDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(systemdDir, units.serviceName), units.serviceContent, {
        encoding: 'utf8',
        mode: 0o600,
      });
      fs.writeFileSync(path.join(systemdDir, units.timerName), units.timerContent, {
        encoding: 'utf8',
        mode: 0o600,
      });
      await execFileAsync('systemctl', ['--user', 'daemon-reload'], { timeout: 10000 });
      await execFileAsync('systemctl', ['--user', 'enable', '--now', units.timerName], { timeout: 10000 });
      logger.success(
        'timed-sell',
        `Scheduled Linux systemd user timer "${units.timerName}" for ${warmupTime} (${job.frequency}, sells at ${job.sellTime})`
      );
      return {
        synced: true,
        taskName: units.timerName,
        warmupTime,
        backend: 'linux_systemd',
        error: null,
      };
    } catch {
      // Fall back to user crontab if systemd --user is unavailable (e.g. WSL / minimal distro)
    }

    try {
      const cronLine = buildLinuxCronLine(job);
      let existing = '';
      try {
        const res = await execFileAsync('crontab', ['-l'], { timeout: 8000 });
        existing = String(res.stdout || '');
      } catch {
        existing = '';
      }
      const markerRe = buildCronMarkerRegex(safeId);
      const lines = existing
        .split(/\r?\n/)
        .filter((l) => l.trim() && !markerRe.test(l));
      lines.push(cronLine);
      await writeCrontabText(`${lines.join('\n')}\n`);
      logger.success(
        'timed-sell',
        `Scheduled Linux cron job "${taskName}" for ${warmupTime} (${job.frequency}, sells at ${job.sellTime})`
      );
      return {
        synced: true,
        taskName,
        warmupTime,
        backend: 'linux_cron',
        error: null,
      };
    } catch (err) {
      const msg = err.stderr?.trim() || err.message;
      logger.warn('timed-sell', `Could not register Linux schedule "${taskName}": ${msg}`);
      return {
        synced: false,
        taskName,
        warmupTime,
        error: msg,
      };
    }
  }

  async deleteWindowsTask(jobId) {
    const safeId = assertValidJobId(jobId);
    const taskName = getWindowsTaskName(safeId);

    if (process.platform === 'win32') {
      try {
        await execFileAsync('schtasks.exe', ['/Delete', '/TN', taskName, '/F'], { timeout: 10000 });
        logger.info('timed-sell', `Removed Windows scheduled task "${taskName}".`);
      } catch {
        // Task may not exist yet — safe to ignore
      }
      this.taskSyncStatus.delete(safeId);
      return;
    }

    if (process.platform === 'linux') {
      const baseName = getLinuxUnitBaseName(safeId);
      const systemdDir = path.join(os.homedir(), '.config', 'systemd', 'user');
      try {
        await execFileAsync('systemctl', ['--user', 'disable', '--now', `${baseName}.timer`], {
          timeout: 8000,
        });
      } catch {}
      try {
        fs.rmSync(path.join(systemdDir, `${baseName}.timer`), { force: true });
        fs.rmSync(path.join(systemdDir, `${baseName}.service`), { force: true });
        await execFileAsync('systemctl', ['--user', 'daemon-reload'], { timeout: 8000 }).catch(() => {});
      } catch {}

      try {
        const res = await execFileAsync('crontab', ['-l'], { timeout: 8000 });
        const markerRe = buildCronMarkerRegex(safeId);
        const lines = String(res.stdout || '').split(/\r?\n/);
        const filtered = lines.filter((l) => !markerRe.test(l));
        if (filtered.length !== lines.length) {
          const clean = filtered.filter((l) => l.trim());
          await writeCrontabText(clean.length > 0 ? `${clean.join('\n')}\n` : '');
        }
      } catch {}
      this.taskSyncStatus.delete(safeId);
    }
  }

  async syncAllWindowsTasks() {
    for (const job of this.configStore.getTimedSells()) {
      try {
        await this.syncWindowsTask(job);
      } catch (err) {
        logger.warn('timed-sell', `Could not sync task for job "${job.id}": ${err.message}`);
      }
    }
  }

  startTicker() {
    this.stopTicker();
    this.ticker = setInterval(() => {
      this._checkInProcessSchedule();
    }, 20000);
  }

  stopTicker() {
    if (this.ticker) {
      clearInterval(this.ticker);
      this.ticker = null;
    }
  }

  _checkInProcessSchedule(now = new Date()) {
    if (this._isShuttingDown) return;
    const curHHMM = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;

    for (const job of this.configStore.getTimedSells()) {
      if (!job.enabled) continue;
      const warmupHHMM = computeWarmupTime(job.sellTime, job.warmupMinutes);
      const isWarmupMatch = curHHMM === warmupHHMM;
      const isSellMatch = curHHMM === job.sellTime;
      if (!isWarmupMatch && !isSellMatch) continue;

      const crossesMidnight = warmupCrossesMidnight(job.sellTime, job.warmupMinutes);
      const sellDate = new Date(now.getTime());
      if (isWarmupMatch && crossesMidnight) {
        sellDate.setDate(sellDate.getDate() + 1);
      }

      if (!matchesJobDay(job.frequency, sellDate)) continue;

      // Deduplicate per job per sell-date (YYYY-M-D), NEVER per minute — prevents 2x execution at warmup + sellTime!
      const sellDateKey = `${sellDate.getFullYear()}-${sellDate.getMonth() + 1}-${sellDate.getDate()}`;
      if (this.lastTriggeredDateByJob.get(job.id) === sellDateKey) continue;

      this.lastTriggeredDateByJob.set(job.id, sellDateKey);
      const skipWarmupWait = isSellMatch && !isWarmupMatch;

      if (this.activeRun || this.pendingQueue.length > 0) {
        if (!this.pendingQueue.some((q) => q.jobId === job.id) && this.activeRun?.jobId !== job.id) {
          this.pendingQueue.push({ jobId: job.id, launchedForJob: false, skipWarmupWait });
          logger.info(
            'timed-sell',
            `In-app schedule queued "${job.name}" (${curHHMM}) behind active job "${this.activeRun?.jobName || ''}".`
          );
          this._emitState();
        }
      } else {
        this.pendingQueue.push({ jobId: job.id, launchedForJob: false, skipWarmupWait });
      }
    }

    this._drainQueue();
  }

  _drainQueue() {
    if (this.activeRun || this._isShuttingDown || this.pendingQueue.length === 0) return;
    const next = this.pendingQueue.shift();
    if (!next) return;
    const job = this.configStore.getTimedSellById(next.jobId);
    if (!job || !job.enabled) {
      this._drainQueue();
      return;
    }
    logger.info('timed-sell', `In-app schedule matched "${job.name}" — starting job...`);
    this.executeJob(next.jobId, {
      launchedForJob: next.launchedForJob,
      skipWarmupWait: next.skipWarmupWait,
    }).catch((err) => {
      logger.error('timed-sell', `Timed job "${job.name}" failed: ${err.message}`);
    });
  }

  cancelActiveRun() {
    if (this.activeRun) {
      this.cancelRequested = true;
      this.autoSeller.stopSelling();
      logger.warn('timed-sell', `Cancellation requested for "${this.activeRun.jobName}".`);
    }
  }

  _isVaultLocked() {
    if (typeof this.configStore.isVaultUnlocked === 'function') {
      return !this.configStore.isVaultUnlocked();
    }
    return false;
  }

  async _loadScopedRunnerToken(jobId) {
    if (!this.runnerTokenStore || typeof this.runnerTokenStore.loadScopedToken !== 'function') {
      return null;
    }
    try {
      const tokenData = await Promise.resolve(this.runnerTokenStore.loadScopedToken(jobId));
      if (tokenData && typeof tokenData === 'object' && typeof tokenData.refreshToken === 'string' && tokenData.refreshToken) {
        return tokenData;
      }
    } catch (err) {
      logger.warn('timed-sell', `Could not load scoped runner token for job "${jobId}": ${err.message}`);
    }
    return null;
  }

  _resolveJobAccounts(job) {
    const config = this.configStore.getConfig();
    if (config.general.demoMode) {
      return [{ id: 'demo', label: 'Demo Account' }];
    }
    const all = this.configStore.getAllAccountsRaw();
    if (all.length === 0) {
      throw new Error('No Steam accounts configured. Add an account in Steam & .maFile Setup first.');
    }
    if (job.accountId === 'all') {
      return all;
    }
    if (job.accountId === 'active' || !job.accountId) {
      const active = this.configStore.getAccountRaw() || all[0];
      return [active];
    }
    const specific = all.find((a) => a.id === job.accountId);
    if (!specific) {
      throw new Error(`Target account "${job.accountId}" no longer exists.`);
    }
    return [specific];
  }

  async _waitWithCancel(ms, labelPrefix) {
    const endAt = Date.now() + ms;
    while (Date.now() < endAt) {
      if (this.cancelRequested) return false;
      const remSec = Math.max(0, Math.ceil((endAt - Date.now()) / 1000));
      const m = Math.floor(remSec / 60);
      const s = remSec % 60;
      if (this.activeRun) {
        this.activeRun.progressText = `${labelPrefix} (${m}m ${String(s).padStart(2, '0')}s remaining)`;
        this._emitState();
      }
      await sleep(Math.min(1000, endAt - Date.now()));
    }
    return !this.cancelRequested;
  }

  _triggerAutoShutdown(job, delayMs = 2500) {
    if (typeof this.onAutoShutdown !== 'function') return false;
    this._isShuttingDown = true;
    this.activeRun = {
      ...(this.activeRun || { jobId: job.id, jobName: job.name }),
      phase: 'shutting_down',
      progressText: 'Sell complete — turning server off...',
    };
    this._emitState();
    logger.info('timed-sell', `Job "${job.name}" complete — turning server off automatically.`);
    setTimeout(() => {
      this.onAutoShutdown(job);
    }, delayMs);
    return true;
  }

  /**
   * Execute a Timed Sell job:
   * 1. Check vault lock & optional scoped runner token (Mode 2a/2b)
   * 2. Connect target account(s) during warmup
   * 3. Wait until exact sellTime (unless skipWarmupWait), then re-read config
   * 4. Scan selected game plugin(s) and sell up to job.maxItems
   * 5. Run mobile confirmation check (with waitIfBusy: true) for safety-capped items
   * 6. Clean up one-shot tasks, restore account cleanly, or auto-shutdown if configured
   */
  async executeJob(jobId, { launchedForJob = false, skipWarmupWait = false, manual = false } = {}) {
    if (this._isShuttingDown) {
      throw new Error('Server is currently shutting down after a completed timed job.');
    }
    if (this.activeRun) {
      throw new Error(`Another timed job ("${this.activeRun.jobName}") is already running.`);
    }

    const job = this.configStore.getTimedSellById(jobId);
    if (!job) {
      throw new Error(`Timed sell job "${jobId}" not found.`);
    }

    const initialConfig = this.configStore.getConfig();
    const initialIsDemo = Boolean(initialConfig.general.demoMode);

    // Multi-Device LAN coordination: scheduled runs skip cleanly on Standby PCs so only the Primary runs it
    if (!manual && !initialIsDemo && this.clusterCoordinator && !this.clusterCoordinator.shouldRunAutomation()) {
      const cStatus = this.clusterCoordinator.getStatus();
      const skipMsg = `Skipped (Standby) — handled by Primary PC "${cStatus.leaderName}".`;
      logger.info('timed-sell', `Timed sell job "${job.name}": ${skipMsg}`);
      this.configStore.updateTimedSellRunState(job.id, {
        lastRunAt: new Date().toISOString(),
        lastRunStatus: 'skipped_standby',
        lastRunSummary: skipMsg,
      });
      this._emitState();
      const shouldShutdownOnSkip =
        job.shutdownMode === 'always' || (job.shutdownMode === 'auto_started_only' && launchedForJob);
      const willShutdown = shouldShutdownOnSkip ? this._triggerAutoShutdown(job, 2500) : false;
      return {
        jobId: job.id,
        totalProcessed: 0,
        totalErrors: 0,
        skippedStandby: true,
        summary: skipMsg,
        willShutdown,
      };
    }
    const wasConnectedBeforeJob = this.steamClient.isLoggedIn();
    const originalAccountId =
      this.steamClient.activeAccountId || this.configStore.getActiveAccountId?.() || null;

    this.cancelRequested = false;
    this.activeRun = {
      jobId: job.id,
      jobName: job.name,
      launchedForJob,
      phase: 'starting',
      startedAt: new Date().toISOString(),
      progressText: 'Initializing timed sell job...',
    };
    this._emitState();

    let totalProcessed = 0;
    let totalErrors = 0;
    const accountSummaries = [];
    let usedScopedRunner = false;
    let switchedAccount = false;
    let skippedVaultLocked = false;
    let willShutdown = false;

    try {
      let targetAccounts = [];
      let scopedCredentials = null;
      let onScopedRefreshTokenUpdated = null;

      if (!initialIsDemo && this._isVaultLocked()) {
        const scopedToken = await this._loadScopedRunnerToken(job.id);
        if (!scopedToken) {
          skippedVaultLocked = true;
          const skipMsg =
            'Master Vault is locked and no unattended runner token is configured for this job.';
          logger.warn('timed-sell', `Skipped timed sell job "${job.name}": ${skipMsg}`);
          this.configStore.updateTimedSellRunState(job.id, {
            lastRunAt: new Date().toISOString(),
            lastRunStatus: 'skipped_vault_locked',
            lastRunSummary: skipMsg,
          });
          const shouldShutdownOnSkip =
            job.shutdownMode === 'always' || (job.shutdownMode === 'auto_started_only' && launchedForJob);
          if (shouldShutdownOnSkip) {
            willShutdown = this._triggerAutoShutdown(job, 2500);
          }
          return {
            jobId: job.id,
            totalProcessed: 0,
            totalErrors: 0,
            skippedVaultLocked: true,
            summary: skipMsg,
            willShutdown,
          };
        }

        usedScopedRunner = true;
        const runnerMode =
          scopedToken.mode ||
          (job.unattendedMode === 'list_and_confirm' && scopedToken.identitySecret
            ? 'list_and_confirm'
            : scopedToken.identitySecret
            ? 'list_and_confirm'
            : 'list_only');

        scopedCredentials = {
          accountId: scopedToken.accountId || job.accountId || 'scoped',
          steamId: scopedToken.steamId || null,
          label: scopedToken.label || 'Scheduled Runner',
          username: scopedToken.username || '',
          refreshToken: scopedToken.refreshToken,
          identitySecret: runnerMode === 'list_and_confirm' ? scopedToken.identitySecret || '' : '',
          deviceId: scopedToken.deviceId || '',
          mode: runnerMode,
        };

        onScopedRefreshTokenUpdated = async (newRefreshToken) => {
          if (typeof this.runnerTokenStore?.saveScopedToken === 'function') {
            await Promise.resolve(
              this.runnerTokenStore.saveScopedToken(job.id, {
                ...scopedToken,
                refreshToken: newRefreshToken,
              })
            );
          }
        };

        targetAccounts = [
          {
            id: scopedCredentials.accountId,
            label: scopedCredentials.label,
            identitySecret: scopedCredentials.identitySecret,
            _scoped: true,
          },
        ];
        logger.info(
          'timed-sell',
          `Running job "${job.name}" with scoped unattended runner (${runnerMode}) while Master Vault stays locked.`
        );
      } else {
        targetAccounts = this._resolveJobAccounts(job);
      }

      const pluginIds = job.pluginId && job.pluginId !== 'all' ? [job.pluginId] : null;

      // Connect first account early during warmup so session is ready right on time
      if (!initialIsDemo && targetAccounts.length > 0) {
        this.activeRun.phase = 'connecting';
        this.activeRun.progressText = `Warming up connection for ${targetAccounts[0].label}...`;
        this._emitState();
        if (usedScopedRunner) {
          this.confirmationManager.resetState?.();
          await this.steamClient.connectAndWait({
            accountId: targetAccounts[0].id,
            timeoutMs: 35000,
            scopedCredentials,
            onScopedRefreshTokenUpdated,
          });
        } else {
          if (targetAccounts[0].id !== this.steamClient.activeAccountId) {
            switchedAccount = true;
            this.confirmationManager.resetState?.();
            this.autoSeller.clearCachedViews?.();
          }
          await this.steamClient.connectAndWait({ accountId: targetAccounts[0].id, timeoutMs: 35000 });
        }
      }

      // If started early (e.g. 10:55 for 11:00), wait cleanly until exact sellTime
      if (!skipWarmupWait) {
        const waitMs = computeWarmupWaitMs(job.sellTime, job.warmupMinutes);
        if (waitMs > 0) {
          this.activeRun.phase = 'warmup';
          logger.info(
            'timed-sell',
            `Job "${job.name}" warmed up — waiting until ${job.sellTime} (${Math.round(waitMs / 1000)}s)...`
          );
          const ok = await this._waitWithCancel(waitMs, `Waiting for ${job.sellTime}`);
          if (!ok) {
            throw new Error('Cancelled during warmup wait');
          }
        }
      }

      // Re-read config AFTER warmup so mid-warmup changes (e.g. toggling dryRun) take effect!
      const liveConfig = this.configStore.getConfig();
      const isDemo = Boolean(liveConfig.general.demoMode);
      const isDryRun = Boolean(liveConfig.general.dryRun);

      // Run across each target account
      let remainingQuota = Number(job.maxItems || 100);
      for (let i = 0; i < targetAccounts.length; i++) {
        if (this.cancelRequested || remainingQuota <= 0) break;
        const acc = targetAccounts[i];

        try {
          if (!isDemo) {
            this.activeRun.phase = 'connecting';
            this.activeRun.progressText = `Connecting ${acc.label} (${i + 1}/${targetAccounts.length})...`;
            this._emitState();
            if (usedScopedRunner) {
              if (!this.steamClient.isLoggedIn()) {
                await this.steamClient.connectAndWait({
                  accountId: acc.id,
                  timeoutMs: 35000,
                  scopedCredentials,
                  onScopedRefreshTokenUpdated,
                });
              }
            } else {
              if (acc.id !== this.steamClient.activeAccountId) {
                switchedAccount = true;
                this.confirmationManager.resetState?.();
                this.autoSeller.clearCachedViews?.();
              }
              await this.steamClient.connectAndWait({ accountId: acc.id, timeoutMs: 35000 });
            }
          }

          this.activeRun.phase = 'scanning';
          let toSell = [];

          if (job.mode === 'specific_item') {
            this.activeRun.progressText = `Finding "${job.targetItemName}" for ${acc.label}...`;
            this._emitState();
            toSell = await this.autoSeller.prepareSpecificItemListings({
              pluginId: job.pluginId,
              targetItemName: job.targetItemName,
              pricingMode: job.pricingMode,
              fixedPriceUsd: job.fixedPriceUsd,
              keepAtLeast: job.keepAtLeast,
            });
            if (toSell.length === 0) {
              accountSummaries.push(`${acc.label}: 0 "${job.targetItemName}" available`);
              continue;
            }
          } else {
            this.activeRun.progressText = `Scanning ${
              job.pluginId === 'all' ? 'all enabled games' : job.pluginId
            } for ${acc.label}...`;
            this._emitState();

            const scan = await this.autoSeller.scanInventory(pluginIds);
            if (scan.matched.length === 0) {
              accountSummaries.push(`${acc.label}: 0 matched`);
              continue;
            }
            toSell = scan.matched;
          }

          const totalAvailableUnits = toSell.reduce(
            (sum, s) => sum + Math.max(1, Number(s.sellableAmount ?? s.amount ?? 1)),
            0
          );
          const plannedUnits = Math.min(remainingQuota, totalAvailableUnits);

          this.activeRun.phase = 'selling';
          this.activeRun.progressText = `Selling up to ${plannedUnits.toLocaleString()} ${
            job.mode === 'specific_item' ? `"${job.targetItemName}"` : 'item(s)'
          } on ${acc.label}...`;
          this._emitState();

          const sellResult = await this.autoSeller.sellItems(toSell, {
            maxItemsOverride: remainingQuota,
          });
          totalProcessed += sellResult.processedCount;
          const batchFailures = Array.isArray(sellResult.errors)
            ? sellResult.errors
            : (sellResult.results || []).filter((r) => r.status === 'error');
          if (batchFailures.length > 0) {
            totalErrors += batchFailures.length;
            const uniqueReasons = Array.from(
              new Set(batchFailures.map((f) => f.error || 'Unknown error').filter(Boolean))
            ).slice(0, 3);
            accountSummaries.push(
              `${acc.label}: ${sellResult.processedCount} listed, ${batchFailures.length} failed (${uniqueReasons.join('; ')})`
            );
          } else {
            accountSummaries.push(`${acc.label}: ${sellResult.processedCount} processed`);
          }
          remainingQuota = Math.max(0, remainingQuota - sellResult.processedCount);

          // If a specific-item live sell sold every copy (keepAtLeast === 0), prune ALL sold-out unique items across all games!
          if (
            job.mode === 'specific_item' &&
            !isDryRun &&
            !isDemo &&
            Number(job.keepAtLeast || 0) === 0 &&
            sellResult.processedCount >= totalAvailableUnits &&
            toSell.length > 0
          ) {
            const prunedKeys = new Set();
            for (const soldItem of toSell) {
              const uniqueKey = `${soldItem.appId}:${soldItem.marketHashName}`;
              if (prunedKeys.has(uniqueKey)) continue;
              prunedKeys.add(uniqueKey);
              this.autoSeller.pricingEngine.deleteItem(soldItem.appId, soldItem.marketHashName, acc.id);
            }
          }

          // Allow mobile confirmations to settle and run a guaranteed fresh confirmation pass (waitIfBusy: true)
          if (!isDryRun && !isDemo && acc.identitySecret && sellResult.processedCount > 0) {
            const confWaitSec = Math.max(0, Number(job.waitConfirmSeconds ?? 15));
            if (confWaitSec > 0) {
              this.activeRun.phase = 'confirming';
              await this._waitWithCancel(confWaitSec * 1000, `Confirming listings on ${acc.label}`);
            }
            if (!this.cancelRequested) {
              await this.confirmationManager.checkAndProcess({ waitIfBusy: true }).catch((e) => {
                logger.warn('timed-sell', `Confirmation pass warning on ${acc.label}: ${e.message}`);
              });
            }
          }
        } catch (accErr) {
          totalErrors += 1;
          accountSummaries.push(`${acc.label}: ERROR (${accErr.message})`);
          logger.error('timed-sell', `Account "${acc.label}" error in job "${job.name}": ${accErr.message}`);
        }
      }

      const summaryText =
        `${isDryRun ? '[DRY-RUN] ' : ''}${totalProcessed} item(s) processed` +
        (accountSummaries.length > 0 ? ` (${accountSummaries.join(' | ')})` : '');

      this.configStore.updateTimedSellRunState(job.id, {
        lastRunAt: new Date().toISOString(),
        lastRunStatus: this.cancelRequested ? 'cancelled' : totalErrors > 0 ? 'partial_error' : 'completed',
        lastRunSummary: summaryText,
        enabled: job.frequency === 'once' ? false : job.enabled,
      });

      logger.success('timed-sell', `Timed sell job "${job.name}" finished: ${summaryText}`);

      const shouldShutdown =
        !this.cancelRequested &&
        (job.shutdownMode === 'always' || (job.shutdownMode === 'auto_started_only' && launchedForJob));

      if (shouldShutdown) {
        willShutdown = this._triggerAutoShutdown(job, 2500);
      }

      return {
        jobId: job.id,
        totalProcessed,
        totalErrors,
        summary: summaryText,
        willShutdown,
      };
    } catch (err) {
      this.configStore.updateTimedSellRunState(job.id, {
        lastRunAt: new Date().toISOString(),
        lastRunStatus: this.cancelRequested ? 'cancelled' : 'error',
        lastRunSummary: err.message,
        enabled: job.frequency === 'once' ? false : job.enabled,
      });
      logger.error('timed-sell', `Job "${job.name}" failed: ${err.message}`);

      // Even if a scheduled auto-started job fails, still turn the server back off cleanly if configured
      const shouldShutdownOnFail =
        !this.cancelRequested &&
        (job.shutdownMode === 'always' || (job.shutdownMode === 'auto_started_only' && launchedForJob));
      if (shouldShutdownOnFail) {
        willShutdown = this._triggerAutoShutdown(job, 3000);
      }

      throw err;
    } finally {
      // Clean up one-shot OS tasks in finally so failed once jobs never linger/repeat
      if (job.frequency === 'once' && !skippedVaultLocked) {
        await this.deleteWindowsTask(job.id).catch(() => {});
      }

      if (!willShutdown) {
        // Restore original account & clean up scoped/switched sessions
        if (usedScopedRunner) {
          this.confirmationManager.stopPolling?.();
          this.confirmationManager.resetState?.();
          this.steamClient.disconnect();
          this.autoSeller.clearCachedViews?.();
        } else if (!initialIsDemo && (switchedAccount || (originalAccountId && originalAccountId !== this.configStore.getActiveAccountId?.()))) {
          this.confirmationManager.stopPolling?.();
          this.confirmationManager.resetState?.();
          this.steamClient.disconnect();
          this.autoSeller.clearCachedViews?.();
          if (originalAccountId && !this._isVaultLocked()) {
            try {
              this.configStore.setActiveAccount(originalAccountId);
              if (wasConnectedBeforeJob) {
                this.steamClient.connect({ accountId: originalAccountId }).catch((reErr) => {
                  logger.warn('timed-sell', `Could not reconnect previous account: ${reErr.message}`);
                });
              }
            } catch {
              // Ignore if original account was deleted
            }
          }
        }

        this.activeRun = null;
        this.cancelRequested = false;
        this._emitState();

        // Drain next queued timed sell job if any were waiting
        if (this.pendingQueue.length > 0) {
          setImmediate(() => this._drainQueue());
        }
      } else {
        // Keep activeRun in 'shutting_down' state & _isShuttingDown = true until process exits!
        this.cancelRequested = false;
        this._emitState();
      }
    }
  }
}
