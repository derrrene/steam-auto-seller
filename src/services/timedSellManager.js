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

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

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
 * If sellTime is already reached (or passed within 2 minutes), returns 0 so selling begins immediately.
 */
export function computeWarmupWaitMs(sellTime = '11:00', warmupMinutes = 5, now = new Date()) {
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

  const maxWarmupMs = Math.max(1, Number(warmupMinutes) || 5) * 60 * 1000 + 90 * 1000;
  if (diffMs > 0 && diffMs <= maxWarmupMs) {
    return diffMs;
  }
  return 0;
}

/**
 * Check whether today's weekday matches a job's frequency.
 */
export function matchesJobDay(frequency, date = new Date()) {
  const day = date.getDay(); // 0 = Sun, 6 = Sat
  if (frequency === 'weekdays') return day >= 1 && day <= 5;
  if (frequency === 'weekends') return day === 0 || day === 6;
  return true; // 'daily' | 'once'
}

export function getWindowsTaskName(jobId) {
  const safe = String(jobId || '').replace(/[^a-zA-Z0-9_-]/g, '');
  return `SteamAutoSeller_Job_${safe}`;
}

/**
 * Build safe schtasks.exe arguments for registering a Timed Sell job on Windows.
 */
export function buildWindowsSchtasksArgs(job, commandString) {
  const taskName = getWindowsTaskName(job.id);
  const startTime = computeWarmupTime(job.sellTime, job.warmupMinutes);

  const args = ['/Create', '/TN', taskName, '/TR', commandString, '/ST', startTime, '/F'];
  if (job.frequency === 'weekdays') {
    args.push('/SC', 'WEEKLY', '/D', 'MON,TUE,WED,THU,FRI');
  } else if (job.frequency === 'weekends') {
    args.push('/SC', 'WEEKLY', '/D', 'SAT,SUN');
  } else if (job.frequency === 'once') {
    args.push('/SC', 'ONCE');
  } else {
    args.push('/SC', 'DAILY');
  }
  return args;
}

export class TimedSellManager extends EventEmitter {
  constructor({ configStore, steamClient, autoSeller, confirmationManager, onAutoShutdown }) {
    super();
    this.configStore = configStore;
    this.steamClient = steamClient;
    this.autoSeller = autoSeller;
    this.confirmationManager = confirmationManager;
    this.onAutoShutdown = onAutoShutdown;

    this.activeRun = null;
    this.cancelRequested = false;
    this.ticker = null;
    this.lastTriggeredMinuteByJob = new Map();
    this.taskSyncStatus = new Map(); // jobId -> { synced, taskName, warmupTime, error }
  }

  getState() {
    const jobs = this.configStore.getTimedSells().map((j) => ({
      ...j,
      warmupTime: computeWarmupTime(j.sellTime, j.warmupMinutes),
      windowsTask: this.taskSyncStatus.get(j.id) || {
        synced: false,
        taskName: getWindowsTaskName(j.id),
        warmupTime: computeWarmupTime(j.sellTime, j.warmupMinutes),
        error: null,
      },
    }));

    return {
      isWindows: process.platform === 'win32',
      jobs,
      activeRun: this.activeRun ? { ...this.activeRun } : null,
    };
  }

  _emitState() {
    this.emit('updated', this.getState());
  }

  _getLauncherCommand(jobId) {
    const exePath = path.join(ROOT_DIR, 'SteamAutoSeller.exe');
    if (fs.existsSync(exePath)) {
      return `"${exePath}" --run-job ${jobId}`;
    }
    return `"${process.execPath}" "${path.join(ROOT_DIR, 'src', 'server.js')}" --run-job ${jobId}`;
  }

  /**
   * Register, update, or remove the Windows Scheduled Task for a timed sell job.
   */
  async syncWindowsTask(job) {
    const taskName = getWindowsTaskName(job.id);
    const warmupTime = computeWarmupTime(job.sellTime, job.warmupMinutes);

    if (process.platform !== 'win32') {
      this.taskSyncStatus.set(job.id, {
        synced: false,
        taskName,
        warmupTime,
        error: 'Windows Task Scheduler is only available on Windows',
      });
      return this.taskSyncStatus.get(job.id);
    }

    if (!job.enabled || !job.autoStartWithWindowsTask) {
      await this.deleteWindowsTask(job.id);
      this.taskSyncStatus.set(job.id, {
        synced: false,
        taskName,
        warmupTime,
        error: null,
      });
      return this.taskSyncStatus.get(job.id);
    }

    const cmd = this._getLauncherCommand(job.id);
    const args = buildWindowsSchtasksArgs(job, cmd);

    try {
      await execFileAsync('schtasks.exe', args, { timeout: 10000 });
      logger.success(
        'timed-sell',
        `Scheduled Windows auto-start task "${taskName}" for ${warmupTime} (${job.frequency}, sells at ${job.sellTime})`
      );
      this.taskSyncStatus.set(job.id, {
        synced: true,
        taskName,
        warmupTime,
        error: null,
      });
    } catch (err) {
      const msg = err.stderr?.trim() || err.message;
      logger.warn('timed-sell', `Could not register Windows task "${taskName}": ${msg}`);
      this.taskSyncStatus.set(job.id, {
        synced: false,
        taskName,
        warmupTime,
        error: msg,
      });
    }

    this._emitState();
    return this.taskSyncStatus.get(job.id);
  }

  async deleteWindowsTask(jobId) {
    if (process.platform !== 'win32') return;
    const taskName = getWindowsTaskName(jobId);
    try {
      await execFileAsync('schtasks.exe', ['/Delete', '/TN', taskName, '/F'], { timeout: 10000 });
      logger.info('timed-sell', `Removed Windows scheduled task "${taskName}".`);
    } catch {
      // Task may not exist yet — safe to ignore
    }
    this.taskSyncStatus.delete(jobId);
  }

  async syncAllWindowsTasks() {
    for (const job of this.configStore.getTimedSells()) {
      await this.syncWindowsTask(job);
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

  _checkInProcessSchedule() {
    if (this.activeRun) return;
    const now = new Date();
    const curHHMM = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    const todayKey = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}-${curHHMM}`;

    for (const job of this.configStore.getTimedSells()) {
      if (!job.enabled) continue;
      if (!matchesJobDay(job.frequency, now)) continue;
      const warmupHHMM = computeWarmupTime(job.sellTime, job.warmupMinutes);
      if (curHHMM !== warmupHHMM && curHHMM !== job.sellTime) continue;
      if (this.lastTriggeredMinuteByJob.get(job.id) === todayKey) continue;

      this.lastTriggeredMinuteByJob.set(job.id, todayKey);
      logger.info('timed-sell', `In-app schedule matched "${job.name}" (${curHHMM}) — starting job...`);
      this.executeJob(job.id, { launchedForJob: false, skipWarmupWait: curHHMM === job.sellTime }).catch((err) => {
        logger.error('timed-sell', `Timed job "${job.name}" failed: ${err.message}`);
      });
      break;
    }
  }

  cancelActiveRun() {
    if (this.activeRun) {
      this.cancelRequested = true;
      this.autoSeller.stopSelling();
      logger.warn('timed-sell', `Cancellation requested for "${this.activeRun.jobName}".`);
    }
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

  /**
   * Execute a Timed Sell job:
   * 1. Connect target account(s) during warmup
   * 2. Wait until exact sellTime (unless skipWarmupWait)
   * 3. Scan selected game plugin(s) and sell up to job.maxItems
   * 4. Run mobile confirmation check for safety-capped items
   * 5. Auto-shutdown server if configured
   */
  async executeJob(jobId, { launchedForJob = false, skipWarmupWait = false } = {}) {
    if (this.activeRun) {
      throw new Error(`Another timed job ("${this.activeRun.jobName}") is already running.`);
    }

    const job = this.configStore.getTimedSellById(jobId);
    if (!job) {
      throw new Error(`Timed sell job "${jobId}" not found.`);
    }

    const config = this.configStore.getConfig();
    const isDemo = Boolean(config.general.demoMode);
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
    const originalAccountId = this.configStore.getActiveAccountId();

    try {
      const targetAccounts = this._resolveJobAccounts(job);
      const pluginIds = job.pluginId && job.pluginId !== 'all' ? [job.pluginId] : null;

      // Connect first account early during warmup so session is ready right on time
      if (!isDemo && targetAccounts.length > 0) {
        this.activeRun.phase = 'connecting';
        this.activeRun.progressText = `Warming up connection for ${targetAccounts[0].label}...`;
        this._emitState();
        await this.steamClient.connectAndWait({ accountId: targetAccounts[0].id, timeoutMs: 35000 });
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
            await this.steamClient.connectAndWait({ accountId: acc.id, timeoutMs: 35000 });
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
          remainingQuota = Math.max(0, remainingQuota - sellResult.processedCount);
          accountSummaries.push(`${acc.label}: ${sellResult.processedCount} processed`);

          // If a specific-item live sell sold every copy (keepAtLeast === 0), prune its saved price cache
          if (
            job.mode === 'specific_item' &&
            !config.general.dryRun &&
            !isDemo &&
            Number(job.keepAtLeast || 0) === 0 &&
            sellResult.processedCount >= totalAvailableUnits &&
            toSell[0]
          ) {
            this.autoSeller.pricingEngine.deleteItem(toSell[0].appId, toSell[0].marketHashName, acc.id);
          }

          // Allow mobile confirmations to settle and run confirmation pass
          if (!config.general.dryRun && !isDemo && acc.identitySecret && sellResult.processedCount > 0) {
            const confWaitSec = Math.max(0, Number(job.waitConfirmSeconds ?? 15));
            if (confWaitSec > 0) {
              this.activeRun.phase = 'confirming';
              await this._waitWithCancel(confWaitSec * 1000, `Confirming listings on ${acc.label}`);
            }
            if (!this.cancelRequested) {
              await this.confirmationManager.checkAndProcess().catch((e) => {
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
        `${config.general.dryRun ? '[DRY-RUN] ' : ''}${totalProcessed} item(s) processed` +
        (accountSummaries.length > 0 ? ` (${accountSummaries.join(' | ')})` : '');

      this.configStore.updateTimedSellRunState(job.id, {
        lastRunAt: new Date().toISOString(),
        lastRunStatus: this.cancelRequested ? 'cancelled' : totalErrors > 0 ? 'partial_error' : 'completed',
        lastRunSummary: summaryText,
        enabled: job.frequency === 'once' ? false : job.enabled,
      });

      if (job.frequency === 'once') {
        await this.deleteWindowsTask(job.id);
      }

      logger.success('timed-sell', `Timed sell job "${job.name}" finished: ${summaryText}`);

      // Restore original active account if we're staying running
      const shouldShutdown =
        !this.cancelRequested &&
        (job.shutdownMode === 'always' || (job.shutdownMode === 'auto_started_only' && launchedForJob));

      if (!shouldShutdown && !isDemo && originalAccountId && originalAccountId !== this.configStore.getActiveAccountId()) {
        try {
          this.configStore.setActiveAccount(originalAccountId);
        } catch {
          // Ignore if deleted
        }
      }

      if (shouldShutdown && typeof this.onAutoShutdown === 'function') {
        this.activeRun.phase = 'shutting_down';
        this.activeRun.progressText = 'Sell complete — turning server off...';
        this._emitState();
        logger.info('timed-sell', `Job "${job.name}" complete — turning server off automatically.`);
        setTimeout(() => {
          this.onAutoShutdown(job);
        }, 2500);
      }

      return {
        jobId: job.id,
        totalProcessed,
        totalErrors,
        summary: summaryText,
        willShutdown: shouldShutdown,
      };
    } catch (err) {
      this.configStore.updateTimedSellRunState(job.id, {
        lastRunAt: new Date().toISOString(),
        lastRunStatus: this.cancelRequested ? 'cancelled' : 'error',
        lastRunSummary: err.message,
      });
      logger.error('timed-sell', `Job "${job.name}" failed: ${err.message}`);

      // Even if a scheduled auto-started job fails, still turn the server back off cleanly if configured
      const shouldShutdownOnFail =
        !this.cancelRequested &&
        (job.shutdownMode === 'always' || (job.shutdownMode === 'auto_started_only' && launchedForJob));
      if (shouldShutdownOnFail && typeof this.onAutoShutdown === 'function') {
        setTimeout(() => {
          this.onAutoShutdown(job);
        }, 3000);
      }

      throw err;
    } finally {
      this.activeRun = null;
      this.cancelRequested = false;
      this._emitState();
    }
  }
}
