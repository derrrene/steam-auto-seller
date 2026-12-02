const state = {
  csrfToken: null,
  vault: null,
  locked: false,
  authRequired: false,
  runnerTokenSupport: null,
  emergencyUnlinkAccounts: [],
  sda: null,
  sdaRevocationCode: null,
  sdaConfirmedRevCode: '',
  sdaTotpCache: {},
  sdaLoginApprovals: null,
  config: null,
  currencies: [],
  account: null,
  accounts: { activeAccountId: null, accounts: [] },
  editingAccountId: null, // null = active account, '__new__' = adding a brand-new account
  steam: null,
  seller: null,
  confirmations: null,
  plugins: [],
  lastScan: null,
  inventory: null,
  history: null,
  timedSells: { isWindows: true, jobs: [], activeRun: null },
  cluster: null,
  update: null,
  updateDismissed: false,
  selectedAssetIds: new Set(),
  selectedInvKeys: new Set(),
  directSellDraft: [],
  timedGameItems: {},
  timedGameItemsLoading: new Set(),
  timedFormInitialized: false,
  chartItem: null,
  chartData: null,
  chartTimeframe: '30d',
  chartRequestId: 0,
  stepUpAction: null,
};

let eventSource = null;
let totpIntervalId = null;
let vaultThrottleTimerId = null;
let sdaRevealTimerId = null;
let priceProgressHideTimer = null;
let isShuttingDown = false;
let lastEditingAccountId = undefined;
let vaultLockEpoch = 0;
let osUnlockPromptedEpoch = -1;
let vaultPassphraseExpanded = false;
let pendingVault2faUri = '';
let pendingVault2faSecret = '';
let pendingTransferExport = null;
let pendingClusterPairKey = '';

function getCurrencyInputSpec() {
  const cur = getActiveCurrency();
  const decimals = Number.isInteger(cur.decimals) ? cur.decimals : 2;
  if (decimals === 0) {
    return { decimals: 0, min: 3, step: 1, capMin: 1, capStep: 10 };
  }
  const unit = Math.pow(10, -decimals);
  return {
    decimals,
    min: Number((3 * unit).toFixed(decimals)),
    step: Number(unit.toFixed(decimals)),
    capMin: Number(unit.toFixed(decimals)),
    capStep: Number((5 * unit).toFixed(decimals)),
  };
}

function estimateSellerReceivesUsd(buyerUsd, publisherFeeRate = 0.10) {
  const cur = getActiveCurrency();
  const decimals = Number.isInteger(cur.decimals) ? cur.decimals : 2;
  const factor = Math.pow(10, decimals);
  const buyerMinor = Math.max(3, Math.round(Number(buyerUsd || 0) * factor));
  const approx = Math.max(1, Math.floor(buyerMinor / (1.05 + publisherFeeRate)) + 4);
  for (let s = Math.min(buyerMinor - 2, approx); s >= 1; s--) {
    const steamFee = Math.max(1, Math.floor(s * 0.05));
    const pubFee = Math.max(1, Math.floor(s * publisherFeeRate));
    if (s + steamFee + pubFee <= buyerMinor) {
      return s / factor;
    }
  }
  return 1 / factor;
}

// --- Helpers ---
function getCsrfToken() {
  const match = document.cookie.match(/(?:^|;\s*)sas_csrf=([a-f0-9]+)/i);
  if (match && match[1]) {
    state.csrfToken = match[1];
    return match[1];
  }
  return state.csrfToken || '';
}

async function api(url, options = {}, _retriedCsrf = false) {
  const method = String(options.method || 'GET').toUpperCase();
  const headers = {
    'Content-Type': 'application/json',
    ...(options.headers || {}),
  };
  if (method !== 'GET' && method !== 'HEAD') {
    const token = getCsrfToken();
    if (token) headers['X-CSRF-Token'] = token;
  }

  const res = await fetch(url, {
    credentials: 'same-origin',
    ...options,
    headers,
  });
  const data = await res.json().catch(() => ({}));
  if (data.csrfToken) {
    state.csrfToken = data.csrfToken;
  }

  // Retry once on 403 CSRF mismatch by refreshing token from /api/vault/status
  if (res.status === 403 && !_retriedCsrf && method !== 'GET' && method !== 'HEAD') {
    try {
      const stRes = await fetch('/api/vault/status', { credentials: 'same-origin' });
      const stData = await stRes.json().catch(() => ({}));
      if (stData.csrfToken) {
        state.csrfToken = stData.csrfToken;
        return api(url, options, true);
      }
    } catch {
      // fall through to error
    }
  }

  if (res.status === 423) {
    state.locked = true;
    if (data.vault) state.vault = data.vault;
    renderVaultOverlay();
    const err = new Error(data.error || 'Vault is locked. Unlock it to continue.');
    err.status = 423;
    err.data = data;
    throw err;
  }

  if (res.status === 401) {
    state.locked = true;
    state.authRequired = true;
    if (data.vault) state.vault = data.vault;
    renderVaultOverlay();
    const err = new Error(data.error || 'Session expired. Please unlock the vault.');
    err.status = 401;
    err.data = data;
    throw err;
  }

  if (!res.ok || data.ok === false) {
    const err = new Error(data.error || `Request failed (${res.status})`);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function toast(message, type = 'info') {
  const container = document.getElementById('toastContainer');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  el.title = 'Click to dismiss';
  el.style.cursor = 'pointer';
  el.addEventListener('click', () => el.remove());
  container.appendChild(el);
  const durationMs = type === 'error' ? 9500 : 4500;
  setTimeout(() => el.remove(), durationMs);
}

function extractSellErrors(sellResult) {
  if (!sellResult) return [];
  if (Array.isArray(sellResult.errors) && sellResult.errors.length > 0) {
    return sellResult.errors.map((e) => ({
      itemName: e.itemName || e.marketHashName || e.name || 'Item',
      error: e.error || 'Unknown Steam error',
    }));
  }
  const results = Array.isArray(sellResult.results) ? sellResult.results : [];
  return results
    .filter((r) => r && r.status === 'error')
    .map((r) => ({
      itemName: r.marketHashName || r.name || 'Item',
      error: r.error || 'Unknown Steam error',
    }));
}

function clearSellErrorBanner(elementId) {
  const el = document.getElementById(elementId);
  if (!el) return;
  el.innerHTML = '';
  el.classList.add('hidden');
}

function showSellErrorBanner(elementId, { title = 'Could not sell item(s)', errors = [] } = {}) {
  const el = document.getElementById(elementId);
  if (!el) return;
  const list = Array.isArray(errors) ? errors : [];
  if (list.length === 0) {
    clearSellErrorBanner(elementId);
    return;
  }

  // Group identical error reasons if many items failed for the same reason
  const shown = list.slice(0, 8);
  const extraCount = list.length - shown.length;
  const itemsHtml = shown
    .map(
      (e) =>
        `<li><strong>${esc(e.itemName || 'Item')}:</strong> ${esc(e.error || 'Unknown error')}</li>`
    )
    .join('');

  el.innerHTML = `
    <div class="sell-error-header">
      <span>${esc(title)}</span>
      <button type="button" class="btn secondary btn-sm btn-dismiss-sell-err" style="padding:2px 8px; font-size:11px">Dismiss</button>
    </div>
    <ul class="sell-error-list">
      ${itemsHtml}
      ${extraCount > 0 ? `<li class="muted">...and ${extraCount} more failure(s) (see History &amp; Activity Feed for full list).</li>` : ''}
    </ul>
  `;
  el.classList.remove('hidden');
  el.querySelector('.btn-dismiss-sell-err')?.addEventListener('click', () => clearSellErrorBanner(elementId));
}

function esc(str) {
  return String(str ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function safeColor(color, fallback = '#94a3b8') {
  if (typeof color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(color.trim())) {
    return color.trim();
  }
  return fallback;
}

function safeHttpsUrl(url) {
  if (typeof url !== 'string') return '';
  const trimmed = url.trim();
  return /^https:\/\/[^\s"'<>]+$/i.test(trimmed) ? trimmed : '';
}

function getActiveCurrency() {
  const g = state.config?.general || {};
  return {
    id: g.currency || 1,
    code: g.currencyCode || 'USD',
    symbol: g.currencySymbol || '$',
    decimals: g.currencyDecimals ?? 2,
    suffix: Boolean(g.currencySuffix),
  };
}

function formatUsd(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  const cur = getActiveCurrency();
  const val = Number(n).toFixed(cur.decimals);
  return cur.suffix ? `${val}${cur.symbol}` : `${cur.symbol}${val}`;
}

function buildSparklineSvg(points) {
  if (!Array.isArray(points) || points.length < 2) {
    return '<span class="muted">No history</span>';
  }
  const w = 96;
  const h = 26;
  const min = Math.min(...points);
  const max = Math.max(...points);
  const range = max - min || 0.01;
  const coords = points
    .map((p, i) => {
      const x = (i / (points.length - 1)) * w;
      const y = h - 3 - ((p - min) / range) * (h - 6);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
  return `
    <svg width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" style="display:block">
      <polyline fill="none" stroke="#66c0f4" stroke-width="1.8" points="${coords}" />
    </svg>
    <div class="price-sub">min ${formatUsd(min)} · max ${formatUsd(max)}</div>
  `;
}

// --- Navigation ---
let activeTab = 'overview';
document.querySelectorAll('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    activeTab = btn.dataset.tab;
    document.querySelectorAll('.nav-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(`tab-${btn.dataset.tab}`)?.classList.add('active');

    // Auto-load inventory when opening Inventory & Charts if ready and empty
    if (
      activeTab === 'inventory' &&
      !state.inventory &&
      (state.steam?.status === 'connected' || state.config?.general?.demoMode)
    ) {
      triggerLoadInventory(true);
    }
    if (activeTab === 'timed') {
      populateTimedItemDropdown({ preserveValue: true, fetchIfMissing: true });
    }
    if (activeTab === 'authenticator') {
      renderAuthenticatorTab();
      pollAllSdaTotpCodes();
    }
  });
});

// --- Rendering ---
function renderTopAndSidebar() {
  const cfg = state.config;
  const steam = state.steam;
  const seller = state.seller;
  if (!cfg || !steam) return;

  // Dry run chip
  const dryRun = Boolean(cfg.general.dryRun);
  const toggleDryRun = document.getElementById('toggleDryRun');
  const dryRunChip = document.getElementById('dryRunChip');
  const dryRunLabel = document.getElementById('dryRunLabel');
  toggleDryRun.checked = dryRun;
  dryRunChip.classList.toggle('live-danger', !dryRun);
  dryRunLabel.textContent = dryRun
    ? 'DRY-RUN MODE (Preview Only)'
    : 'LIVE SELLING MODE (Real Market Listings)';

  // Optional Rule-Based Auto-Sell chip & banners
  const autoSellOn = cfg.general.autoSellEnabled !== false;
  const toggleAutoSell = document.getElementById('toggleAutoSell');
  const autoSellChip = document.getElementById('autoSellChip');
  const autoSellLabel = document.getElementById('autoSellLabel');
  if (toggleAutoSell) toggleAutoSell.checked = autoSellOn;
  if (autoSellChip) autoSellChip.classList.toggle('off', !autoSellOn);
  if (autoSellLabel) autoSellLabel.textContent = autoSellOn ? 'Rule Auto-Sell: ON' : 'Rule Auto-Sell: OFF';
  document.getElementById('autoSellOffBanner')?.classList.toggle('hidden', autoSellOn);
  document.getElementById('overviewAutoSellBody')?.classList.toggle('hidden', !autoSellOn);
  document.getElementById('pluginsAutoSellOffBanner')?.classList.toggle('hidden', autoSellOn);
  const quickScanBtn = document.getElementById('btnQuickScan');
  if (quickScanBtn) quickScanBtn.classList.toggle('hidden', !autoSellOn);

  // Demo mode chip
  document.getElementById('toggleDemoMode').checked = Boolean(cfg.general.demoMode);

  // Wallet balance & auto-detected currency pill
  const cur = getActiveCurrency();
  const walletBalEl = document.getElementById('topWalletBalance');
  const curCodeEl = document.getElementById('topCurrencyCode');
  const refreshWalletBtn = document.getElementById('btnRefreshWallet');

  curCodeEl.textContent = cfg.general.currencyAutoDetected && steam.status === 'connected'
    ? `${cur.code} (Auto)`
    : cur.code;

  if (steam.walletBalance !== null && steam.walletBalance !== undefined) {
    const pendText =
      steam.walletPendingBalance > 0 ? ` (+${formatUsd(steam.walletPendingBalance)} pending)` : '';
    walletBalEl.textContent = `${formatUsd(steam.walletBalance)}${pendText}`;
    document.getElementById('topWalletBadge').title = `Steam Wallet for ${
      steam.accountLabel || steam.personaName || steam.username || 'Active Account'
    }${pendText}`;
  } else if (cfg.general.demoMode) {
    walletBalEl.textContent = `${formatUsd(24.5)} (Demo)`;
  } else {
    walletBalEl.textContent = '—';
  }
  refreshWalletBtn.classList.toggle('hidden', steam.status !== 'connected');

  // Currency dropdown in Quick Controls
  const curSelect = document.getElementById('selectCurrency');
  if (curSelect && state.currencies.length > 0) {
    if (curSelect.options.length === 0) {
      curSelect.innerHTML = state.currencies
        .map((c) => `<option value="${c.id}">${esc(c.code)} (${esc(c.symbol.trim())})</option>`)
        .join('');
    }
    curSelect.value = String(cur.id);
    curSelect.disabled = steam.status === 'connected' && Boolean(cfg.general.currencyAutoDetected);
    curSelect.title = curSelect.disabled
      ? `Auto-detected from your Steam Wallet (${cur.code})`
      : 'Select display currency (auto-updated when you connect to Steam)';
  }
  const quickSym = document.getElementById('quickCurrencySym');
  if (quickSym) quickSym.textContent = cur.symbol.trim() || cur.code;

  // Cap displays
  const capStr = formatUsd(cfg.confirmation.autoConfirmMaxUsd);
  document.getElementById('topCapValue').textContent = capStr;
  document.getElementById('confCapDisplay').textContent = capStr;

  // Schedule & quick controls (skip overwriting if user is actively editing)
  const spec = getCurrencyInputSpec();
  const schedToggle = document.getElementById('toggleAutoSchedule');
  const schedMins = document.getElementById('inputScheduleMins');
  const autoConfToggle = document.getElementById('toggleAutoConfirm');
  const capInput = document.getElementById('inputConfirmCap');
  if (schedToggle && document.activeElement !== schedToggle) {
    schedToggle.checked = Boolean(cfg.general.autoScheduleEnabled);
  }
  if (schedMins && document.activeElement !== schedMins) {
    schedMins.value = cfg.general.scheduleIntervalMinutes || 30;
  }
  if (autoConfToggle && document.activeElement !== autoConfToggle) {
    autoConfToggle.checked = Boolean(cfg.confirmation.autoConfirmEnabled);
  }
  if (capInput) {
    capInput.min = String(spec.capMin);
    capInput.step = String(spec.capStep);
    if (document.activeElement !== capInput) {
      capInput.value = Number(cfg.confirmation.autoConfirmMaxUsd ?? 1.0).toFixed(spec.decimals);
    }
  }
  const autoLockInp = document.getElementById('inputVaultAutoLockMins');
  if (autoLockInp && document.activeElement !== autoLockInp) {
    autoLockInp.value = String(cfg.general.vaultAutoLockMinutes ?? state.vault?.autoLockMinutes ?? 15);
  }
  renderVaultSecuritySettings();
  renderGeneralSettings();
  document.getElementById('nextScheduleLabel').textContent = seller?.nextScheduledRunAt
    ? `Next run: ${new Date(seller.nextScheduledRunAt).toLocaleTimeString()}`
    : '';

  // Stop button
  document.getElementById('btnStopSelling').classList.toggle('hidden', !seller?.isSelling);

  // Steam status sidebar
  const isStandbyDisconnected =
    steam.status === 'disconnected' && Boolean(state.cluster?.enabled && state.cluster?.role === 'standby');
  const dot = document.getElementById('steamDot');
  dot.className =
    'dot ' +
    (steam.status === 'connected'
      ? 'online'
      : steam.status === 'connecting' || steam.status === 'awaiting_guard'
      ? 'connecting'
      : steam.status === 'error'
      ? 'error'
      : isStandbyDisconnected
      ? 'standby'
      : 'offline');

  const statusLabels = {
    connected: 'Connected to Steam',
    connecting: 'Connecting...',
    awaiting_guard: 'Needs Guard Code',
    disconnected: 'Disconnected',
    error: 'Connection Error',
  };
  const steamStatusTextEl = document.getElementById('steamStatusText');
  steamStatusTextEl.textContent = isStandbyDisconnected
    ? 'Standby (Primary Active)'
    : statusLabels[steam.status] || steam.status;
  steamStatusTextEl.title = steam.lastError || '';

  document.getElementById('steamAccountMeta').textContent = isStandbyDisconnected
    ? `${state.cluster?.leaderName || 'Primary PC'} holds Steam · Guard codes active`
    : steam.personaName || steam.username
    ? `${steam.personaName || steam.username}${steam.walletBalance !== null ? ` · Wallet ${formatUsd(steam.walletBalance)}` : ''}`
    : cfg.general.demoMode
    ? 'Running in Demo Mode'
    : 'Not signed in';

  const sideConnectBtn = document.getElementById('btnSidebarConnect');
  if (sideConnectBtn) {
    const showConnect = steam.status === 'disconnected' || steam.status === 'error';
    sideConnectBtn.classList.toggle('hidden', !showConnect);
    const hasSaved = Boolean(state.account?.hasRefreshToken || state.account?.hasPassword);
    sideConnectBtn.textContent = isStandbyDisconnected
      ? 'Connect Manually'
      : hasSaved
      ? 'Reconnect to Steam'
      : 'Sign In to Steam';
  }

  // Sidebar multi-account switcher
  const accSel = document.getElementById('sidebarAccountSelect');
  const savedAccounts = state.accounts?.accounts || [];
  if (accSel) {
    accSel.classList.toggle('hidden', savedAccounts.length === 0);
    if (savedAccounts.length > 0) {
      accSel.innerHTML =
        savedAccounts
          .map(
            (a) =>
              `<option value="${esc(a.id)}" ${a.id === state.accounts.activeAccountId ? 'selected' : ''}>${esc(
                a.label || a.username || a.id
              )}</option>`
          )
          .join('') + '<option value="__add_new__">+ Add Another Account...</option>';
    }
  }

  // Timed sells nav badge
  const enabledTimed = (state.timedSells?.jobs || []).filter((j) => j.enabled).length;
  const timedBadge = document.getElementById('navTimedCount');
  if (timedBadge) {
    timedBadge.textContent = String(enabledTimed);
    timedBadge.classList.toggle('hidden', enabledTimed === 0);
  }

  // Guard prompts (global banner + Setup tab box)
  const guardBox = document.getElementById('guardCodeBox');
  const globalGuard = document.getElementById('globalGuardBanner');
  guardBox.classList.toggle('hidden', !steam.awaitingGuardCode);
  if (globalGuard) globalGuard.classList.toggle('hidden', !steam.awaitingGuardCode);
  if (steam.awaitingGuardCode) {
    const accLabel = steam.accountLabel || steam.username || 'your account';
    const acceptsCode = steam.acceptsGuardCode !== false;
    const gTitle = document.getElementById('globalGuardTitle');
    const sTitle = document.getElementById('setupGuardTitle');
    const gControls = document.getElementById('globalGuardCodeControls');
    const sControls = document.getElementById('setupGuardCodeControls');

    if (gControls) gControls.classList.toggle('hidden', !acceptsCode);
    if (sControls) sControls.classList.toggle('hidden', !acceptsCode);

    if (gTitle) {
      gTitle.textContent =
        steam.awaitingDeviceConfirm && !acceptsCode
          ? 'Approve Steam Sign-In'
          : 'Steam Guard Verification Required';
    }
    if (sTitle) {
      sTitle.textContent =
        steam.awaitingDeviceConfirm && !acceptsCode
          ? 'Approve Steam Sign-In (No Code Needed)'
          : 'Enter Steam Guard Code';
    }

    const defaultMsg =
      steam.awaitingDeviceConfirm && !acceptsCode
        ? `Tap "Approve" on the Steam notification on your phone (or click the link in your email) for ${accLabel} — signing in automatically, no code needed.`
        : steam.awaitingDeviceConfirm
        ? `Tap "Approve" on the Steam Mobile notification on your phone for ${accLabel} (no code needed) — OR enter a 5-character Guard code:`
        : `Enter Steam Guard code for ${accLabel} (${steam.guardDomain || 'Steam Guard'}):`;
    const msg = steam.lastError || defaultMsg;
    document.getElementById('guardCodeHint').textContent = msg;
    const gHint = document.getElementById('globalGuardHint');
    if (gHint) gHint.textContent = msg;
  }

  // Pending confirmations badge
  const pendingCount = state.confirmations?.pendingCount || 0;
  const badge = document.getElementById('navPendingBadge');
  badge.textContent = String(pendingCount);
  badge.classList.toggle('hidden', pendingCount === 0);

  // Built-in SDA badge (enrolled accounts count)
  const sdaEnrolledCount = (state.accounts?.accounts || []).filter((a) => a.hasSharedSecret).length;
  const sdaBadge = document.getElementById('navSdaBadge');
  if (sdaBadge) {
    sdaBadge.textContent = String(sdaEnrolledCount);
    sdaBadge.classList.toggle('hidden', sdaEnrolledCount === 0);
  }

  // Plugin count (active / total)
  const activePluginCount = state.plugins.filter((p) => (p.config || p.defaultConfig)?.enabled !== false).length;
  document.getElementById('navPluginCount').textContent = `${activePluginCount}/${state.plugins.length}`;

  // Stats cards
  const scanSummary = state.lastScan?.summary;
  document.getElementById('statMatched').textContent = (scanSummary?.matchedCount || 0).toLocaleString();
  document.getElementById('statMatchedVal').textContent = `${formatUsd(scanSummary?.totalSellerUsd || 0)} est. net`;
  document.getElementById('statAutoConf').textContent = (scanSummary?.autoConfirmCount || 0).toLocaleString();
  document.getElementById('statHeld').textContent = (pendingCount || scanSummary?.heldCount || 0).toLocaleString();

  const histStats = state.history?.stats;
  document.getElementById('statTotalRev').textContent = formatUsd(histStats?.estimatedRevenueUsd || 0);
  document.getElementById('statListedCount').textContent = `${histStats?.totalListed || 0} live / ${histStats?.totalSimulated || 0} simulated`;

  updateSellButtonLabel();
}

function updateSellButtonLabel() {
  const btn = document.getElementById('btnSellSelected');
  const count = state.selectedAssetIds.size;
  const matched = state.lastScan?.matched || [];
  let selectedUnits = 0;
  for (const item of matched) {
    if (state.selectedAssetIds.has(String(item.assetId))) {
      selectedUnits += Math.max(1, Number(item.sellableAmount ?? item.amount ?? 1));
    }
  }
  const countLabel =
    selectedUnits > count
      ? `${count} stacks · ${selectedUnits.toLocaleString()} units`
      : count.toLocaleString();
  const dryRun = Boolean(state.config?.general?.dryRun);
  const demoMode = Boolean(state.config?.general?.demoMode);
  btn.disabled = count === 0 || Boolean(state.seller?.isSelling);
  if (dryRun) {
    btn.textContent = `Simulate Sell Selected (${countLabel})`;
    btn.className = 'btn primary';
  } else if (demoMode) {
    btn.textContent = `Demo-Sell Selected (${countLabel})`;
    btn.className = 'btn success';
  } else {
    btn.textContent = `List Selected on Steam (${countLabel})`;
    btn.className = 'btn success';
  }
}

function renderScanResults() {
  const tbody = document.getElementById('matchedTableBody');
  const skippedBody = document.getElementById('skippedTableBody');
  const skippedSummary = document.getElementById('skippedSummary');
  const scan = state.lastScan;

  if (!scan) {
    tbody.innerHTML =
      '<tr><td colspan="7" class="empty-cell">No scan results yet. Enable <strong>Demo Inventory Mode</strong> or connect your Steam account, then click <strong>Scan &amp; Preview</strong>.</td></tr>';
    skippedSummary.textContent = 'Skipped / Protected Items (0)';
    skippedBody.innerHTML = '';
    return;
  }

  const matchedUnits = scan.summary?.matchedCount ?? scan.matched.length;
  const skippedUnits = scan.summary?.skippedCount ?? scan.skipped.length;
  const matchedLabel =
    matchedUnits !== scan.matched.length
      ? `${matchedUnits.toLocaleString()}</strong> item(s) across <strong>${scan.matched.length.toLocaleString()}</strong> stack(s)`
      : `${matchedUnits.toLocaleString()}</strong>`;

  document.getElementById('scanSubtitle').innerHTML = `Last scanned ${new Date(
    scan.scannedAt
  ).toLocaleTimeString()} (${scan.demoMode ? 'Demo Inventory' : 'Live Steam Inventory'}) — <strong>${matchedLabel} matched, <strong>${skippedUnits.toLocaleString()}</strong> skipped/protected.`;

  if (scan.matched.length === 0) {
    tbody.innerHTML =
      '<tr><td colspan="7" class="empty-cell">0 items matched your current plugin rules. Adjust criteria in the <strong>Game Plugins</strong> tab and scan again.</td></tr>';
  } else {
    tbody.innerHTML = scan.matched
      .map((item) => {
        const checked = state.selectedAssetIds.has(String(item.assetId)) ? 'checked' : '';
        const isAuto = item.confirmationPlan?.mode === 'auto_confirm';
        const safeIcon = safeHttpsUrl(item.iconUrl);
        const iconHtml = safeIcon
          ? `<img src="${esc(safeIcon)}" alt="" />`
          : `<span>${esc(item.gameIcon)}</span>`;
        const stackAmt = Math.max(1, Number(item.amount || 1));
        const sellAmt = Math.max(1, Number(item.sellableAmount ?? stackAmt));
        const seenBadges = new Set([String(item.gameShortName || '').toLowerCase()]);
        const uniqueBadges = (item.badges || []).filter((b) => {
          const k = String(b || '').toLowerCase();
          if (!k || seenBadges.has(k)) return false;
          seenBadges.add(k);
          return true;
        });
        const badges = uniqueBadges.map((b) => `<span class="tag-badge">${esc(b)}</span>`).join('');
        let qtyBadge = '';
        if (stackAmt > 1 && sellAmt < stackAmt) {
          qtyBadge = `<span class="tag-badge" style="color:var(--text); font-weight:700">Sell ${sellAmt.toLocaleString()} / ${stackAmt.toLocaleString()}</span>`;
        } else if (stackAmt > 1) {
          qtyBadge = `<span class="tag-badge" style="color:var(--text); font-weight:700">x${stackAmt.toLocaleString()}</span>`;
        } else if (item.totalCopies > 1) {
          qtyBadge = `<span class="tag-badge">Copy #${Number(item.copyIndex || 1).toLocaleString()}/${Number(item.totalCopies).toLocaleString()}</span>`;
        }
        const borderCol = safeColor(item.rarityColor, '#2a3444');
        const textCol = safeColor(item.rarityColor, '#e6edf3');
        const buyerStackNote =
          sellAmt > 1 && item.pricing?.buyerPaysUsd
            ? ` · total ${formatUsd(item.pricing.buyerPaysUsd * sellAmt)}`
            : '';
        const sellerStackNote =
          sellAmt > 1 && item.pricing?.sellerReceivesUsd
            ? ` · total ${formatUsd(item.pricing.sellerReceivesUsd * sellAmt)}`
            : '';

        return `
          <tr class="inv-row" data-chart-appid="${esc(item.appId)}" data-chart-name="${esc(item.marketHashName)}">
            <td><input type="checkbox" class="row-chk" data-asset-id="${esc(item.assetId)}" ${checked} /></td>
            <td>
              <div class="item-cell">
                <div class="item-icon" style="border-color:${borderCol}">${iconHtml}</div>
                <div>
                  <div class="item-name" style="color:${textCol}">${esc(item.marketHashName)}</div>
                  <div class="badges-row">
                    <span class="tag-badge">${esc(item.gameIcon)} ${esc(item.gameShortName)}</span>
                    ${qtyBadge}
                    ${badges}
                  </div>
                </div>
              </div>
            </td>
            <td><span class="muted">${esc((item.reasons || []).join(' · '))}</span></td>
            <td title="Click to open full price graph">${buildSparklineSvg(item.pricing?.history?.sparkline)}</td>
            <td>
              <div class="price-main">${formatUsd(item.pricing?.buyerPaysUsd)}</div>
              <div class="price-sub">${esc(item.pricing?.basisLabel || '')}${esc(buyerStackNote)}</div>
            </td>
            <td>
              <div class="price-main" style="color:var(--green)">${formatUsd(item.pricing?.sellerReceivesUsd)}</div>
              <div class="price-sub">fee -${formatUsd(item.pricing?.totalFeeUsd)}${esc(sellerStackNote)}</div>
            </td>
            <td>
              <span class="plan-badge ${isAuto ? 'auto' : 'hold'}">${esc(item.confirmationPlan?.label || '')}</span>
            </td>
          </tr>
        `;
      })
      .join('');

    tbody.querySelectorAll('.row-chk').forEach((chk) => {
      chk.addEventListener('click', (e) => e.stopPropagation());
      chk.addEventListener('change', () => {
        const id = chk.dataset.assetId;
        if (chk.checked) state.selectedAssetIds.add(id);
        else state.selectedAssetIds.delete(id);
        const selectAll = document.getElementById('chkSelectAll');
        if (selectAll && Array.isArray(scan.matched)) {
          selectAll.checked =
            scan.matched.length > 0 &&
            scan.matched.every((m) => state.selectedAssetIds.has(String(m.assetId)));
        }
        updateSellButtonLabel();
      });
    });

    tbody.querySelectorAll('tr[data-chart-name]').forEach((tr) => {
      tr.addEventListener('click', () => {
        const match = scan.matched.find(
          (i) => String(i.appId) === tr.dataset.chartAppid && i.marketHashName === tr.dataset.chartName
        );
        if (match) openPriceChartModal(match);
      });
    });
  }

  skippedSummary.textContent = `Skipped / Protected Items (${skippedUnits.toLocaleString()})`;
  skippedBody.innerHTML = scan.skipped
    .map((item) => {
      const amt = Math.max(1, Number(item.amount || 1));
      const qtyHtml =
        amt > 1 ? ` <span class="tag-badge" style="color:var(--text); font-weight:700">x${amt.toLocaleString()}</span>` : '';
      const seenSkip = new Set([String(item.gameShortName || '').toLowerCase()]);
      const uniqueSkipBadges = (item.badges || []).filter((b) => {
        const k = String(b || '').toLowerCase();
        if (!k || seenSkip.has(k)) return false;
        seenSkip.add(k);
        return true;
      });
      return `
      <tr class="inv-row" data-skip-appid="${esc(item.appId)}" data-skip-name="${esc(item.marketHashName)}">
        <td><strong>${esc(item.gameIcon)} ${esc(item.marketHashName)}</strong>${qtyHtml}</td>
        <td>${uniqueSkipBadges.map((b) => `<span class="tag-badge">${esc(b)}</span>`).join(' ')}</td>
        <td><span class="muted">${esc((item.reasons || []).join(' · '))}</span></td>
      </tr>
    `;
    })
    .join('');

  skippedBody.querySelectorAll('tr[data-skip-name]').forEach((tr) => {
    tr.addEventListener('click', () => {
      const item = scan.skipped.find(
        (i) => String(i.appId) === tr.dataset.skipAppid && i.marketHashName === tr.dataset.skipName
      );
      if (item) openPriceChartModal(item);
    });
  });

  updateSellButtonLabel();
}

function renderPlugins() {
  const container = document.getElementById('pluginsContainer');
  container.innerHTML = state.plugins
    .map((p) => {
      const cfg = p.config || p.defaultConfig;
      const c = cfg.criteria || {};

      const presetsHtml = (p.presets || [])
        .map(
          (pr) =>
            `<button type="button" class="preset-btn" data-plugin="${esc(p.id)}" data-preset="${esc(pr.id)}" title="${esc(
              pr.description || ''
            )}">${esc(pr.label)}</button>`
        )
        .join('');

      const schemaFieldsHtml = (p.uiSchema || [])
        .map((field) => {
          const val = c[field.key];
          if (field.type === 'select') {
            return `
              <label class="field">
                <span>${esc(field.label)}</span>
                <select data-criteria-key="${esc(field.key)}">
                  ${field.options
                    .map(
                      (opt) =>
                        `<option value="${esc(opt.value)}" ${val === opt.value ? 'selected' : ''}>${esc(
                          opt.label
                        )}</option>`
                    )
                    .join('')}
                </select>
                ${field.help ? `<small class="muted">${esc(field.help)}</small>` : ''}
              </label>
            `;
          }
          if (field.type === 'multiselect') {
            const arr = Array.isArray(val) ? val : [];
            return `
              <div class="field" style="grid-column: 1 / -1">
                <span>${esc(field.label)}</span>
                <div class="checkbox-grid" data-multiselect-key="${esc(field.key)}">
                  ${field.options
                    .map(
                      (opt) => `
                    <label class="check-pill">
                      <input type="checkbox" value="${esc(opt.value)}" ${arr.includes(opt.value) ? 'checked' : ''} />
                      ${opt.color ? `<span class="color-swatch" style="background:${esc(opt.color)}"></span>` : ''}
                      <span>${esc(opt.label)}</span>
                    </label>
                  `
                    )
                    .join('')}
                </div>
              </div>
            `;
          }
          if (field.type === 'boolean') {
            return `
              <label class="inline-check" style="padding: 6px 0">
                <input type="checkbox" data-criteria-bool="${esc(field.key)}" ${val ? 'checked' : ''} />
                <span>${esc(field.label)}</span>
              </label>
            `;
          }
          return `
            <label class="field">
              <span>${esc(field.label)}</span>
              <input type="text" data-criteria-key="${esc(field.key)}" value="${esc(val || '')}" placeholder="${esc(
            field.placeholder || ''
          )}" />
            </label>
          `;
        })
        .join('');

      const isEnabled = cfg.enabled !== false;

      return `
        <div class="plugin-card ${isEnabled ? '' : 'plugin-disabled'}" data-plugin-card="${esc(p.id)}">
          <div class="plugin-header">
            <div class="plugin-title-row">
              <button
                type="button"
                class="plugin-icon-btn btn-toggle-plugin"
                data-plugin="${esc(p.id)}"
                title="${isEnabled ? `Click to disable & collapse ${esc(p.name)}` : `Click to enable & expand ${esc(p.name)}`}"
              >${esc(p.icon)}</button>
              <div>
                <h2 style="margin:0">
                  ${esc(p.name)}
                  <span class="tag-badge">AppID ${p.appId}</span>
                  ${isEnabled ? '' : '<span class="tag-badge" style="color:var(--amber)">Disabled</span>'}
                </h2>
                <p class="muted">${
                  isEnabled
                    ? esc(p.description)
                    : `Disabled — click the ${esc(p.icon)} box or Enabled toggle to re-enable.`
                }</p>
              </div>
            </div>
            <div class="btn-row">
              <label class="inline-check">
                <input type="checkbox" class="chk-toggle-plugin" data-plugin="${esc(p.id)}" data-top-key="enabled" ${
        isEnabled ? 'checked' : ''
      } />
                <strong>Enabled</strong>
              </label>
              ${
                isEnabled
                  ? `<button type="button" class="btn primary btn-sm btn-save-plugin" data-plugin="${esc(p.id)}">Save ${esc(
                      p.shortName
                    )} Rules</button>`
                  : ''
              }
            </div>
          </div>

          <div class="plugin-body">
          ${presetsHtml ? `<div class="preset-row">${presetsHtml}</div>` : ''}

          <div class="plugin-fields-grid">
            <label class="field">
              <span>Pricing Strategy</span>
              <select data-top-key="pricingStrategy">
                <option value="week_max" ${cfg.pricingStrategy === 'week_max' ? 'selected' : ''}>Max Price of Past N Days (Default)</option>
                <option value="week_avg" ${cfg.pricingStrategy === 'week_avg' ? 'selected' : ''}>Volume-Weighted Avg (Past N Days)</option>
                <option value="week_median" ${cfg.pricingStrategy === 'week_median' ? 'selected' : ''}>Median Price (Past N Days)</option>
                <option value="lowest_undercut" ${cfg.pricingStrategy === 'lowest_undercut' ? 'selected' : ''}>Undercut Lowest Listing (-0.01)</option>
                <option value="lowest_match" ${cfg.pricingStrategy === 'lowest_match' ? 'selected' : ''}>Match Lowest Listing</option>
              </select>
            </label>

            <label class="field">
              <span>History Lookback Days</span>
              <input type="number" min="1" max="30" data-top-num="lookbackDays" value="${esc(cfg.lookbackDays ?? 7)}" />
            </label>

            <label class="field">
              <span>Keep At Least N Copies</span>
              <input type="number" min="0" max="100" data-top-num="keepAtLeast" value="${esc(cfg.keepAtLeast ?? 0)}" />
            </label>

            <label class="field">
              <span>Min Sell Price (${esc(getActiveCurrency().code)})</span>
              <input type="number" min="0.03" step="0.01" data-top-num="minBuyerPriceUsd" value="${esc(
                cfg.minBuyerPriceUsd ?? 0.03
              )}" />
            </label>

            <label class="field">
              <span>Max Auto-Sell Guard (${esc(getActiveCurrency().code)})</span>
              <input type="number" min="0.05" step="0.25" data-top-num="maxAutoSellPriceUsd" value="${esc(
                cfg.maxAutoSellPriceUsd ?? 5.0
              )}" />
            </label>

            <label class="inline-check" style="align-self:end; padding-bottom: 8px">
              <input type="checkbox" data-top-key="trimOutliers" ${cfg.trimOutliers ? 'checked' : ''} />
              <span>Trim top 5% price spikes</span>
            </label>
          </div>

          <div class="plugin-fields-grid">
            ${schemaFieldsHtml}
          </div>
          </div>
        </div>
      `;
    })
    .join('');

  async function togglePluginEnabled(pluginId, explicitState = null) {
    try {
      const body = typeof explicitState === 'boolean' ? { enabled: explicitState } : {};
      const res = await api(`/api/plugins/${encodeURIComponent(pluginId)}/toggle`, {
        method: 'POST',
        body: JSON.stringify(body),
      });
      if (Array.isArray(res.plugins)) {
        state.plugins = res.plugins;
      }
      if (state.config?.plugins && res.config) {
        state.config.plugins[pluginId] = res.config;
      }
      renderTopAndSidebar();
      renderPlugins();
      toast(`${pluginId} ${res.enabled ? 'enabled' : 'disabled'} (saved).`, 'info');
    } catch (err) {
      toast(err.message, 'error');
    }
  }

  // Click on plugin icon box (CS2 / BNA / STM) to disable & collapse or enable & expand immediately
  container.querySelectorAll('.btn-toggle-plugin').forEach((btn) => {
    btn.addEventListener('click', () => togglePluginEnabled(btn.dataset.plugin));
  });

  // Enabled checkbox also saves & collapses immediately
  container.querySelectorAll('.chk-toggle-plugin').forEach((chk) => {
    chk.addEventListener('change', () => togglePluginEnabled(chk.dataset.plugin, chk.checked));
  });

  // Bind preset buttons
  container.querySelectorAll('.preset-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/plugins/${btn.dataset.plugin}/preset/${btn.dataset.preset}`, { method: 'POST' });
        await refreshFullState();
        toast('Applied plugin preset!', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });

  // Bind save buttons
  container.querySelectorAll('.btn-save-plugin').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const pluginId = btn.dataset.plugin;
      const card = container.querySelector(`[data-plugin-card="${pluginId}"]`);
      const payload = { criteria: {} };

      card.querySelectorAll('[data-top-key]').forEach((el) => {
        payload[el.dataset.topKey] = el.type === 'checkbox' ? el.checked : el.value;
      });
      card.querySelectorAll('[data-top-num]').forEach((el) => {
        payload[el.dataset.topNum] = Number(el.value);
      });
      card.querySelectorAll('[data-criteria-key]').forEach((el) => {
        payload.criteria[el.dataset.criteriaKey] = el.value;
      });
      card.querySelectorAll('[data-criteria-bool]').forEach((el) => {
        payload.criteria[el.dataset.criteriaBool] = el.checked;
      });
      card.querySelectorAll('[data-multiselect-key]').forEach((box) => {
        const key = box.dataset.multiselectKey;
        payload.criteria[key] = Array.from(box.querySelectorAll('input:checked')).map((i) => i.value);
      });

      try {
        await api(`/api/plugins/${pluginId}/config`, {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        await refreshFullState();
        toast(`Saved ${pluginId} plugin rules!`, 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });
}

function renderConfirmations() {
  const listEl = document.getElementById('confirmationsList');
  const pending = state.confirmations?.pending || [];

  if (pending.length === 0) {
    listEl.innerHTML =
      '<div class="empty-cell">No confirmations currently held for review. Items within your safety cap are confirmed automatically.</div>';
    return;
  }

  listEl.innerHTML = pending
    .map(
      (c) => `
      <div class="conf-item">
        <div>
          <div style="font-weight:700; font-size:14.5px">
            ${c.isDemo ? '<span class="tag-badge">DEMO</span> ' : ''}
            ${esc(c.itemName)}
            <span class="plan-badge hold" style="margin-left:8px">${esc(c.typeName)}</span>
          </div>
          <div class="muted" style="margin-top:4px">${esc(c.title || (c.summary || []).join(' · '))}</div>
          <div style="color:#f2cc60; font-size:12px; margin-top:4px">${esc(c.holdReason || 'Held for review')}</div>
        </div>
        <div class="btn-row">
          <div style="text-align:right; margin-right:8px">
            <div class="price-main">${formatUsd(c.estimatedBuyerUsd)}</div>
            <div class="price-sub">Est. Value</div>
          </div>
          <button class="btn success btn-sm btn-conf-action" data-id="${esc(c.id)}" data-accept="true">Confirm</button>
          <button class="btn danger btn-sm btn-conf-action" data-id="${esc(c.id)}" data-accept="false">Reject</button>
        </div>
      </div>
    `
    )
    .join('');

  listEl.querySelectorAll('.btn-conf-action').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const accept = btn.dataset.accept === 'true';
      try {
        await api(`/api/confirmations/${encodeURIComponent(btn.dataset.id)}/respond`, {
          method: 'POST',
          body: JSON.stringify({ accept }),
        });
        await refreshFullState();
        toast(accept ? 'Confirmation approved!' : 'Confirmation rejected.', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });
}

function renderHistory() {
  const listings = state.history?.listings || [];
  const confs = state.history?.confirmations || [];

  const lBody = document.getElementById('historyListingsBody');
  lBody.innerHTML =
    listings.length === 0
      ? '<tr><td colspan="8" class="empty-cell">No listing history yet.</td></tr>'
      : listings
          .slice(0, 100)
          .map(
            (r) => `
          <tr>
            <td class="muted">${new Date(r.timestamp).toLocaleTimeString()}</td>
            <td><span class="tag-badge">${r.dryRun ? 'DRY-RUN' : r.demo ? 'DEMO' : 'LIVE'}</span></td>
            <td>${esc(r.gameName || r.pluginId)}</td>
            <td><strong>${esc(r.marketHashName)}</strong></td>
            <td class="muted">${esc(r.basisLabel || r.strategy || '')}</td>
            <td class="price-main">${formatUsd(r.buyerPaysUsd)}</td>
            <td class="price-main" style="color:var(--green)">${formatUsd(r.sellerReceivesUsd)}</td>
            <td>
              <span class="plan-badge ${r.status === 'error' ? 'err' : r.status === 'pending_confirmation' ? 'hold' : 'auto'}" title="${esc(
                r.error || r.status
              )}">${esc(r.status)}</span>
              ${
                r.status === 'error' && r.error
                  ? `<div class="history-error-reason">${esc(r.error)}</div>`
                  : ''
              }
            </td>
          </tr>
        `
          )
          .join('');

  const cBody = document.getElementById('historyConfirmationsBody');
  cBody.innerHTML =
    confs.length === 0
      ? '<tr><td colspan="5" class="empty-cell">No confirmation history yet.</td></tr>'
      : confs
          .slice(0, 100)
          .map(
            (r) => `
          <tr>
            <td class="muted">${new Date(r.timestamp).toLocaleTimeString()}</td>
            <td><strong>${esc(r.itemName)}</strong> <span class="tag-badge">${esc(r.typeName || '')}</span></td>
            <td class="price-main">${formatUsd(r.estimatedBuyerUsd)}</td>
            <td><span class="plan-badge ${r.action === 'held' ? 'hold' : r.action === 'manual_rejected' ? 'err' : 'auto'}">${esc(
              r.action
            )}</span></td>
            <td class="muted">${esc(r.reason || '')}</td>
          </tr>
        `
          )
          .join('');
}

function renderAccountsManager() {
  const listEl = document.getElementById('accountsList');
  if (!listEl) return;
  const accounts = state.accounts?.accounts || [];
  const activeId = state.accounts?.activeAccountId;

  if (accounts.length === 0) {
    listEl.innerHTML = '<div class="empty-cell">No Steam accounts saved yet. Add your first account below.</div>';
    return;
  }

  listEl.innerHTML = accounts
    .map((acc) => {
      const isActive = acc.id === activeId;
      const isConnected = isActive && state.steam?.status === 'connected';
      return `
        <div class="account-card ${isActive ? 'active' : ''}">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px">
            <strong>${esc(acc.label || acc.username || 'Steam Account')}</strong>
            ${
              isConnected
                ? '<span class="plan-badge auto">Connected</span>'
                : isActive
                ? '<span class="tag-badge" style="color:var(--accent)">Active</span>'
                : ''
            }
          </div>
          <div class="muted">${esc(acc.username || '(no username yet)')}</div>
          <div class="badges-row">
            ${acc.hasPassword ? '<span class="tag-badge">Password</span>' : ''}
            ${acc.hasRefreshToken ? '<span class="tag-badge">Auto-Login Token</span>' : ''}
            ${acc.hasSharedSecret ? '<span class="tag-badge">2FA Codes</span>' : ''}
            ${acc.hasIdentitySecret ? '<span class="tag-badge">Auto-Confirm</span>' : ''}
          </div>
          <div class="btn-row" style="margin-top:4px">
            ${
              !isActive
                ? `<button type="button" class="btn primary btn-sm btn-acc-select" data-id="${esc(acc.id)}">Switch &amp; Connect</button>`
                : `<button type="button" class="btn secondary btn-sm btn-acc-edit" data-id="${esc(acc.id)}">Edit</button>`
            }
            ${
              !isActive
                ? `<button type="button" class="btn secondary btn-sm btn-acc-edit" data-id="${esc(acc.id)}">Edit</button>`
                : ''
            }
            <button type="button" class="btn danger btn-sm btn-acc-del" data-id="${esc(acc.id)}">Delete</button>
          </div>
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll('.btn-acc-select').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/accounts/${encodeURIComponent(btn.dataset.id)}/select`, {
          method: 'POST',
          body: JSON.stringify({ autoConnect: true }),
        });
        state.editingAccountId = null;
        await refreshFullState();
        toast('Switched Steam account!', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });

  listEl.querySelectorAll('.btn-acc-edit').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.editingAccountId = btn.dataset.id;
      renderAccountForm();
      document.getElementById('credLabel')?.focus();
    });
  });

  listEl.querySelectorAll('.btn-acc-del').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!window.confirm('Delete this Steam account from your local encrypted vault?')) return;
      try {
        await api(`/api/accounts/${encodeURIComponent(btn.dataset.id)}`, { method: 'DELETE' });
        if (state.editingAccountId === btn.dataset.id) state.editingAccountId = null;
        await refreshFullState();
        toast('Account removed.', 'info');
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });
}

function renderAccountForm() {
  renderAccountsManager();
  const modeBadge = document.getElementById('credFormModeBadge');
  const titleEl = document.getElementById('credFormTitle');
  const saveBtn = document.getElementById('btnSaveCreds');
  const hiddenId = document.getElementById('credEditingId');

  if (state.editingAccountId === '__new__') {
    hiddenId.value = '__new__';
    titleEl.textContent = 'Add New Steam Account';
    modeBadge.textContent = 'New Account';
    saveBtn.textContent = 'Add Account Locally';
    document.getElementById('credLabel').value = '';
    document.getElementById('credUsername').value = '';
    document.getElementById('credPassword').placeholder = 'Enter Steam password';
    document.getElementById('credSharedSecret').placeholder = 'Base64 shared_secret (optional)';
    document.getElementById('credIdentitySecret').placeholder = 'Base64 identity_secret (optional)';
    return;
  }

  const targetAcc =
    (state.accounts?.accounts || []).find((a) => a.id === state.editingAccountId) || state.account;

  hiddenId.value = targetAcc?.id || '';
  titleEl.textContent = targetAcc?.id ? `Edit Account: ${targetAcc.label || targetAcc.username}` : '1. Add Your First Steam Account';
  modeBadge.textContent = targetAcc?.id === state.accounts?.activeAccountId ? 'Active Account' : targetAcc?.id ? 'Editing Saved Account' : 'New Account';
  saveBtn.textContent = targetAcc?.id ? 'Save Account Changes' : 'Save Account Locally';

  document.getElementById('credLabel').value = targetAcc?.label || '';
  document.getElementById('credUsername').value = targetAcc?.username || '';
  document.getElementById('credPassword').placeholder = targetAcc?.hasPassword
    ? '•••••••• (saved locally)'
    : 'Enter Steam password';
  document.getElementById('credSharedSecret').placeholder = targetAcc?.hasSharedSecret
    ? '•••••••• (saved locally)'
    : 'Base64 shared_secret from .maFile';
  document.getElementById('credIdentitySecret').placeholder = targetAcc?.hasIdentitySecret
    ? '•••••••• (saved locally)'
    : 'Base64 identity_secret from .maFile';
}

// --- Timed Sells Rendering ---
function computeWarmupPreview(sellTime, warmupMins) {
  const parts = String(sellTime || '11:00').split(':').map(Number);
  const h = Number.isFinite(parts[0]) ? parts[0] : 11;
  const m = Number.isFinite(parts[1]) ? parts[1] : 0;
  const offset = Math.max(0, Math.min(60, Number(warmupMins) || 0));
  const total = ((h * 60 + m - offset) % 1440 + 1440) % 1440;
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function getSelectedTimedTargetItem() {
  const sel = document.getElementById('timedJobTargetItem');
  const custom = document.getElementById('timedJobTargetItemCustom');
  if (!sel) return '';
  if (sel.value === '__custom__') {
    return (custom?.value || '').trim();
  }
  return (sel.value || '').trim();
}

function getTimedItemsForPlugin(pluginId) {
  const grouped = new Map();
  for (const item of state.inventory?.items || []) {
    if (!item.marketable || !item.marketHashName) continue;
    if (pluginId && pluginId !== 'all' && item.pluginId !== pluginId) continue;
    const amt = Math.max(1, Number(item.amount || 1));
    if (!grouped.has(item.marketHashName)) {
      grouped.set(item.marketHashName, { marketHashName: item.marketHashName, qty: amt });
    } else {
      grouped.get(item.marketHashName).qty += amt;
    }
  }
  if (grouped.size > 0) {
    return Array.from(grouped.values()).sort(
      (a, b) => b.qty - a.qty || a.marketHashName.localeCompare(b.marketHashName)
    );
  }
  const cached = state.timedGameItems[pluginId || 'all'];
  return Array.isArray(cached) ? cached : [];
}

async function fetchTimedItemsForPlugin(pluginId) {
  const key = pluginId || 'all';
  if (state.timedGameItemsLoading.has(key)) return;
  const ready = state.steam?.status === 'connected' || state.config?.general?.demoMode;
  if (!ready) return;

  state.timedGameItemsLoading.add(key);
  try {
    const res = await api(`/api/plugins/${encodeURIComponent(key)}/items`);
    state.timedGameItems[key] = Array.isArray(res.items) ? res.items : [];
    const currentPlugin = document.getElementById('timedJobPlugin')?.value || 'banana';
    if (currentPlugin === key) {
      populateTimedItemDropdown({ preserveValue: true, fetchIfMissing: false });
    }
  } catch {
    // Keep dropdown usable with manual option if fetch fails
  } finally {
    state.timedGameItemsLoading.delete(key);
  }
}

function populateTimedItemDropdown({ forcedValue = null, preserveValue = true, fetchIfMissing = true } = {}) {
  const sel = document.getElementById('timedJobTargetItem');
  const customInp = document.getElementById('timedJobTargetItemCustom');
  if (!sel) return;

  const pluginId = document.getElementById('timedJobPlugin')?.value || 'banana';
  const prevVal = forcedValue !== null ? forcedValue : preserveValue ? sel.value : '';
  const items = getTimedItemsForPlugin(pluginId);

  const options = ['<option value="">-- Select an item --</option>'];
  const knownNames = new Set();
  for (const it of items) {
    knownNames.add(it.marketHashName);
    options.push(
      `<option value="${esc(it.marketHashName)}">${esc(it.marketHashName)} (x${Number(it.qty || 1).toLocaleString()})</option>`
    );
  }

  if (prevVal && prevVal !== '__custom__' && !knownNames.has(prevVal)) {
    options.push(`<option value="${esc(prevVal)}">${esc(prevVal)}</option>`);
  }
  options.push('<option value="__custom__">Other (type item name)...</option>');
  sel.innerHTML = options.join('');

  if (prevVal && Array.from(sel.options).some((o) => o.value === prevVal)) {
    sel.value = prevVal;
  } else {
    sel.value = '';
  }

  if (customInp) {
    customInp.classList.toggle('hidden', sel.value !== '__custom__');
    if (sel.value !== '__custom__') customInp.value = '';
  }

  if (fetchIfMissing && items.length === 0) {
    fetchTimedItemsForPlugin(pluginId);
  }
}

function syncTimedSellModeFields() {
  const mode = document.getElementById('timedJobMode')?.value || 'specific_item';
  const pricingMode = document.getElementById('timedJobPricingMode')?.value || 'fixed';
  document.getElementById('timedSpecificFields')?.classList.toggle('hidden', mode !== 'specific_item');
  document.getElementById('timedFixedPriceField')?.classList.toggle('hidden', pricingMode !== 'fixed');

  const sel = document.getElementById('timedJobTargetItem');
  const customInp = document.getElementById('timedJobTargetItemCustom');
  if (sel && customInp) {
    customInp.classList.toggle('hidden', sel.value !== '__custom__');
  }

  const cur = getActiveCurrency();
  const spec = getCurrencyInputSpec();
  const symEl = document.getElementById('timedCurrencySym');
  if (symEl) symEl.textContent = cur.symbol.trim() || cur.code;

  const fixedInp = document.getElementById('timedJobFixedPrice');
  if (fixedInp) {
    fixedInp.min = String(spec.min);
    fixedInp.step = String(spec.step);
  }

  const rawFixed = fixedInp?.value ?? '';
  const feeHint = document.getElementById('timedFixedFeeHint');
  if (feeHint) {
    if (rawFixed === '' || !Number.isFinite(Number(rawFixed))) {
      feeHint.textContent = '';
    } else {
      const fixedVal = Math.max(spec.min, Number(rawFixed));
      const netVal = estimateSellerReceivesUsd(fixedVal, 0.10);
      feeHint.textContent = `Buyer pays ${formatUsd(fixedVal)} → You receive ${formatUsd(netVal)}`;
    }
  }
}

function updateTimedSellPreviewText() {
  syncTimedSellModeFields();
  const el = document.getElementById('timedPreviewText');
  if (!el) return;

  const mode = document.getElementById('timedJobMode')?.value || 'specific_item';
  const targetItem = getSelectedTimedTargetItem();
  const pricingMode = document.getElementById('timedJobPricingMode')?.value || 'fixed';
  const rawFixed = document.getElementById('timedJobFixedPrice')?.value ?? '';
  const rawKeep = document.getElementById('timedJobKeepAtLeast')?.value ?? '';
  const sellTime = document.getElementById('timedJobSellTime')?.value || '';
  const rawWarmup = document.getElementById('timedJobWarmup')?.value ?? '';
  const rawMax = document.getElementById('timedJobMaxItems')?.value ?? '';
  const shutdownMode = document.getElementById('timedJobShutdownMode')?.value || 'auto_started_only';

  if (!sellTime || !rawMax) {
    el.textContent = 'Fill in the schedule fields above to preview when the server will start and sell.';
    return;
  }

  const maxItems = Math.max(1, Number(rawMax));
  const warmup = rawWarmup === '' ? 0 : Math.max(0, Number(rawWarmup));
  const keepAtLeast = rawKeep === '' ? 0 : Math.max(0, Number(rawKeep));
  const warmupTime = computeWarmupPreview(sellTime, warmup);
  const shutdownTxt =
    shutdownMode === 'never'
      ? 'keeps server running'
      : shutdownMode === 'always'
      ? 'turns server off after selling'
      : 'turns server back off if auto-started';

  let whatTxt;
  if (mode === 'specific_item') {
    const itemLabel = targetItem ? `&ldquo;${esc(targetItem)}&rdquo;` : 'selected item';
    const priceLabel =
      pricingMode === 'fixed'
        ? rawFixed !== '' && Number.isFinite(Number(rawFixed))
          ? `${esc(formatUsd(Math.max(0.03, Number(rawFixed))))} fixed`
          : 'fixed price'
        : 'auto 7d price';
    whatTxt = `<strong>${esc(maxItems.toLocaleString())}</strong> ${itemLabel} at <strong>${priceLabel}</strong>${
      keepAtLeast > 0 ? ` (keep ${keepAtLeast})` : ' (sell all)'
    }`;
  } else {
    whatTxt = `<strong>${esc(maxItems.toLocaleString())}</strong> rule-matched item(s)`;
  }

  el.innerHTML = `Server turns on at <strong>${esc(warmupTime)}</strong> &rarr; sells up to ${whatTxt} at <strong>${esc(
    sellTime
  )}</strong> &rarr; ${esc(shutdownTxt)}.`;
}

function renderTimedSells() {
  // Update OS auto-start checkbox label for Windows vs Linux (showing exact detected scheduler)
  const osLabel = document.getElementById('timedJobOsTaskLabel');
  if (osLabel) {
    const pInfo = state.timedSells?.platformInfo || state.update?.platform || null;
    if (pInfo?.schedulerLabel) {
      osLabel.textContent = `Register ${pInfo.schedulerLabel} job (${pInfo.osName} — turns server on even when app is closed)`;
    } else {
      osLabel.textContent = state.timedSells?.isLinux
        ? 'Register Linux systemd/cron auto-start task (turns server on even when app is closed)'
        : 'Register Windows Task Scheduler job (turns server on even when app is closed)';
    }
  }

  // Sync Account & Plugin dropdowns in the Timed Sell form
  const accSel = document.getElementById('timedJobAccount');
  if (accSel) {
    const prev = accSel.value || 'active';
    const saved = state.accounts?.accounts || [];
    accSel.innerHTML =
      '<option value="active">Active Account</option>' +
      '<option value="all">All Saved Accounts (Sequential)</option>' +
      saved.map((a) => `<option value="${esc(a.id)}">${esc(a.label || a.username || a.id)}</option>`).join('');
    if (Array.from(accSel.options).some((o) => o.value === prev)) accSel.value = prev;
  }

  const plugSel = document.getElementById('timedJobPlugin');
  if (plugSel && state.plugins.length > 0) {
    const prev = plugSel.value || state.plugins[0]?.id || 'banana';
    plugSel.innerHTML =
      state.plugins.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('') +
      '<option value="all">All Enabled Games</option>';
    if (Array.from(plugSel.options).some((o) => o.value === prev)) plugSel.value = prev;
  }

  // Sync unattended runner token availability note
  const unattendedSel = document.getElementById('timedJobUnattendedMode');
  const unattendedNote = document.getElementById('timedJobUnattendedNote');
  const rSupport = state.runnerTokenSupport;
  if (unattendedSel && unattendedNote) {
    const supported = Boolean(rSupport?.supported);
    Array.from(unattendedSel.options).forEach((opt) => {
      if (opt.value !== 'none') {
        opt.disabled = !supported;
      }
    });
    if (!supported && unattendedSel.value !== 'none') {
      unattendedSel.value = 'none';
    }
    if (rSupport) {
      unattendedNote.textContent = supported
        ? `Protected by ${rSupport.label || rSupport.backend}. Master Vault & Web UI stay locked while scoped jobs run.`
        : rSupport.reason || 'OS secure token storage unavailable on this platform; Mode 1 (unlocked vault) only.';
    }
  }

  // Apply saved last-used defaults once on initial load (leaving Schedule Name & Exact Item Name blank)
  if (!state.timedFormInitialized && state.config) {
    state.timedFormInitialized = true;
    resetTimedSellForm();
  } else {
    populateTimedItemDropdown({ preserveValue: true, fetchIfMissing: false });
    updateTimedSellPreviewText();
  }

  // Active timed run banner
  const activeRun = state.timedSells?.activeRun;
  const runBanner = document.getElementById('activeTimedRunBanner');
  if (runBanner) {
    runBanner.classList.toggle('hidden', !activeRun);
    if (activeRun) {
      document.getElementById('activeTimedRunTitle').textContent = `Timed Sell Active: ${activeRun.jobName}`;
      document.getElementById('activeTimedRunDesc').textContent = `${activeRun.phase.toUpperCase()} — ${
        activeRun.progressText || ''
      }`;
    }
  }

  const listEl = document.getElementById('timedJobsList');
  if (!listEl) return;
  const jobs = state.timedSells?.jobs || [];
  if (jobs.length === 0) {
    listEl.innerHTML =
      '<div class="empty-cell">No timed sell schedules yet. Create one on the left.</div>';
    return;
  }

  const accMap = Object.fromEntries((state.accounts?.accounts || []).map((a) => [a.id, a.label || a.username]));
  const plugMap = Object.fromEntries(state.plugins.map((p) => [p.id, p.name]));
  const freqLabels = { daily: 'Every Day', weekdays: 'Weekdays', weekends: 'Weekends', once: 'One Time' };
  const shutLabels = {
    auto_started_only: 'Auto-off if started for job',
    always: 'Always turns server off',
    never: 'Stays running',
  };

  listEl.innerHTML = jobs
    .map((j) => {
      const accLabel =
        j.accountId === 'all' ? 'All Saved Accounts' : j.accountId === 'active' ? 'Active Account' : accMap[j.accountId] || j.accountId;
      const gameLabel = j.pluginId === 'all' ? 'All Enabled Games' : plugMap[j.pluginId] || j.pluginId;
      const osPrefix = state.timedSells?.isLinux ? 'Linux' : 'Windows';
      const winBadge = j.windowsTask?.synced
        ? `<span class="plan-badge auto">${osPrefix} Auto-Start ${esc(j.warmupTime)}</span>`
        : j.autoStartWithWindowsTask && j.enabled
        ? `<span class="plan-badge hold" title="${esc(j.windowsTask?.error || '')}">Task Pending</span>`
        : '<span class="tag-badge">In-App Only</span>';

      const targetSummary =
        j.mode === 'specific_item'
          ? `<strong>${Number(j.maxItems || 0).toLocaleString()}</strong> &ldquo;${esc(j.targetItemName)}&rdquo; at <strong>${
              j.pricingMode === 'fixed' ? `${esc(formatUsd(j.fixedPriceUsd))} fixed` : 'auto 7d price'
            }</strong>`
          : `<strong>${Number(j.maxItems || 0).toLocaleString()}</strong> ${esc(gameLabel)} item(s)`;

      const unattendedBadge =
        j.unattendedMode === 'list_and_confirm'
          ? '<span class="tag-badge" style="color:var(--green)">Unattended: List + Confirm</span>'
          : j.unattendedMode === 'list_only'
          ? '<span class="tag-badge" style="color:var(--accent)">Unattended: List Only</span>'
          : '<span class="tag-badge">Vault Unlock Required</span>';

      return `
        <div class="timed-job-card ${j.enabled ? '' : 'disabled'}">
          <div style="display:flex; justify-content:space-between; align-items:flex-start; gap:8px; flex-wrap:wrap">
            <div>
              <strong>${esc(j.name)}</strong>
              <div class="muted" style="margin-top:2px">
                Turns on <strong>${esc(j.warmupTime)}</strong> &rarr; Sells up to ${targetSummary} at <strong>${esc(
        j.sellTime
      )}</strong> (${esc(freqLabels[j.frequency] || j.frequency)})
              </div>
            </div>
            ${winBadge}
          </div>
          <div class="badges-row">
            <span class="tag-badge">${j.mode === 'specific_item' ? 'Specific Item' : 'Plugin Rules'}</span>
            <span class="tag-badge">Account: ${esc(accLabel)}</span>
            ${j.mode === 'specific_item' ? `<span class="tag-badge">Keep: ${Number(j.keepAtLeast || 0)}</span>` : ''}
            ${unattendedBadge}
            <span class="tag-badge">${esc(shutLabels[j.shutdownMode] || j.shutdownMode)}</span>
            ${j.enabled ? '<span class="plan-badge auto">Enabled</span>' : '<span class="tag-badge">Paused</span>'}
          </div>
          ${
            j.lastRunAt
              ? `<div class="muted" style="${
                  /fail|error|partial/i.test(String(j.lastRunStatus || '')) ? 'color:#ffa198' : ''
                }">Last run ${new Date(j.lastRunAt).toLocaleString()} (${esc(j.lastRunStatus || '')}): ${esc(
                  j.lastRunSummary || ''
                )}</div>`
              : ''
          }
          <div class="btn-row" style="margin-top:4px">
            <button type="button" class="btn primary btn-sm btn-timed-run" data-id="${esc(j.id)}" ${
        activeRun ? 'disabled' : ''
      }>Run Now</button>
            <button type="button" class="btn secondary btn-sm btn-timed-toggle" data-id="${esc(j.id)}">${
        j.enabled ? 'Pause' : 'Enable'
      }</button>
            <button type="button" class="btn secondary btn-sm btn-timed-edit" data-id="${esc(j.id)}">Edit</button>
            <button type="button" class="btn danger btn-sm btn-timed-del" data-id="${esc(j.id)}">Delete</button>
          </div>
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll('.btn-timed-run').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await api(`/api/timed-sells/${encodeURIComponent(btn.dataset.id)}/run-now`, { method: 'POST' });
        toast('Started timed sell job now!', 'info');
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });

  listEl.querySelectorAll('.btn-timed-toggle').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const job = jobs.find((x) => x.id === btn.dataset.id);
      if (!job) return;
      try {
        const res = await api('/api/timed-sells', {
          method: 'POST',
          body: JSON.stringify({ ...job, enabled: !job.enabled }),
        });
        state.timedSells = res.timedSells;
        renderTopAndSidebar();
        renderTimedSells();
        toast(job.enabled ? 'Paused schedule & removed Windows task.' : 'Enabled schedule & synced Windows task.', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });

  listEl.querySelectorAll('.btn-timed-edit').forEach((btn) => {
    btn.addEventListener('click', () => {
      const job = jobs.find((x) => x.id === btn.dataset.id);
      if (!job) return;
      document.getElementById('timedJobId').value = job.id;
      document.getElementById('timedJobName').value = job.name;
      document.getElementById('timedJobMode').value = job.mode || 'plugin_rules';
      document.getElementById('timedJobAccount').value = job.accountId || 'active';
      document.getElementById('timedJobPlugin').value = job.pluginId || 'banana';
      populateTimedItemDropdown({ forcedValue: job.targetItemName || '', fetchIfMissing: true });
      document.getElementById('timedJobPricingMode').value = job.pricingMode || 'fixed';
      const editSpec = getCurrencyInputSpec();
      document.getElementById('timedJobFixedPrice').value = Number(job.fixedPriceUsd || editSpec.min).toFixed(editSpec.decimals);
      document.getElementById('timedJobKeepAtLeast').value = job.keepAtLeast ?? 0;
      document.getElementById('timedJobMaxItems').value = job.maxItems || 100;
      document.getElementById('timedJobFrequency').value = job.frequency || 'daily';
      document.getElementById('timedJobSellTime').value = job.sellTime || '11:00';
      document.getElementById('timedJobWarmup').value = job.warmupMinutes ?? 5;
      document.getElementById('timedJobShutdownMode').value = job.shutdownMode || 'auto_started_only';
      const unSel = document.getElementById('timedJobUnattendedMode');
      if (unSel) unSel.value = job.unattendedMode || 'none';
      document.getElementById('timedJobWindowsTask').checked = job.autoStartWithWindowsTask !== false;
      document.getElementById('timedJobEnabled').checked = job.enabled !== false;
      document.getElementById('timedFormHeading').textContent = `Edit Schedule: ${job.name}`;
      document.getElementById('btnTimedResetForm').classList.remove('hidden');
      updateTimedSellPreviewText();
    });
  });

  listEl.querySelectorAll('.btn-timed-del').forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (!window.confirm('Delete this timed sell schedule and its Windows Scheduled Task?')) return;
      try {
        const res = await api(`/api/timed-sells/${encodeURIComponent(btn.dataset.id)}`, { method: 'DELETE' });
        state.timedSells = res.timedSells;
        renderTopAndSidebar();
        renderTimedSells();
        toast('Deleted timed sell schedule.', 'info');
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  });
}

function renderUpdateStatus() {
  const u = state.update;
  if (!u) return;

  const verEl = document.getElementById('appVersionLabel');
  const hintEl = document.getElementById('updateStatusHint');
  const checkBtn = document.getElementById('btnCheckUpdates');
  const banner = document.getElementById('updateBanner');
  const titleEl = document.getElementById('updateBannerTitle');
  const descEl = document.getElementById('updateBannerDesc');
  const linkEl = document.getElementById('updateBannerLink');
  const applyBtn = document.getElementById('btnApplyUpdate');
  const restartBtn = document.getElementById('btnRestartAfterUpdate');

  verEl.textContent = u.localCommit ? `v${u.localVersion} (${u.localCommit})` : `v${u.localVersion}`;
  if (u.platform?.osName) {
    verEl.title = `${u.platform.osName} · ${u.platform.schedulerLabel || ''}${
      u.updateMethod === 'archive' ? ' (ZIP/Archive updater)' : ''
    }`;
  }
  const sysSumEl = document.getElementById('settingsSystemSummary');
  if (sysSumEl) {
    const parts = [
      u.localCommit ? `Version v${u.localVersion} (${u.localCommit})` : `Version v${u.localVersion}`,
      u.platform?.osName || null,
      u.platform?.schedulerLabel || null,
      u.updateAvailable ? `Update available (${u.remoteCommit || u.remoteVersion})` : u.checkedAt ? 'Up to date' : null,
    ].filter(Boolean);
    sysSumEl.textContent = parts.join(' · ');
  }

  if (u.checking) {
    checkBtn.disabled = true;
    checkBtn.textContent = 'Checking...';
    hintEl.textContent = 'Checking GitHub...';
  } else {
    checkBtn.disabled = false;
    checkBtn.textContent = 'Check Updates';
    if (u.appliedNeedsRestart) {
      hintEl.textContent = 'Restart required';
    } else if (u.updateAvailable) {
      hintEl.textContent = `Update: ${u.remoteCommit || u.remoteVersion}`;
    } else if (u.checkedAt) {
      hintEl.textContent = 'Up to date';
    } else {
      hintEl.textContent = 'Manual check';
    }
  }

  const showBanner = (u.updateAvailable || u.appliedNeedsRestart) && !state.updateDismissed;
  banner.classList.toggle('hidden', !showBanner);
  banner.classList.toggle('error-triggered', u.triggerReason === 'steam_error' && !u.appliedNeedsRestart);

  if (showBanner) {
    linkEl.href = safeHttpsUrl(u.repoUrl) || 'https://github.com/derrrene/steam-auto-seller';
    if (u.appliedNeedsRestart) {
      titleEl.textContent = `Update installed (${u.localCommit || `v${u.localVersion}`})`;
      descEl.textContent = 'Restart the server to load the updated files.';
      applyBtn.classList.add('hidden');
      restartBtn.classList.remove('hidden');
    } else {
      const prefix =
        u.triggerReason === 'steam_error'
          ? 'Steam interface error detected — update available'
          : 'Update available';
      titleEl.textContent = `${prefix} (${u.remoteCommit || `v${u.remoteVersion}`})`;
      const commitSummary = u.latestCommitMessage ? `Latest: "${u.latestCommitMessage}"` : '';
      const errNote = u.steamErrorContext ? `Triggered by ${u.steamErrorContext}. ` : '';
      const osTag = u.platform?.osName ? ` (${u.platform.osName})` : '';
      descEl.textContent = `${errNote}${commitSummary}${osTag}`.trim();
      applyBtn.classList.remove('hidden');
      applyBtn.disabled = Boolean(u.applying);
      applyBtn.textContent = u.applying ? 'Installing...' : 'Install Update';
      restartBtn.classList.add('hidden');
    }
  }
}

function appendLogEntry(entry) {
  const consoleEl = document.getElementById('liveLogConsole');
  const line = document.createElement('div');
  line.className = `log-line log-${entry.level || 'info'}`;
  line.innerHTML = `<span class="log-time">${esc(entry.timestamp.slice(11, 19))}</span><span class="log-cat">[${esc(
    entry.category
  )}]</span><span class="log-msg">${esc(entry.message)}</span>`;
  consoleEl.appendChild(line);
  while (consoleEl.children.length > 150) {
    consoleEl.removeChild(consoleEl.firstChild);
  }
  consoleEl.scrollTop = consoleEl.scrollHeight;
}

// --- Event Listeners ---
document.getElementById('toggleDryRun').addEventListener('change', async (e) => {
  const dryRun = e.target.checked;
  if (!dryRun && !state.config?.general?.demoMode) {
    const confirmed = window.confirm(
      'Disable Dry-Run Mode and switch to LIVE SELLING?\n\nClicking "Sell Selected" will create REAL Steam Community Market listings on your account.'
    );
    if (!confirmed) {
      e.target.checked = true;
      return;
    }
  }
  await api('/api/config', { method: 'POST', body: JSON.stringify({ general: { dryRun } }) });
  await refreshFullState();
});

async function setAutoSellEnabled(enabled) {
  try {
    await api('/api/config', { method: 'POST', body: JSON.stringify({ general: { autoSellEnabled: enabled } }) });
    await refreshFullState();
    toast(
      enabled
        ? 'Rule-Based Auto-Sell turned ON.'
        : 'Rule-Based Auto-Sell turned OFF (Inventory, Direct Sell, and Specific-Item Timed Sells still work).',
      'info'
    );
  } catch (err) {
    toast(err.message, 'error');
  }
}

document.getElementById('toggleAutoSell')?.addEventListener('change', (e) => {
  setAutoSellEnabled(e.target.checked);
});
document.getElementById('btnEnableAutoSellFromOverview')?.addEventListener('click', () => setAutoSellEnabled(true));
document.getElementById('btnEnableAutoSellFromPlugins')?.addEventListener('click', () => setAutoSellEnabled(true));

document.getElementById('toggleDemoMode').addEventListener('change', async (e) => {
  const demoMode = e.target.checked;
  await api('/api/config', { method: 'POST', body: JSON.stringify({ general: { demoMode } }) });
  await refreshFullState();
  toast(demoMode ? 'Demo Inventory Mode ON' : 'Demo Mode OFF', 'info');
  if (activeTab === 'inventory' && (demoMode || state.steam?.status === 'connected')) {
    triggerLoadInventory(true);
  }
});

document.getElementById('btnSidebarConnect').addEventListener('click', async () => {
  const hasSaved = Boolean(state.account?.hasRefreshToken || state.account?.hasPassword);
  if (!hasSaved) {
    openSettingsSubtab('accounts');
    return;
  }
  try {
    await api('/api/steam/connect', { method: 'POST', body: JSON.stringify({}) });
    toast('Connecting to Steam...', 'info');
  } catch (err) {
    toast(err.message, 'error');
    openSettingsSubtab('accounts');
  }
});

document.getElementById('btnRefreshWallet').addEventListener('click', async () => {
  const btn = document.getElementById('btnRefreshWallet');
  btn.disabled = true;
  btn.textContent = '...';
  try {
    const res = await api('/api/steam/refresh-wallet', { method: 'POST' });
    state.steam = res.steam;
    if (res.config) state.config = res.config;
    renderTopAndSidebar();
    renderScanResults();
    renderInventoryExplorer();
    renderPlugins();
    toast(
      `Synced wallet: ${res.steam.walletFormatted || '—'} (${state.config.general.currencyCode})`,
      'success'
    );
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Sync';
  }
});

function openSettingsSubtab(subtab = 'accounts') {
  document.querySelector('.nav-btn[data-tab="setup"]')?.click();
  document.querySelectorAll('.settings-tab-btn').forEach((btn) => {
    const isActive = btn.dataset.settingsTab === subtab;
    btn.classList.toggle('active', isActive);
    btn.setAttribute('aria-selected', isActive ? 'true' : 'false');
  });
  document.querySelectorAll('.settings-subpanel').forEach((panel) => {
    panel.classList.toggle('active', panel.id === `settings-panel-${subtab}`);
  });
}

function renderGeneralSettings() {
  const cfg = state.config;
  if (!cfg) return;
  const g = cfg.general || {};
  const conf = cfg.confirmation || {};
  const pr = cfg.pricing || {};
  const steam = state.steam || {};
  const cur = getActiveCurrency();
  const spec = getCurrencyInputSpec();
  const symText = cur.symbol.trim() || cur.code;

  const setCheck = (id, val) => {
    const el = document.getElementById(id);
    if (el && document.activeElement !== el) el.checked = Boolean(val);
  };
  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el && document.activeElement !== el) el.value = String(val);
  };

  setCheck('settingsDryRun', g.dryRun);
  setCheck('settingsAutoSellEnabled', g.autoSellEnabled !== false);
  setCheck('settingsDemoMode', g.demoMode);
  setCheck('settingsAutoConfirm', conf.autoConfirmEnabled);
  setCheck('settingsOwnListingsOnly', conf.onlyAutoConfirmOwnListings !== false);
  setCheck('settingsAutoSchedule', g.autoScheduleEnabled);
  setCheck('settingsTrimOutliers', pr.trimOutliers);

  const capSym = document.getElementById('settingsCapSym');
  if (capSym) capSym.textContent = symText;
  document.querySelectorAll('.settings-cur-sym').forEach((el) => {
    el.textContent = symText;
  });

  const curSel = document.getElementById('settingsCurrency');
  if (curSel && state.currencies.length > 0) {
    if (curSel.options.length === 0) {
      curSel.innerHTML = state.currencies
        .map((c) => `<option value="${c.id}">${esc(c.code)} (${esc(c.symbol.trim())})</option>`)
        .join('');
    }
    if (document.activeElement !== curSel) curSel.value = String(cur.id);
    curSel.disabled = steam.status === 'connected' && Boolean(g.currencyAutoDetected);
  }
  const curHint = document.getElementById('settingsCurrencyHint');
  if (curHint) {
    curHint.textContent =
      steam.status === 'connected' && g.currencyAutoDetected
        ? `Auto-detected from your connected Steam Wallet (${cur.code}).`
        : 'Select display currency (automatically synced when connected to Steam).';
  }

  const capInp = document.getElementById('settingsConfirmCap');
  if (capInp) {
    capInp.min = String(spec.capMin);
    capInp.step = String(spec.capStep);
    if (document.activeElement !== capInp) {
      capInp.value = Number(conf.autoConfirmMaxUsd ?? 1.0).toFixed(spec.decimals);
    }
  }
  setVal('settingsConfirmPollSec', conf.confirmPollIntervalSeconds ?? 20);
  setVal('settingsScheduleMins', g.scheduleIntervalMinutes ?? 30);
  setVal('settingsMaxListings', g.maxListingsPerRun ?? 25);
  setVal('settingsListingDelayMs', g.listingDelayMs ?? 2500);
  setVal('settingsPriceDelayMs', g.priceLookupDelayMs ?? 3200);
  setVal('settingsPriceCacheMins', g.priceCacheTtlMinutes ?? 30);

  const normalizedStrat = pr.defaultStrategy === 'undercut_lowest' ? 'lowest_undercut' : pr.defaultStrategy || 'week_max';
  setVal('settingsDefaultStrategy', normalizedStrat);
  setVal('settingsLookbackDays', pr.lookbackDays ?? 7);
  setVal('settingsUndercutCents', pr.undercutCents ?? 1);

  const minInp = document.getElementById('settingsMinBuyerPrice');
  if (minInp) {
    minInp.min = String(spec.min);
    minInp.step = String(spec.step);
    if (document.activeElement !== minInp) {
      minInp.value = Number(pr.minBuyerPriceUsd ?? spec.min).toFixed(spec.decimals);
    }
  }
  const maxInp = document.getElementById('settingsMaxAutoSellPrice');
  if (maxInp) {
    maxInp.min = String(spec.min);
    maxInp.step = String(spec.capStep);
    if (document.activeElement !== maxInp) {
      maxInp.value = Number(pr.maxAutoSellPriceUsd ?? 15.0).toFixed(spec.decimals);
    }
  }
}

document.querySelectorAll('.settings-tab-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    openSettingsSubtab(btn.dataset.settingsTab || 'accounts');
  });
});

document.getElementById('btnOpenGeneralSettings')?.addEventListener('click', () => {
  openSettingsSubtab('general');
});

document.getElementById('topCapBadge')?.addEventListener('click', () => {
  openSettingsSubtab('general');
});

document.getElementById('btnSettingsCheckUpdates')?.addEventListener('click', () => {
  document.getElementById('btnCheckUpdates')?.click();
});

function renderVerifyFilesReport(report) {
  const box = document.getElementById('verifyFilesResultBox');
  if (!box || !report) return;

  const checks = Array.isArray(report.checks) ? report.checks : [];
  const headerBadge =
    report.overallStatus === 'ok'
      ? '<span class="plan-badge auto">ALL FILES HEALTHY</span>'
      : report.overallStatus === 'warn'
      ? '<span class="plan-badge hold">ACTION RECOMMENDED</span>'
      : '<span class="plan-badge err">ISSUES DETECTED</span>';

  const rowsHtml = checks
    .map((chk) => {
      const badgeClass = chk.status === 'ok' ? 'auto' : chk.status === 'warn' ? 'hold' : 'err';
      const badgeLabel = chk.status === 'ok' ? 'OK' : chk.status === 'warn' ? 'WARN' : 'ERROR';
      return `
        <div class="verify-check-row ${esc(chk.status)}">
          <div>
            <div style="font-weight:600">${esc(chk.label)}</div>
            <div class="muted" style="font-size:12px; margin-top:2px">${esc(chk.summary || '')}</div>
            ${chk.details ? `<div class="verify-check-detail">${esc(chk.details)}</div>` : ''}
          </div>
          <span class="plan-badge ${badgeClass}">${badgeLabel}</span>
        </div>
      `;
    })
    .join('');

  box.innerHTML = `
    <div style="display:flex; align-items:center; justify-content:space-between; gap:10px; flex-wrap:wrap">
      <div style="display:flex; align-items:center; gap:8px; flex-wrap:wrap">
        ${headerBadge}
        <span class="muted" style="font-size:12px">Checked ${checks.length} areas in ${Number(report.durationMs || 0)}ms</span>
      </div>
      <div class="btn-row">
        ${
          report.canRepair
            ? '<button type="button" class="btn primary btn-sm" id="btnRepairInstalledFiles">Repair App Files (Keeps Data)</button>'
            : ''
        }
        ${
          report.needsRestart
            ? '<button type="button" class="btn success btn-sm" id="btnVerifyRestartServer">Restart Server Now</button>'
            : ''
        }
        <button type="button" class="btn secondary btn-sm" id="btnHideVerifyReport">Close</button>
      </div>
    </div>
    ${rowsHtml}
  `;
  box.classList.remove('hidden');

  document.getElementById('btnHideVerifyReport')?.addEventListener('click', () => {
    box.classList.add('hidden');
  });

  document.getElementById('btnVerifyRestartServer')?.addEventListener('click', async () => {
    try {
      await api('/api/updates/restart', { method: 'POST', body: JSON.stringify({}) });
      toast('Restarting server... page will reload in a few seconds.', 'info');
      setTimeout(() => window.location.reload(), 3500);
    } catch (err) {
      toast(err.message, 'error');
    }
  });

  document.getElementById('btnRepairInstalledFiles')?.addEventListener('click', async () => {
    const repBtn = document.getElementById('btnRepairInstalledFiles');
    if (
      !window.confirm(
        'Restore any modified or corrupted application files to the clean installed version?\n\nYour encrypted vault, accounts, settings, and history inside data/ will NOT be touched.'
      )
    ) {
      return;
    }
    if (repBtn) {
      repBtn.disabled = true;
      repBtn.textContent = 'Repairing...';
    }
    try {
      const res = await api('/api/system/repair-files', { method: 'POST', body: JSON.stringify({}) });
      if (res.verification) renderVerifyFilesReport(res.verification);
      toast('App files repaired cleanly! Restart server if prompted.', 'success');
    } catch (err) {
      toast(`Repair failed: ${err.message}`, 'error');
      if (repBtn) {
        repBtn.disabled = false;
        repBtn.textContent = 'Repair App Files (Keeps Data)';
      }
    }
  });
}

document.getElementById('btnVerifyFiles')?.addEventListener('click', async () => {
  const btn = document.getElementById('btnVerifyFiles');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Verifying...';
  }
  try {
    const res = await api('/api/system/verify-files', { method: 'POST', body: JSON.stringify({}) });
    renderVerifyFilesReport(res.report);
    if (res.report?.overallStatus === 'ok') {
      toast('All installed files verified healthy — 0 issues found!', 'success');
    } else if (res.report?.needsRestart) {
      toast('App files on disk are newer than the running server — click Restart Server Now.', 'error');
    } else {
      toast(`File verification found ${res.report?.issues?.length || 1} issue(s). See details below.`, 'error');
    }
  } catch (err) {
    if (/API endpoint not found/i.test(String(err.message || ''))) {
      toast(
        'Running server is outdated (older than files on disk). Quit & reopen Steam Auto-Seller from the system tray so it loads the new version!',
        'error'
      );
    } else {
      toast(`Verify failed: ${err.message}`, 'error');
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Verify Installed Files';
    }
  }
});

document.getElementById('generalSettingsForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = document.getElementById('btnSaveGeneralSettings');
  const nextDryRun = Boolean(document.getElementById('settingsDryRun')?.checked);
  const nextDemoMode = Boolean(document.getElementById('settingsDemoMode')?.checked);
  const prevDryRun = Boolean(state.config?.general?.dryRun);

  if (prevDryRun && !nextDryRun && !nextDemoMode) {
    const confirmed = window.confirm(
      'Disable Dry-Run Mode and switch to LIVE SELLING?\n\nSelling actions will create REAL Steam Community Market listings on your account.'
    );
    if (!confirmed) {
      document.getElementById('settingsDryRun').checked = true;
      return;
    }
  }

  const curSel = document.getElementById('settingsCurrency');
  const generalPatch = {
    dryRun: nextDryRun,
    autoSellEnabled: Boolean(document.getElementById('settingsAutoSellEnabled')?.checked),
    demoMode: nextDemoMode,
    autoScheduleEnabled: Boolean(document.getElementById('settingsAutoSchedule')?.checked),
    scheduleIntervalMinutes: Number(document.getElementById('settingsScheduleMins')?.value || 30),
    maxListingsPerRun: Number(document.getElementById('settingsMaxListings')?.value || 25),
    listingDelayMs: Number(document.getElementById('settingsListingDelayMs')?.value || 2500),
    priceLookupDelayMs: Number(document.getElementById('settingsPriceDelayMs')?.value || 3200),
    priceCacheTtlMinutes: Number(document.getElementById('settingsPriceCacheMins')?.value || 30),
  };
  if (curSel && !curSel.disabled && curSel.value) {
    generalPatch.currency = Number(curSel.value);
  }

  const payload = {
    general: generalPatch,
    confirmation: {
      autoConfirmEnabled: Boolean(document.getElementById('settingsAutoConfirm')?.checked),
      autoConfirmMaxUsd: Number(document.getElementById('settingsConfirmCap')?.value || 1.0),
      confirmPollIntervalSeconds: Number(document.getElementById('settingsConfirmPollSec')?.value || 20),
      onlyAutoConfirmOwnListings: Boolean(document.getElementById('settingsOwnListingsOnly')?.checked),
    },
    pricing: {
      defaultStrategy: document.getElementById('settingsDefaultStrategy')?.value || 'week_max',
      lookbackDays: Number(document.getElementById('settingsLookbackDays')?.value || 7),
      undercutCents: Number(document.getElementById('settingsUndercutCents')?.value || 1),
      minBuyerPriceUsd: Number(document.getElementById('settingsMinBuyerPrice')?.value || 0.03),
      maxAutoSellPriceUsd: Number(document.getElementById('settingsMaxAutoSellPrice')?.value || 15.0),
      trimOutliers: Boolean(document.getElementById('settingsTrimOutliers')?.checked),
    },
  };

  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Saving...';
  }
  try {
    await api('/api/config', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    await refreshFullState();
    toast('Saved General & Selling settings!', 'success');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Save General & Selling Settings';
    }
  }
});

document.getElementById('btnSaveQuickSettings').addEventListener('click', async () => {
  try {
    const curSel = document.getElementById('selectCurrency');
    const generalPatch = {
      autoScheduleEnabled: document.getElementById('toggleAutoSchedule').checked,
      scheduleIntervalMinutes: Number(document.getElementById('inputScheduleMins').value || 30),
    };
    if (curSel && !curSel.disabled && curSel.value) {
      generalPatch.currency = Number(curSel.value);
    }
    await api('/api/config', {
      method: 'POST',
      body: JSON.stringify({
        general: generalPatch,
        confirmation: {
          autoConfirmEnabled: document.getElementById('toggleAutoConfirm').checked,
          autoConfirmMaxUsd: Number(document.getElementById('inputConfirmCap').value || 1.0),
        },
      }),
    });
    await refreshFullState();
    toast('Saved schedule, currency & safety cap controls!', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
});

document.getElementById('btnQuickScan').addEventListener('click', async () => {
  const btn = document.getElementById('btnQuickScan');
  btn.disabled = true;
  btn.textContent = 'Scanning...';
  try {
    const res = await api('/api/scan', { method: 'POST', body: JSON.stringify({}) });
    state.lastScan = res.scan;
    state.selectedAssetIds = new Set((res.scan.matched || []).map((m) => String(m.assetId)));
    document.getElementById('chkSelectAll').checked = true;
    renderTopAndSidebar();
    renderScanResults();
    toast(`Scan finished: ${res.scan.matched.length} item(s) matched`, 'success');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Scan & Preview';
  }
});

document.getElementById('chkSelectAll').addEventListener('change', (e) => {
  const checked = e.target.checked;
  state.selectedAssetIds.clear();
  if (checked && state.lastScan?.matched) {
    for (const item of state.lastScan.matched) {
      state.selectedAssetIds.add(String(item.assetId));
    }
  }
  renderScanResults();
});

document.getElementById('btnSellSelected').addEventListener('click', async () => {
  const ids = Array.from(state.selectedAssetIds);
  if (ids.length === 0) return;

  const dryRun = Boolean(state.config?.general?.dryRun);
  const demoMode = Boolean(state.config?.general?.demoMode);
  if (!dryRun && !demoMode) {
    const ok = window.confirm(`List ${ids.length} item(s) LIVE on the Steam Community Market now?`);
    if (!ok) return;
  }

  clearSellErrorBanner('dashboardSellErrorBanner');
  try {
    const res = await api('/api/sell', {
      method: 'POST',
      body: JSON.stringify({ assetIds: ids }),
    });
    state.history = res.history;
    state.confirmations = res.confirmations;
    renderTopAndSidebar();
    renderConfirmations();
    renderHistory();

    const failures = extractSellErrors(res.result);
    const processed = Number(res.result?.processedCount || 0);
    if (failures.length > 0) {
      showSellErrorBanner('dashboardSellErrorBanner', {
        title:
          processed > 0
            ? `Listed ${processed.toLocaleString()} item(s), but ${failures.length} failed to sell:`
            : `Failed to sell ${failures.length} item(s):`,
        errors: failures,
      });
      const firstReason = failures[0].error || 'Unknown error';
      toast(
        processed > 0
          ? `Listed ${processed.toLocaleString()} item(s), but ${failures.length} failed: ${firstReason}`
          : `Could not sell (${failures.length} failed): ${firstReason}`,
        'error'
      );
    } else {
      toast(
        dryRun
          ? `Simulated ${processed} item(s) in Dry-Run Mode.`
          : `Processed ${processed} item(s)! Check Confirmations & History.`,
        'success'
      );
    }
  } catch (err) {
    showSellErrorBanner('dashboardSellErrorBanner', {
      title: 'Could not start sell:',
      errors: [{ itemName: 'Sell Batch', error: err.message }],
    });
    toast(`Sell failed: ${err.message}`, 'error');
  }
});

document.getElementById('btnStopSelling').addEventListener('click', async () => {
  await api('/api/sell/stop', { method: 'POST' });
  toast('Stopping current selling batch...', 'info');
});

document.getElementById('btnRefreshConfirmations').addEventListener('click', async () => {
  try {
    const res = await api('/api/confirmations/check', { method: 'POST' });
    state.confirmations = res.confirmations;
    state.history = res.history;
    renderTopAndSidebar();
    renderConfirmations();
    renderHistory();
    toast('Checked Steam mobile confirmations.', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
});

document.getElementById('btnClearHistory').addEventListener('click', async () => {
  const res = await api('/api/history', { method: 'DELETE' });
  state.history = res.history;
  renderTopAndSidebar();
  renderHistory();
  toast('Cleared history.', 'info');
});

// Sidebar Account Switcher
document.getElementById('sidebarAccountSelect').addEventListener('change', async (e) => {
  const val = e.target.value;
  if (val === '__add_new__') {
    state.editingAccountId = '__new__';
    renderAccountForm();
    openSettingsSubtab('accounts');
    return;
  }
  if (!val || val === state.accounts?.activeAccountId) return;
  try {
    await api(`/api/accounts/${encodeURIComponent(val)}/select`, {
      method: 'POST',
      body: JSON.stringify({ autoConnect: true }),
    });
    state.editingAccountId = null;
    await refreshFullState();
    toast('Switched Steam account!', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
});

// Multi-account setup form
document.getElementById('btnNewAccountMode').addEventListener('click', () => {
  state.editingAccountId = '__new__';
  renderAccountForm();
  document.getElementById('credLabel')?.focus();
});

document.getElementById('credentialsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const editId = document.getElementById('credEditingId').value;
  const payload = {
    label: document.getElementById('credLabel').value.trim(),
    username: document.getElementById('credUsername').value.trim(),
  };
  const pw = document.getElementById('credPassword').value;
  const ss = document.getElementById('credSharedSecret').value.trim();
  const is = document.getElementById('credIdentitySecret').value.trim();
  if (pw) payload.password = pw;
  if (ss) payload.sharedSecret = ss;
  if (is) payload.identitySecret = is;

  try {
    if (editId === '__new__') {
      await api('/api/accounts', { method: 'POST', body: JSON.stringify({ ...payload, setActive: true }) });
      state.editingAccountId = null;
      toast('Added new Steam account!', 'success');
    } else if (editId) {
      await api(`/api/accounts/${encodeURIComponent(editId)}`, { method: 'POST', body: JSON.stringify(payload) });
      toast('Saved account changes!', 'success');
    } else {
      await api('/api/account/credentials', { method: 'POST', body: JSON.stringify(payload) });
      toast('Saved Steam account locally!', 'success');
    }
    document.getElementById('credPassword').value = '';
    document.getElementById('credSharedSecret').value = '';
    document.getElementById('credIdentitySecret').value = '';
    await refreshFullState();
  } catch (err) {
    toast(err.message, 'error');
  }
});

// Timed Sells form listeners
[
  'timedJobMode',
  'timedJobTargetItem',
  'timedJobTargetItemCustom',
  'timedJobPricingMode',
  'timedJobFixedPrice',
  'timedJobKeepAtLeast',
  'timedJobSellTime',
  'timedJobWarmup',
  'timedJobMaxItems',
  'timedJobShutdownMode',
].forEach((id) => {
  document.getElementById(id)?.addEventListener('input', updateTimedSellPreviewText);
  document.getElementById(id)?.addEventListener('change', updateTimedSellPreviewText);
});

document.getElementById('timedJobPlugin')?.addEventListener('change', () => {
  populateTimedItemDropdown({ forcedValue: '', preserveValue: false, fetchIfMissing: true });
  updateTimedSellPreviewText();
});

function resetTimedSellForm() {
  const d = state.config?.timedSellDefaults || null;
  document.getElementById('timedJobId').value = '';
  // Schedule Name & Exact Item Name are ALWAYS blank (never carried over from last used)
  document.getElementById('timedJobName').value = '';
  document.getElementById('timedJobMode').value = d?.mode || 'specific_item';

  const accSel = document.getElementById('timedJobAccount');
  if (accSel && d?.accountId && Array.from(accSel.options).some((o) => o.value === d.accountId)) {
    accSel.value = d.accountId;
  }

  const plugSel = document.getElementById('timedJobPlugin');
  if (plugSel && d?.pluginId && Array.from(plugSel.options).some((o) => o.value === d.pluginId)) {
    plugSel.value = d.pluginId;
  }

  populateTimedItemDropdown({ forcedValue: '', preserveValue: false, fetchIfMissing: true });

  document.getElementById('timedJobPricingMode').value = d?.pricingMode || 'fixed';
  const resetSpec = getCurrencyInputSpec();
  document.getElementById('timedJobFixedPrice').value =
    d?.fixedPriceUsd !== undefined && d?.fixedPriceUsd !== null ? Number(d.fixedPriceUsd).toFixed(resetSpec.decimals) : '';
  document.getElementById('timedJobKeepAtLeast').value =
    d?.keepAtLeast !== undefined && d?.keepAtLeast !== null ? String(d.keepAtLeast) : '';
  document.getElementById('timedJobMaxItems').value =
    d?.maxItems !== undefined && d?.maxItems !== null ? String(d.maxItems) : '';
  document.getElementById('timedJobSellTime').value = d?.sellTime || '';
  document.getElementById('timedJobWarmup').value =
    d?.warmupMinutes !== undefined && d?.warmupMinutes !== null ? String(d.warmupMinutes) : '';
  document.getElementById('timedJobFrequency').value = d?.frequency || 'daily';
  document.getElementById('timedJobShutdownMode').value = d?.shutdownMode || 'auto_started_only';
  const unSelReset = document.getElementById('timedJobUnattendedMode');
  if (unSelReset) {
    const defUn = d?.unattendedMode || 'none';
    unSelReset.value = state.runnerTokenSupport?.supported ? defUn : 'none';
  }
  document.getElementById('timedJobWindowsTask').checked = d ? d.autoStartWithWindowsTask !== false : true;
  document.getElementById('timedJobEnabled').checked = d ? d.enabled !== false : true;
  document.getElementById('timedFormHeading').textContent = 'Create Timed Sell Schedule';
  document.getElementById('btnTimedResetForm').classList.add('hidden');
  updateTimedSellPreviewText();
}

document.getElementById('btnTimedResetForm').addEventListener('click', resetTimedSellForm);

document.getElementById('timedSellForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const mode = document.getElementById('timedJobMode').value;
  const targetItemName = getSelectedTimedTargetItem();
  if (mode === 'specific_item' && !targetItemName) {
    toast('Select an item from the Exact Item Name dropdown first.', 'error');
    return;
  }
  const pricingMode = document.getElementById('timedJobPricingMode').value;
  const rawFixed = document.getElementById('timedJobFixedPrice').value;
  const submitSpec = getCurrencyInputSpec();
  if (mode === 'specific_item' && pricingMode === 'fixed' && (rawFixed === '' || Number(rawFixed) < submitSpec.min)) {
    toast(`Enter a Fixed Price of at least ${submitSpec.min}.`, 'error');
    return;
  }

  const payload = {
    id: document.getElementById('timedJobId').value || undefined,
    name: document.getElementById('timedJobName').value.trim(),
    mode,
    accountId: document.getElementById('timedJobAccount').value,
    pluginId: document.getElementById('timedJobPlugin').value,
    targetItemName,
    pricingMode,
    fixedPriceUsd: rawFixed === '' ? submitSpec.min : Number(rawFixed),
    keepAtLeast: document.getElementById('timedJobKeepAtLeast').value === '' ? 0 : Number(document.getElementById('timedJobKeepAtLeast').value),
    maxItems: Number(document.getElementById('timedJobMaxItems').value),
    frequency: document.getElementById('timedJobFrequency').value,
    sellTime: document.getElementById('timedJobSellTime').value,
    warmupMinutes: Number(document.getElementById('timedJobWarmup').value),
    shutdownMode: document.getElementById('timedJobShutdownMode').value,
    unattendedMode: document.getElementById('timedJobUnattendedMode')?.value || 'none',
    autoStartWithWindowsTask: document.getElementById('timedJobWindowsTask').checked,
    enabled: document.getElementById('timedJobEnabled').checked,
  };
  try {
    const res = await api('/api/timed-sells', { method: 'POST', body: JSON.stringify(payload) });
    state.timedSells = res.timedSells;
    if (res.config) state.config = res.config;
    resetTimedSellForm();
    renderTopAndSidebar();
    renderTimedSells();
    toast('Saved timed sell schedule & synced OS auto-start task!', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
});

document.getElementById('btnCancelTimedRun').addEventListener('click', async () => {
  await api('/api/timed-sells/cancel', { method: 'POST' });
  toast('Cancelling active timed sell run...', 'info');
});

document.getElementById('btnConnectSteam').addEventListener('click', async () => {
  try {
    await api('/api/steam/connect', { method: 'POST', body: JSON.stringify({}) });
    toast('Connecting to Steam...', 'info');
  } catch (err) {
    toast(err.message, 'error');
  }
});

document.getElementById('btnDisconnectSteam').addEventListener('click', async () => {
  await api('/api/steam/disconnect', { method: 'POST' });
  await refreshFullState();
  toast('Disconnected from Steam.', 'info');
});

async function submitSteamGuardCode(inputId) {
  const input = document.getElementById(inputId);
  const code = (input?.value || '').trim();
  if (!code) return;
  try {
    await api('/api/steam/guard-code', { method: 'POST', body: JSON.stringify({ code }) });
    if (input) input.value = '';
    toast('Submitted Steam Guard code.', 'info');
  } catch (err) {
    toast(err.message, 'error');
  }
}

document.getElementById('btnSubmitGuardCode').addEventListener('click', () => submitSteamGuardCode('inputGuardCode'));
document.getElementById('btnGlobalGuardSubmit')?.addEventListener('click', () => submitSteamGuardCode('globalGuardInput'));
document.getElementById('globalGuardInput')?.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    submitSteamGuardCode('globalGuardInput');
  }
});

document.getElementById('btnClearSecrets').addEventListener('click', async () => {
  if (!window.confirm('Delete all locally saved Steam credentials and .maFile secrets?')) return;
  await api('/api/account/secrets', { method: 'DELETE' });
  await refreshFullState();
  toast('Wiped local secrets.', 'info');
});

document.getElementById('maFileInput').addEventListener('change', async (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  const text = await file.text();
  document.getElementById('maFileTextarea').value = text;
});

document.getElementById('btnImportMaFile').addEventListener('click', async () => {
  const raw = document.getElementById('maFileTextarea').value.trim();
  if (!raw) return toast('Paste or choose a .maFile first.', 'error');
  const createNew = Boolean(document.getElementById('maFileCreateNew')?.checked);
  const editId = document.getElementById('credEditingId')?.value;
  try {
    await api('/api/account/mafile', {
      method: 'POST',
      body: JSON.stringify({
        maFile: raw,
        createNew,
        accountId: !createNew && editId && editId !== '__new__' ? editId : null,
      }),
    });
    document.getElementById('maFileTextarea').value = '';
    state.editingAccountId = null;
    await refreshFullState();
    toast('Imported .maFile secrets successfully!', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
});

document.getElementById('btnCheckUpdates').addEventListener('click', async () => {
  state.updateDismissed = false;
  try {
    const res = await api('/api/updates/check', { method: 'POST' });
    state.update = res.update;
    renderUpdateStatus();
    if (res.update.updateAvailable) {
      toast(`Update available (${res.update.remoteCommit || res.update.remoteVersion})`, 'info');
    } else {
      toast('You are already on the latest version.', 'success');
    }
  } catch (err) {
    toast(`Update check failed: ${err.message}`, 'error');
  }
});

document.getElementById('btnApplyUpdate').addEventListener('click', async () => {
  try {
    const res = await api('/api/updates/apply', { method: 'POST' });
    state.update = res.update;
    renderUpdateStatus();
    toast('Update installed. Click Restart Now to reload.', 'success');
  } catch (err) {
    toast(`Update failed: ${err.message}`, 'error');
  }
});

document.getElementById('btnRestartAfterUpdate').addEventListener('click', async () => {
  try {
    await api('/api/updates/restart', { method: 'POST' });
    toast('Restarting server... page will reload in a few seconds.', 'info');
    setTimeout(() => window.location.reload(), 3500);
  } catch (err) {
    toast(err.message, 'error');
  }
});

document.getElementById('btnDismissUpdate').addEventListener('click', () => {
  state.updateDismissed = true;
  renderUpdateStatus();
});

document.getElementById('btnQuitApp').addEventListener('click', async () => {
  if (!window.confirm('Stop the Steam Auto-Seller background app?')) return;
  try {
    isShuttingDown = true;
    if (eventSource) {
      try { eventSource.close(); } catch {}
      eventSource = null;
    }
    if (totpIntervalId) {
      clearInterval(totpIntervalId);
      totpIntervalId = null;
    }
    await api('/api/system/shutdown', { method: 'POST' });
    document.body.innerHTML =
      '<div style="display:grid;place-items:center;min-height:100vh;color:#e6edf3;font-family:sans-serif;text-align:center;padding:24px"><div><h2>Steam Auto-Seller Stopped</h2><p style="color:#8b949e">You can close this browser tab. Double-click the Desktop icon anytime to open it again.</p></div></div>';
  } catch (err) {
    isShuttingDown = false;
    toast(err.message, 'error');
  }
});

// --- Full Inventory Explorer & Interactive Price History Charts ---
const invExcludedGames = (() => {
  try {
    const raw = JSON.parse(localStorage.getItem('sas_inv_excluded_games') || '[]');
    return new Set(Array.isArray(raw) ? raw.map(String) : []);
  } catch {
    return new Set();
  }
})();

function saveInvExcludedGames() {
  try {
    localStorage.setItem('sas_inv_excluded_games', JSON.stringify(Array.from(invExcludedGames)));
  } catch {}
}

function isInvGameSelected(pluginId) {
  return !invExcludedGames.has(String(pluginId || ''));
}

function setInvGameDropdownOpen(open) {
  const wrap = document.getElementById('invGameFilterDropdown');
  const menu = document.getElementById('invGameFilterMenu');
  const btn = document.getElementById('invGameFilterBtn');
  if (!wrap || !menu || !btn) return;
  wrap.classList.toggle('open', open);
  menu.classList.toggle('hidden', !open);
  btn.setAttribute('aria-expanded', open ? 'true' : 'false');
}

function syncInventoryGameDropdown() {
  const optionsEl = document.getElementById('invGameFilterOptions');
  const labelEl = document.getElementById('invGameFilterLabel');
  if (!optionsEl || !labelEl) return;

  const plugins = Array.isArray(state.plugins) ? state.plugins : [];
  const countsByPlugin = new Map();
  for (const item of state.inventory?.items || []) {
    const amt = Math.max(1, Number(item.amount || 1));
    countsByPlugin.set(item.pluginId, (countsByPlugin.get(item.pluginId) || 0) + amt);
  }

  optionsEl.innerHTML = plugins
    .map((p) => {
      const checked = isInvGameSelected(p.id);
      const cnt = countsByPlugin.get(p.id);
      return `
        <label class="multi-select-option">
          <input type="checkbox" class="chk-inv-game-opt" value="${esc(p.id)}" ${checked ? 'checked' : ''} />
          <span>${esc(p.name)}</span>
          ${cnt !== undefined ? `<span class="multi-select-count">${cnt.toLocaleString()}</span>` : ''}
        </label>
      `;
    })
    .join('');

  optionsEl.querySelectorAll('.chk-inv-game-opt').forEach((chk) => {
    chk.addEventListener('change', () => {
      if (chk.checked) {
        invExcludedGames.delete(chk.value);
      } else {
        invExcludedGames.add(chk.value);
      }
      saveInvExcludedGames();
      renderInventoryExplorer();
    });
  });

  const selectedPlugins = plugins.filter((p) => isInvGameSelected(p.id));
  if (plugins.length === 0 || selectedPlugins.length === plugins.length) {
    labelEl.textContent = 'All Games';
  } else if (selectedPlugins.length === 0) {
    labelEl.textContent = 'No Games Selected';
  } else if (selectedPlugins.length === 1) {
    labelEl.textContent = selectedPlugins[0].name;
  } else if (selectedPlugins.length === 2) {
    labelEl.textContent = `${selectedPlugins[0].shortName || selectedPlugins[0].name}, ${
      selectedPlugins[1].shortName || selectedPlugins[1].name
    }`;
  } else {
    labelEl.textContent = `${selectedPlugins.length} of ${plugins.length} Games`;
  }
}

document.getElementById('invGameFilterBtn')?.addEventListener('click', (e) => {
  e.stopPropagation();
  const menu = document.getElementById('invGameFilterMenu');
  setInvGameDropdownOpen(Boolean(menu?.classList.contains('hidden')));
});

document.getElementById('invGameFilterMenu')?.addEventListener('click', (e) => {
  e.stopPropagation();
});

document.getElementById('btnInvGamesAll')?.addEventListener('click', () => {
  invExcludedGames.clear();
  saveInvExcludedGames();
  renderInventoryExplorer();
});

document.getElementById('btnInvGamesNone')?.addEventListener('click', () => {
  invExcludedGames.clear();
  for (const p of state.plugins || []) invExcludedGames.add(p.id);
  saveInvExcludedGames();
  renderInventoryExplorer();
});

document.addEventListener('click', (e) => {
  const wrap = document.getElementById('invGameFilterDropdown');
  if (wrap && !wrap.contains(e.target)) {
    setInvGameDropdownOpen(false);
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    setInvGameDropdownOpen(false);
  }
});

function getItemUnitPrice(item) {
  return (
    item.marketSummary?.overview?.lowestPrice ??
    item.pricing?.overview?.lowestPrice ??
    item.marketSummary?.history?.latest ??
    item.pricing?.buyerPaysUsd ??
    null
  );
}

function getItem7dMax(item) {
  return item.marketSummary?.history?.max ?? item.pricing?.history?.max ?? null;
}

function getItem7dChangePct(item) {
  const pct = item.marketSummary?.history?.changePct ?? item.pricing?.history?.changePct;
  return Number.isFinite(pct) ? pct : null;
}

function getItemSparkline(item) {
  return item.marketSummary?.history?.sparkline ?? item.pricing?.history?.sparkline ?? null;
}

function getFilteredInventoryRows() {
  const inv = state.inventory;
  if (!inv || !Array.isArray(inv.items)) return [];

  const q = (document.getElementById('invSearch')?.value || '').trim().toLowerCase();
  const ruleFilter = document.getElementById('invRuleFilter')?.value || 'all';
  const sortMode = document.getElementById('invSort')?.value || 'price_desc';
  const groupDups = Boolean(document.getElementById('invGroupDuplicates')?.checked);

  let filtered = inv.items.filter((item) => {
    if (!isInvGameSelected(item.pluginId)) return false;
    if (ruleFilter === 'matched' && !item.ruleMatched) return false;
    if (ruleFilter === 'skipped' && item.ruleMatched) return false;
    if (ruleFilter === 'marketable' && !item.marketable) return false;
    if (q) {
      const hay = [item.marketHashName, item.gameName, ...(item.badges || []), ...(item.ruleReasons || [])]
        .join(' ')
        .toLowerCase();
      if (!hay.includes(q)) return false;
    }
    return true;
  });

  let rows;
  if (groupDups) {
    const groups = new Map();
    for (const item of filtered) {
      const amt = Math.max(1, Number(item.amount || 1));
      const sellAmt =
        item.sellableAmount !== undefined ? Number(item.sellableAmount) : item.ruleMatched ? amt : 0;
      const key = `${item.pluginId}:${item.appId}:${item.marketHashName}`;
      if (!groups.has(key)) {
        groups.set(key, {
          ...item,
          qty: amt,
          matchedQty: sellAmt,
          stackCount: 1,
        });
      } else {
        const g = groups.get(key);
        g.qty += amt;
        g.matchedQty += sellAmt;
        g.stackCount += 1;
        if (!g.marketSummary && item.marketSummary) g.marketSummary = item.marketSummary;
        if (!g.pricing && item.pricing) g.pricing = item.pricing;
      }
    }
    rows = Array.from(groups.values());
  } else {
    rows = filtered.map((item) => {
      const amt = Math.max(1, Number(item.amount || 1));
      const sellAmt =
        item.sellableAmount !== undefined ? Number(item.sellableAmount) : item.ruleMatched ? amt : 0;
      return {
        ...item,
        qty: amt,
        matchedQty: sellAmt,
        stackCount: 1,
      };
    });
  }

  rows.sort((a, b) => {
    const pa = getItemUnitPrice(a);
    const pb = getItemUnitPrice(b);
    if (sortMode === 'price_desc') return (pb ?? -1) - (pa ?? -1);
    if (sortMode === 'price_asc') return (pa ?? 999999) - (pb ?? 999999);
    if (sortMode === 'change_desc') return (getItem7dChangePct(b) ?? -9999) - (getItem7dChangePct(a) ?? -9999);
    if (sortMode === 'qty_desc') return b.qty - a.qty || a.marketHashName.localeCompare(b.marketHashName);
    return a.marketHashName.localeCompare(b.marketHashName);
  });

  return rows;
}

function getInvItemKey(item) {
  return `${item.appId}:${item.marketHashName}`;
}

function updateInvSellSelectedBtn() {
  const btn = document.getElementById('btnInvSellSelected');
  if (!btn) return;
  const count = state.selectedInvKeys.size;
  const dryRun = Boolean(state.config?.general?.dryRun);
  btn.disabled = count === 0 || Boolean(state.seller?.isSelling);
  btn.textContent = dryRun
    ? `Sell Selected (${count})`
    : `Sell Selected LIVE (${count})`;
}

function renderInventoryExplorer() {
  syncInventoryGameDropdown();
  const inv = state.inventory;
  const navPill = document.getElementById('navInventoryCount');
  const tbody = document.getElementById('inventoryTableBody');
  const fetchBtn = document.getElementById('btnFetchAllPrices');
  const fetchNBtn = document.getElementById('btnFetchNCharts');
  const fetchNInput = document.getElementById('inputFetchChartCount');
  const stopBtn = document.getElementById('btnStopFetchPrices');
  const selectAllChk = document.getElementById('chkInvSelectAll');

  const isFetching = Boolean(state.seller?.isFetchingPrices);
  stopBtn.classList.toggle('hidden', !isFetching);

  if (!inv) {
    state.selectedInvKeys.clear();
    updateInvSellSelectedBtn();
    if (selectAllChk) selectAllChk.checked = false;
    navPill.classList.add('hidden');
    fetchBtn.disabled = true;
    if (fetchNBtn) fetchNBtn.disabled = true;
    if (fetchNInput) fetchNInput.disabled = true;
    document.getElementById('invStatTotal').textContent = '0';
    document.getElementById('invStatUnique').textContent = '0 unique items';
    document.getElementById('invStatPriced').textContent = '0';
    document.getElementById('invStatMarketable').textContent = '0 marketable';
    document.getElementById('invStatValue').textContent = formatUsd(0);
    document.getElementById('invStatMatched').textContent = '0';
    const ready = state.steam?.status === 'connected' || state.config?.general?.demoMode;
    tbody.innerHTML = ready
      ? '<tr><td colspan="8" class="empty-cell">Click <strong>Load Inventory</strong> to inspect your items and price graphs.</td></tr>'
      : '<tr><td colspan="8" class="empty-cell">Not connected to Steam yet. Click <strong>Reconnect to Steam</strong> in the sidebar (or enable <strong>Demo Inventory</strong> at the top).</td></tr>';
    return;
  }

  // Drop selections for items no longer in inventory
  const availableMarketableKeys = new Set(
    inv.items.filter((i) => i.marketable).map((i) => getInvItemKey(i))
  );
  for (const k of Array.from(state.selectedInvKeys)) {
    if (!availableMarketableKeys.has(k)) state.selectedInvKeys.delete(k);
  }

  const totalUnitsAllGames = inv.items.reduce((sum, i) => sum + Math.max(1, Number(i.amount || 1)), 0);
  navPill.textContent = totalUnitsAllGames.toLocaleString();
  navPill.classList.remove('hidden');

  const visibleGameItems = inv.items.filter((i) => isInvGameSelected(i.pluginId));
  const totalUnits = visibleGameItems.reduce((sum, i) => sum + Math.max(1, Number(i.amount || 1)), 0);
  fetchBtn.disabled = isFetching || visibleGameItems.length === 0;
  if (fetchNBtn) fetchNBtn.disabled = isFetching || visibleGameItems.length === 0;
  if (fetchNInput) fetchNInput.disabled = isFetching || visibleGameItems.length === 0;
  updateFetchNChartsLabel();

  // Summary stats (stack-aware, scoped to the games selected in the Inventory game filter!)
  let totalEstUsd = 0;
  let marketableUnits = 0;
  let matchedUnits = 0;
  for (const item of visibleGameItems) {
    const amt = Math.max(1, Number(item.amount || 1));
    const unit = getItemUnitPrice(item);
    if (unit !== null) totalEstUsd += unit * amt;
    if (item.marketable) marketableUnits += amt;
    matchedUnits += Math.max(0, Number(item.sellableAmount || 0));
  }
  const uniqueKeys = new Set(visibleGameItems.map((i) => `${i.appId}:${i.marketHashName}`));
  const pricedUnique = new Set(
    visibleGameItems.filter((i) => getItemUnitPrice(i) !== null).map((i) => `${i.appId}:${i.marketHashName}`)
  );

  document.getElementById('invStatTotal').textContent = totalUnits.toLocaleString();
  document.getElementById('invStatUnique').textContent = `${uniqueKeys.size} unique · ${visibleGameItems.length} stack(s)`;
  document.getElementById('invStatPriced').textContent = `${pricedUnique.size} / ${uniqueKeys.size}`;
  document.getElementById('invStatMarketable').textContent = `${marketableUnits.toLocaleString()} marketable`;
  document.getElementById('invStatValue').textContent = formatUsd(totalEstUsd);
  document.getElementById('invStatMatched').textContent = matchedUnits.toLocaleString();
  const errNote =
    Array.isArray(inv.errors) && inv.errors.length > 0
      ? ` <span style="color:#ffa198">(${esc(inv.errors.join(' | '))})</span>`
      : '';
  document.getElementById('invSubtitle').innerHTML = `Loaded ${totalUnitsAllGames.toLocaleString()} item(s) across ${inv.items.length} stack(s) at ${new Date(
    inv.loadedAt
  ).toLocaleTimeString()} (${inv.demoMode ? 'Demo Inventory' : 'Steam Inventory'}). Prices &amp; trends stay saved while you own an item and auto-delete once sold out.${errNote}`;

  const rows = getFilteredInventoryRows();
  if (rows.length === 0) {
    if (selectAllChk) selectAllChk.checked = false;
    updateInvSellSelectedBtn();
    tbody.innerHTML = '<tr><td colspan="8" class="empty-cell">No items match the current search/filter.</td></tr>';
    return;
  }

  const visibleMarketableKeys = rows.filter((r) => r.marketable).map((r) => getInvItemKey(r));
  if (selectAllChk) {
    selectAllChk.checked =
      visibleMarketableKeys.length > 0 && visibleMarketableKeys.every((k) => state.selectedInvKeys.has(k));
  }

  tbody.innerHTML = rows
    .map((item, idx) => {
      const key = getInvItemKey(item);
      const checked = item.marketable && state.selectedInvKeys.has(key) ? 'checked' : '';
      const unitPrice = getItemUnitPrice(item);
      const max7d = getItem7dMax(item);
      const changePct = getItem7dChangePct(item);
      const spark = getItemSparkline(item);
      const safeIcon = safeHttpsUrl(item.iconUrl);
      const iconHtml = safeIcon
        ? `<img src="${esc(safeIcon)}" alt="" />`
        : `<span>${esc(item.gameIcon)}</span>`;
      const borderCol = safeColor(item.rarityColor, '#2a3444');
      const textCol = safeColor(item.rarityColor, '#e6edf3');
      const qtyBadge =
        item.qty > 1
          ? `<span class="tag-badge" style="color:var(--text); font-weight:700">x${item.qty.toLocaleString()}</span>`
          : '';
      const seenBadges = new Set([String(item.gameShortName || '').toLowerCase()]);
      const uniqueBadges = (item.badges || []).filter((b) => {
        const k = String(b || '').toLowerCase();
        if (!k || seenBadges.has(k)) return false;
        seenBadges.add(k);
        return true;
      });
      const badges = uniqueBadges.map((b) => `<span class="tag-badge">${esc(b)}</span>`).join('');

      let ruleHtml;
      if (!item.marketable) {
        ruleHtml = '<span class="plan-badge err">Not Marketable</span>';
      } else if (state.config?.general?.autoSellEnabled === false) {
        ruleHtml = '<span class="tag-badge">Manual Mode</span>';
      } else if (item.matchedQty === item.qty && item.qty > 0) {
        ruleHtml = `<span class="plan-badge auto">Matches Rule</span><div class="price-sub">${esc(
          (item.ruleReasons || []).join(' · ')
        )}</div>`;
      } else if (item.matchedQty > 0) {
        ruleHtml = `<span class="plan-badge auto">${item.matchedQty.toLocaleString()}/${item.qty.toLocaleString()} Sellable</span><div class="price-sub">Rest kept by copy rule</div>`;
      } else {
        ruleHtml = `<span class="plan-badge hold">Protected / Skipped</span><div class="price-sub">${esc(
          (item.ruleReasons || []).join(' · ')
        )}</div>`;
      }

      let changeHtml = '<span class="muted">—</span>';
      if (changePct !== null) {
        const cls = changePct > 0 ? 'delta-pos' : changePct < 0 ? 'delta-neg' : 'delta-flat';
        const sign = changePct > 0 ? '+' : '';
        changeHtml = `<span class="${cls}">${sign}${changePct.toFixed(1)}%</span>`;
      }

      const stackSub =
        unitPrice !== null && item.qty > 1
          ? `<div class="price-sub">stack ${formatUsd(unitPrice * item.qty)}</div>`
          : '';

      return `
        <tr class="inv-row" data-row-idx="${idx}">
          <td>
            <input
              type="checkbox"
              class="inv-row-chk"
              data-inv-key="${esc(key)}"
              ${checked}
              ${item.marketable ? '' : 'disabled title="Not marketable"'}
            />
          </td>
          <td>
            <div class="item-cell">
              <div class="item-icon" style="border-color:${borderCol}">${iconHtml}</div>
              <div>
                <div class="item-name" style="color:${textCol}">${esc(item.marketHashName)}</div>
                <div class="badges-row">
                  <span class="tag-badge">${esc(item.gameShortName)}</span>
                  ${qtyBadge}
                  ${badges}
                </div>
              </div>
            </div>
          </td>
          <td>${ruleHtml}</td>
          <td>
            <div class="price-main">${unitPrice !== null ? formatUsd(unitPrice) : '<span class="muted">Not loaded</span>'}</div>
            ${stackSub}
          </td>
          <td>
            <div class="price-main" style="color:var(--accent)">${max7d !== null ? formatUsd(max7d) : '—'}</div>
          </td>
          <td>${changeHtml}</td>
          <td>${spark ? buildSparklineSvg(spark) : '<span class="muted">Click to load</span>'}</td>
          <td>
            <div class="btn-row">
              ${
                item.marketable
                  ? `<button type="button" class="btn success btn-sm btn-inv-direct-sell" data-row-idx="${idx}">Sell</button>`
                  : ''
              }
              <button type="button" class="btn secondary btn-sm btn-open-chart" data-row-idx="${idx}">Graph</button>
            </div>
          </td>
        </tr>
      `;
    })
    .join('');

  tbody.querySelectorAll('.inv-row-chk').forEach((chk) => {
    chk.addEventListener('click', (e) => e.stopPropagation());
    chk.addEventListener('change', () => {
      const k = chk.dataset.invKey;
      if (chk.checked) state.selectedInvKeys.add(k);
      else state.selectedInvKeys.delete(k);
      if (selectAllChk) {
        selectAllChk.checked =
          visibleMarketableKeys.length > 0 && visibleMarketableKeys.every((vk) => state.selectedInvKeys.has(vk));
      }
      updateInvSellSelectedBtn();
    });
  });

  tbody.querySelectorAll('.btn-inv-direct-sell').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation();
      const row = rows[Number(btn.dataset.rowIdx)];
      if (row) openDirectSellModal([row]);
    });
  });

  tbody.querySelectorAll('tr[data-row-idx]').forEach((tr) => {
    tr.addEventListener('click', () => {
      const row = rows[Number(tr.dataset.rowIdx)];
      if (row) openPriceChartModal(row);
    });
  });

  updateInvSellSelectedBtn();
}

// --- Direct Sell From Inventory Confirmation Modal ---
function buildGroupedInventoryMap() {
  const map = new Map();
  for (const item of state.inventory?.items || []) {
    if (!item.marketable) continue;
    const key = getInvItemKey(item);
    const amt = Math.max(1, Number(item.amount || 1));
    if (!map.has(key)) {
      map.set(key, { ...item, qty: amt });
    } else {
      const g = map.get(key);
      g.qty += amt;
      if (!g.marketSummary && item.marketSummary) g.marketSummary = item.marketSummary;
      if (!g.pricing && item.pricing) g.pricing = item.pricing;
    }
  }
  return map;
}

function openDirectSellModal(rowsToSell) {
  const grouped = buildGroupedInventoryMap();
  const seen = new Set();
  const draft = [];

  for (const row of rowsToSell) {
    if (!row || !row.marketable) continue;
    const key = getInvItemKey(row);
    if (seen.has(key)) continue;
    seen.add(key);

    const full = grouped.get(key) || row;
    const owned = Math.max(1, Number(full.qty ?? full.amount ?? 1));
    const max7d = getItem7dMax(full);
    const lowest = getItemUnitPrice(full);
    const defaultMode = max7d !== null ? 'week_max' : lowest !== null ? 'lowest_match' : 'fixed';
    const spec = getCurrencyInputSpec();
    const defaultFixed = Number(Math.max(spec.min, lowest ?? max7d ?? spec.min).toFixed(spec.decimals));
    const defaultQty = owned <= 10 ? owned : Math.min(owned, 100);

    draft.push({
      key,
      pluginId: full.pluginId,
      appId: full.appId,
      marketHashName: full.marketHashName,
      gameShortName: full.gameShortName || full.gameName,
      gameIcon: full.gameIcon || 'APP',
      iconUrl: full.iconUrl || '',
      rarityColor: full.rarityColor || '#2a3444',
      publisherFeeRate: Number(full.publisherFeeRate ?? 0.10),
      owned,
      quantity: defaultQty,
      pricingMode: defaultMode,
      fixedPriceUsd: defaultFixed,
      max7d,
      lowest,
    });
  }

  if (draft.length === 0) {
    toast('No marketable items selected.', 'error');
    return;
  }

  state.directSellDraft = draft;
  clearSellErrorBanner('directSellErrorBox');
  document.getElementById('directSellModal').classList.remove('hidden');
  renderDirectSellModal();
}

function closeDirectSellModal() {
  clearSellErrorBanner('directSellErrorBox');
  document.getElementById('directSellModal')?.classList.add('hidden');
}

function getDraftUnitBuyerPrice(d) {
  const spec = getCurrencyInputSpec();
  if (d.pricingMode === 'fixed') return Math.max(spec.min, Number(d.fixedPriceUsd || spec.min));
  if (d.pricingMode === 'week_max') return d.max7d ?? d.lowest ?? null;
  return d.lowest ?? d.max7d ?? null;
}

function updateDirectSellTotals() {
  const dryRun = Boolean(state.config?.general?.dryRun);
  const demoMode = Boolean(state.config?.general?.demoMode);
  let totalQty = 0;
  let totalBuyer = 0;
  let totalSeller = 0;
  let hasUnknownPrice = false;

  for (const d of state.directSellDraft) {
    const qty = Math.max(1, Math.min(d.owned, Math.round(Number(d.quantity || 1))));
    totalQty += qty;
    const unitBuyer = getDraftUnitBuyerPrice(d);
    if (unitBuyer === null) {
      hasUnknownPrice = true;
    } else {
      const unitSeller = estimateSellerReceivesUsd(unitBuyer, d.publisherFeeRate);
      totalBuyer += unitBuyer * qty;
      totalSeller += unitSeller * qty;
    }
  }

  const totalsEl = document.getElementById('directSellTotals');
  const warnEl = document.getElementById('directSellWarning');
  const confirmBtn = document.getElementById('btnConfirmDirectSell');
  const badge = document.getElementById('directSellModeBadge');

  if (totalsEl) {
    totalsEl.textContent = hasUnknownPrice
      ? `Total: ${totalQty.toLocaleString()} item(s) across ${state.directSellDraft.length} type(s) · Some prices will fetch from Steam`
      : `Total: ${totalQty.toLocaleString()} item(s) · Buyers pay ${formatUsd(totalBuyer)} · You receive ~${formatUsd(totalSeller)} net`;
  }

  if (badge) {
    if (dryRun) {
      badge.className = 'plan-badge hold';
      badge.textContent = 'DRY-RUN (PREVIEW ONLY)';
    } else if (demoMode) {
      badge.className = 'plan-badge auto';
      badge.textContent = 'DEMO MODE';
    } else {
      badge.className = 'plan-badge err';
      badge.textContent = 'LIVE STEAM MARKET';
    }
  }

  if (warnEl) {
    if (dryRun) {
      warnEl.textContent = 'Dry-Run Mode is ON — confirming will simulate this sale without creating real Steam listings.';
    } else if (demoMode) {
      warnEl.textContent = 'Demo Inventory Mode is ON — confirming will simulate listing your demo items.';
    } else {
      warnEl.textContent = 'LIVE SELLING is ON — confirming will create REAL Steam Community Market listings on your account!';
    }
  }

  if (confirmBtn) {
    confirmBtn.textContent = dryRun
      ? `Yes, Simulate Sell (${totalQty.toLocaleString()})`
      : demoMode
      ? `Yes, Demo-Sell (${totalQty.toLocaleString()})`
      : `Yes, List LIVE on Steam (${totalQty.toLocaleString()})`;
    confirmBtn.className = dryRun ? 'btn primary' : 'btn success';
  }
}

function renderDirectSellModal() {
  const listEl = document.getElementById('directSellItemsList');
  if (!listEl) return;

  listEl.innerHTML = state.directSellDraft
    .map((d, idx) => {
      const safeIcon = safeHttpsUrl(d.iconUrl);
      const iconHtml = safeIcon ? `<img src="${esc(safeIcon)}" alt="" />` : `<span>${esc(d.gameIcon)}</span>`;
      const borderCol = safeColor(d.rarityColor, '#2a3444');
      const textCol = safeColor(d.rarityColor, '#e6edf3');
      const unitBuyer = getDraftUnitBuyerPrice(d);
      const unitSeller = unitBuyer !== null ? estimateSellerReceivesUsd(unitBuyer, d.publisherFeeRate) : null;
      const rowSub =
        unitBuyer !== null
          ? `Unit: ${formatUsd(unitBuyer)} (net ${formatUsd(unitSeller)}) · Subtotal: ${formatUsd(
              unitBuyer * d.quantity
            )} (you get ${formatUsd(unitSeller * d.quantity)})`
          : 'Will fetch live Steam price when confirming (or switch to Fixed Price)';

      return `
        <div class="direct-sell-row" data-draft-idx="${idx}">
          <div class="direct-sell-row-top">
            <div class="item-cell">
              <div class="item-icon" style="border-color:${borderCol}">${iconHtml}</div>
              <div>
                <div class="item-name" style="color:${textCol}">${esc(d.marketHashName)}</div>
                <div class="muted">${esc(d.gameShortName)} · Owned: <strong>${d.owned.toLocaleString()}</strong></div>
              </div>
            </div>
            <div class="muted" style="font-size:12px" data-row-summary="${idx}">${esc(rowSub)}</div>
          </div>
          <div class="direct-sell-controls">
            <span class="muted">Qty:</span>
            <input type="number" class="ds-qty" data-idx="${idx}" min="1" max="${d.owned}" value="${d.quantity}" />
            <button type="button" class="qty-pill-btn ds-qty-preset" data-idx="${idx}" data-val="1">1</button>
            ${
              d.owned >= 100
                ? `<button type="button" class="qty-pill-btn ds-qty-preset" data-idx="${idx}" data-val="100">100</button>`
                : ''
            }
            <button type="button" class="qty-pill-btn ds-qty-preset" data-idx="${idx}" data-val="${d.owned}">All (${d.owned.toLocaleString()})</button>

            <span class="muted" style="margin-left:8px">Price:</span>
            <select class="ds-mode" data-idx="${idx}">
              <option value="fixed" ${d.pricingMode === 'fixed' ? 'selected' : ''}>Fixed Price</option>
              <option value="week_max" ${d.pricingMode === 'week_max' ? 'selected' : ''}>7d Max${
        d.max7d !== null ? ` (${formatUsd(d.max7d)})` : ''
      }</option>
              <option value="lowest_match" ${d.pricingMode === 'lowest_match' ? 'selected' : ''}>Current Lowest${
        d.lowest !== null ? ` (${formatUsd(d.lowest)})` : ''
      }</option>
            </select>
            <input
              type="number"
              class="ds-fixed ${d.pricingMode === 'fixed' ? '' : 'hidden'}"
              data-idx="${idx}"
              min="${getCurrencyInputSpec().min}"
              max="100000"
              step="${getCurrencyInputSpec().step}"
              value="${Number(d.fixedPriceUsd || getCurrencyInputSpec().min).toFixed(getCurrencyInputSpec().decimals)}"
            />
          </div>
        </div>
      `;
    })
    .join('');

  const refreshRowSummary = (idx) => {
    const d = state.directSellDraft[idx];
    const el = listEl.querySelector(`[data-row-summary="${idx}"]`);
    if (!d || !el) return;
    const unitBuyer = getDraftUnitBuyerPrice(d);
    const unitSeller = unitBuyer !== null ? estimateSellerReceivesUsd(unitBuyer, d.publisherFeeRate) : null;
    el.textContent =
      unitBuyer !== null
        ? `Unit: ${formatUsd(unitBuyer)} (net ${formatUsd(unitSeller)}) · Subtotal: ${formatUsd(
            unitBuyer * d.quantity
          )} (you get ${formatUsd(unitSeller * d.quantity)})`
        : 'Will fetch live Steam price when confirming (or switch to Fixed Price)';
    updateDirectSellTotals();
  };

  listEl.querySelectorAll('.ds-qty').forEach((inp) => {
    inp.addEventListener('input', () => {
      const idx = Number(inp.dataset.idx);
      const d = state.directSellDraft[idx];
      if (!d) return;
      d.quantity = Math.max(1, Math.min(d.owned, Math.round(Number(inp.value || 1))));
      refreshRowSummary(idx);
    });
  });

  listEl.querySelectorAll('.ds-qty-preset').forEach((btn) => {
    btn.addEventListener('click', () => {
      const idx = Number(btn.dataset.idx);
      const val = Number(btn.dataset.val);
      const d = state.directSellDraft[idx];
      if (!d) return;
      d.quantity = Math.max(1, Math.min(d.owned, val));
      const inp = listEl.querySelector(`.ds-qty[data-idx="${idx}"]`);
      if (inp) inp.value = String(d.quantity);
      refreshRowSummary(idx);
    });
  });

  listEl.querySelectorAll('.ds-mode').forEach((sel) => {
    sel.addEventListener('change', () => {
      const idx = Number(sel.dataset.idx);
      const d = state.directSellDraft[idx];
      if (!d) return;
      d.pricingMode = sel.value;
      const fixedInp = listEl.querySelector(`.ds-fixed[data-idx="${idx}"]`);
      if (fixedInp) fixedInp.classList.toggle('hidden', d.pricingMode !== 'fixed');
      refreshRowSummary(idx);
    });
  });

  listEl.querySelectorAll('.ds-fixed').forEach((inp) => {
    inp.addEventListener('input', () => {
      const idx = Number(inp.dataset.idx);
      const d = state.directSellDraft[idx];
      if (!d) return;
      const spec = getCurrencyInputSpec();
      d.fixedPriceUsd = Math.max(spec.min, Number(inp.value || spec.min));
      refreshRowSummary(idx);
    });
  });

  updateDirectSellTotals();
}

document.getElementById('chkInvSelectAll')?.addEventListener('change', (e) => {
  const rows = getFilteredInventoryRows();
  for (const row of rows) {
    if (!row.marketable) continue;
    const k = getInvItemKey(row);
    if (e.target.checked) state.selectedInvKeys.add(k);
    else state.selectedInvKeys.delete(k);
  }
  renderInventoryExplorer();
});

document.getElementById('btnInvSellSelected')?.addEventListener('click', () => {
  const grouped = buildGroupedInventoryMap();
  const chosen = [];
  for (const key of state.selectedInvKeys) {
    const item = grouped.get(key);
    if (item) chosen.push(item);
  }
  openDirectSellModal(chosen);
});

document.getElementById('btnCloseDirectSellModal')?.addEventListener('click', closeDirectSellModal);
document.getElementById('btnCancelDirectSell')?.addEventListener('click', closeDirectSellModal);
document.getElementById('directSellModal')?.addEventListener('click', (e) => {
  if (e.target.id === 'directSellModal') closeDirectSellModal();
});

document.getElementById('directSellBulkMode')?.addEventListener('change', (e) => {
  document.getElementById('directSellBulkPrice')?.classList.toggle('hidden', e.target.value !== 'fixed');
});

document.getElementById('btnDirectSellApplyAll')?.addEventListener('click', () => {
  const spec = getCurrencyInputSpec();
  const mode = document.getElementById('directSellBulkMode')?.value || 'fixed';
  const price = Math.max(spec.min, Number(document.getElementById('directSellBulkPrice')?.value || spec.min));
  for (const d of state.directSellDraft) {
    d.pricingMode = mode;
    if (mode === 'fixed') d.fixedPriceUsd = price;
  }
  renderDirectSellModal();
});

document.getElementById('btnConfirmDirectSell')?.addEventListener('click', async () => {
  const btn = document.getElementById('btnConfirmDirectSell');
  if (!btn || state.directSellDraft.length === 0) return;

  btn.disabled = true;
  btn.textContent = 'Selling...';
  clearSellErrorBanner('directSellErrorBox');
  clearSellErrorBanner('invSellErrorBanner');
  try {
    const items = state.directSellDraft.map((d) => ({
      pluginId: d.pluginId,
      appId: d.appId,
      marketHashName: d.marketHashName,
      quantity: Math.max(1, Math.min(d.owned, Math.round(Number(d.quantity || 1)))),
      pricingMode: d.pricingMode,
      fixedPriceUsd: Number(d.fixedPriceUsd || 0.03),
    }));

    const res = await api('/api/inventory/sell', {
      method: 'POST',
      body: JSON.stringify({ items }),
    });
    state.inventory = res.inventory || state.inventory;
    state.history = res.history || state.history;
    state.confirmations = res.confirmations || state.confirmations;
    renderTopAndSidebar();
    renderInventoryExplorer();
    renderHistory();
    renderConfirmations();

    const failures = extractSellErrors(res.result);
    const processed = Number(res.result?.processedCount || 0);

    if (failures.length > 0 && processed === 0) {
      // Keep the modal open so the user immediately sees WHY selling failed
      showSellErrorBanner('directSellErrorBox', {
        title: `Could not sell (${failures.length} failed):`,
        errors: failures,
      });
      toast(`Could not sell: ${failures[0].error}`, 'error');
      return;
    }

    state.selectedInvKeys.clear();
    closeDirectSellModal();
    renderInventoryExplorer();

    if (failures.length > 0) {
      showSellErrorBanner('invSellErrorBanner', {
        title: `Listed ${processed.toLocaleString()} item(s), but ${failures.length} failed to sell:`,
        errors: failures,
      });
      toast(
        `Listed ${processed.toLocaleString()} item(s), but ${failures.length} failed: ${failures[0].error}`,
        'error'
      );
    } else {
      toast(
        res.result?.dryRun
          ? `[DRY-RUN] Simulated selling ${processed.toLocaleString()} item(s)!`
          : `Listed ${processed.toLocaleString()} item(s) on Steam Market!`,
        'success'
      );
    }
  } catch (err) {
    showSellErrorBanner('directSellErrorBox', {
      title: 'Could not sell:',
      errors: [{ itemName: 'Direct Sell', error: err.message }],
    });
    toast(`Could not sell: ${err.message}`, 'error');
  } finally {
    btn.disabled = false;
    updateDirectSellTotals();
  }
});

function formatChartDate(ts, rangeKey) {
  const d = new Date(ts);
  if (rangeKey === '7d') {
    return d.toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  }
  if (rangeKey === '30d' || rangeKey === '90d') {
    return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
  }
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric', year: '2-digit' });
}

async function openPriceChartModal(item) {
  state.chartItem = item;
  state.chartData = null;

  const modal = document.getElementById('chartModal');
  modal.classList.remove('hidden');

  const iconEl = document.getElementById('chartModalIcon');
  iconEl.style.borderColor = safeColor(item.rarityColor, '#2a3444');
  const safeIcon = safeHttpsUrl(item.iconUrl);
  iconEl.innerHTML = safeIcon
    ? `<img src="${esc(safeIcon)}" alt="" />`
    : `<span>${esc(item.gameIcon || 'APP')}</span>`;

  document.getElementById('chartModalTitle').textContent = item.marketHashName;
  document.getElementById('chartModalTitle').style.color = safeColor(item.rarityColor, '#e6edf3');
  const modalQty = Math.max(1, Number(item.qty ?? item.amount ?? 1));
  const modalGame = item.gameShortName || item.gameName || '';
  const modalSeen = new Set([String(modalGame).toLowerCase()]);
  const modalUniqueBadges = (item.badges || []).filter((b) => {
    const k = String(b || '').toLowerCase();
    if (!k || modalSeen.has(k)) return false;
    modalSeen.add(k);
    return true;
  });
  document.getElementById('chartModalBadges').innerHTML = [
    modalGame,
    modalQty > 1 ? `Owned: x${modalQty.toLocaleString()}` : null,
    ...modalUniqueBadges,
  ]
    .filter(Boolean)
    .map((b) => `<span class="tag-badge">${esc(b)}</span>`)
    .join('');

  document.getElementById('chartSteamLink').href = `https://steamcommunity.com/market/listings/${encodeURIComponent(
    item.appId
  )}/${encodeURIComponent(item.marketHashName)}`;
  document.getElementById('chartStatsGrid').innerHTML = '';
  document.getElementById('chartFeeSummary').textContent = '';
  document.getElementById('chartPointMeta').textContent = 'Fetching from Steam...';
  document.getElementById('chartStage').innerHTML =
    '<div class="empty-cell">Loading Steam Market price history...</div>';

  try {
    const res = await api('/api/market/history', {
      method: 'POST',
      body: JSON.stringify({
        appId: item.appId,
        marketHashName: item.marketHashName,
        demoPriceHint: item.demoPriceHint || null,
      }),
    });
    state.chartData = res.chart;

    // Pick a timeframe that actually has chart points if the current one is too sparse
    const currentPts = res.chart?.timeframes?.[state.chartTimeframe]?.points?.length || 0;
    if (currentPts < 2) {
      const order = ['30d', '90d', '365d', 'all', '7d'];
      const bestTf = order.find((k) => (res.chart?.timeframes?.[k]?.points?.length || 0) >= 2);
      if (bestTf) state.chartTimeframe = bestTf;
    }

    // Sync fetched 7d summary back into inventory list immediately
    if (state.inventory?.items && res.chart?.timeframes?.['7d']?.stats) {
      const summary = {
        history: res.chart.timeframes['7d'].stats,
        overview: res.chart.overview,
        hasFullHistory: true,
        fetchedAt: res.chart.fetchedAt,
      };
      for (const invItem of state.inventory.items) {
        if (Number(invItem.appId) === Number(item.appId) && invItem.marketHashName === item.marketHashName) {
          invItem.marketSummary = summary;
        }
      }
      renderInventoryExplorer();
    }

    renderChartModalContent();
  } catch (err) {
    document.getElementById('chartPointMeta').textContent = 'Failed to load';
    document.getElementById('chartStage').innerHTML = `<div class="empty-cell" style="color:#ffa198">Could not load price history: ${esc(
      err.message
    )}</div>`;
  }
}

function renderChartModalContent() {
  const chart = state.chartData;
  if (!chart) return;

  const tf = state.chartTimeframe || '30d';
  document.querySelectorAll('#chartTimeframeTabs .tf-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.tf === tf);
  });

  const series = chart.timeframes?.[tf] || { points: [], stats: null };
  const stats = series.stats;
  const overview = chart.overview;
  const max7d = chart.timeframes?.['7d']?.stats?.max ?? null;

  // Render stats row
  const changePct = stats?.changePct ?? null;
  const changeColor =
    changePct > 0 ? 'var(--green)' : changePct < 0 ? 'var(--red)' : 'var(--muted)';
  const changeText =
    stats && changePct !== null
      ? `${stats.changeUsd >= 0 ? '+' : ''}${formatUsd(stats.changeUsd)} (${changePct >= 0 ? '+' : ''}${changePct.toFixed(1)}%)`
      : '—';

  document.getElementById('chartStatsGrid').innerHTML = `
    <div class="chart-stat-box">
      <div class="stat-label">Current Lowest</div>
      <div class="stat-val">${formatUsd(overview?.lowestPrice ?? stats?.latest)}</div>
    </div>
    <div class="chart-stat-box">
      <div class="stat-label">${esc(tf.toUpperCase())} High</div>
      <div class="stat-val" style="color:var(--green)">${formatUsd(stats?.max)}</div>
    </div>
    <div class="chart-stat-box">
      <div class="stat-label">${esc(tf.toUpperCase())} Low</div>
      <div class="stat-val">${formatUsd(stats?.min)}</div>
    </div>
    <div class="chart-stat-box">
      <div class="stat-label">Weighted Avg</div>
      <div class="stat-val" style="color:var(--accent)">${formatUsd(stats?.avg)}</div>
    </div>
    <div class="chart-stat-box">
      <div class="stat-label">Period Change</div>
      <div class="stat-val" style="color:${changeColor}">${changeText}</div>
    </div>
    <div class="chart-stat-box">
      <div class="stat-label">Volume Sold</div>
      <div class="stat-val">${stats ? stats.totalVolume.toLocaleString() : '—'}</div>
    </div>
  `;

  document.getElementById('chartPointMeta').textContent = stats
    ? `${stats.dataPoints} historical sales points · Updated ${new Date(chart.fetchedAt).toLocaleTimeString()}`
    : 'No historical sales points';

  if (chart.feePreview) {
    document.getElementById('chartFeeSummary').innerHTML = `
      <span>Listing at 7d max (<strong>${formatUsd(chart.feePreview.buyerPaysUsd)}</strong>): Steam + Game fees <strong>-${formatUsd(
      chart.feePreview.totalFeeUsd
    )}</strong> → You receive <strong style="color:var(--green)">${formatUsd(chart.feePreview.sellerReceivesUsd)}</strong></span>
      <span>Hover over the graph to inspect exact sale dates &amp; volumes</span>
    `;
  } else {
    document.getElementById('chartFeeSummary').textContent = 'Hover over the graph to inspect exact sale dates and volumes.';
  }

  const stage = document.getElementById('chartStage');
  const pts = series.points || [];
  if (pts.length < 2) {
    stage.innerHTML =
      '<div class="empty-cell">Not enough Steam Market sales history available for this item yet (requires signing in to Steam for full history, or Demo Mode).</div>';
    return;
  }

  // Build interactive SVG chart
  const W = 780;
  const H = 260;
  const padL = 58;
  const padR = 16;
  const padT = 18;
  const padB = 30;
  const plotW = W - padL - padR;
  const plotH = H - padT - padB;

  const prices = pts.map((p) => p.price);
  const vols = pts.map((p) => p.volume);
  let minP = Math.min(...prices);
  let maxP = Math.max(...prices);
  if (max7d !== null) {
    maxP = Math.max(maxP, max7d);
  }
  const span = maxP - minP || Math.max(0.02, maxP * 0.1);
  const yMin = Math.max(0, minP - span * 0.1);
  const yMax = maxP + span * 0.1;
  const maxVol = Math.max(1, ...vols);

  const minTs = pts[0].ts;
  const maxTs = pts[pts.length - 1].ts;
  const tsSpan = Math.max(1, maxTs - minTs);

  const xOf = (ts) => padL + ((ts - minTs) / tsSpan) * plotW;
  const yOf = (price) => padT + plotH - ((price - yMin) / Math.max(0.0001, yMax - yMin)) * plotH;

  // Horizontal gridlines (5 ticks)
  const yTicks = [];
  for (let i = 0; i <= 4; i++) {
    const val = yMin + ((yMax - yMin) * i) / 4;
    const y = yOf(val);
    yTicks.push(`
      <line x1="${padL}" y1="${y.toFixed(1)}" x2="${W - padR}" y2="${y.toFixed(1)}" stroke="#1f2937" stroke-width="1" />
      <text x="${padL - 8}" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#8b949e" font-size="11" font-family="monospace">${esc(
      formatUsd(val)
    )}</text>
    `);
  }

  // X-axis date labels (5 ticks)
  const xTicks = [];
  for (let i = 0; i <= 4; i++) {
    const ts = minTs + (tsSpan * i) / 4;
    const x = xOf(ts);
    xTicks.push(
      `<text x="${x.toFixed(1)}" y="${H - 8}" text-anchor="middle" fill="#8b949e" font-size="11">${esc(
        formatChartDate(ts, tf)
      )}</text>`
    );
  }

  // Volume bars (subtle bottom 22% of plot)
  const barW = Math.max(2, Math.min(8, plotW / pts.length - 1));
  const volBars = pts
    .map((p) => {
      const h = (p.volume / maxVol) * (plotH * 0.22);
      const x = xOf(p.ts) - barW / 2;
      const y = padT + plotH - h;
      return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barW.toFixed(1)}" height="${h.toFixed(
        1
      )}" fill="rgba(102, 192, 244, 0.22)" />`;
    })
    .join('');

  // Price line & area polygon
  const linePts = pts.map((p) => `${xOf(p.ts).toFixed(1)},${yOf(p.price).toFixed(1)}`).join(' ');
  const areaPts = `${xOf(pts[0].ts).toFixed(1)},${(padT + plotH).toFixed(1)} ${linePts} ${xOf(
    pts[pts.length - 1].ts
  ).toFixed(1)},${(padT + plotH).toFixed(1)}`;

  // 7-day max dashed reference line
  const refLineHtml =
    max7d !== null && max7d >= yMin && max7d <= yMax
      ? `<line x1="${padL}" y1="${yOf(max7d).toFixed(1)}" x2="${W - padR}" y2="${yOf(max7d).toFixed(
          1
        )}" stroke="#3fb950" stroke-width="1.2" stroke-dasharray="5,4" />
         <text x="${W - padR - 4}" y="${(yOf(max7d) - 5).toFixed(
          1
        )}" text-anchor="end" fill="#3fb950" font-size="10.5" font-family="monospace">7d max ${esc(
          formatUsd(max7d)
        )}</text>`
      : '';

  stage.innerHTML = `
    <svg class="chart-svg" id="priceChartSvg" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
      <defs>
        <linearGradient id="priceAreaGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0%" stop-color="#66c0f4" stop-opacity="0.32" />
          <stop offset="100%" stop-color="#66c0f4" stop-opacity="0.01" />
        </linearGradient>
      </defs>
      ${yTicks.join('')}
      ${volBars}
      <polygon points="${areaPts}" fill="url(#priceAreaGrad)" />
      <polyline fill="none" stroke="#66c0f4" stroke-width="2.2" stroke-linejoin="round" points="${linePts}" />
      ${refLineHtml}
      ${xTicks.join('')}
      <line id="chartHoverLine" x1="0" y1="${padT}" x2="0" y2="${padT + plotH}" stroke="#8b949e" stroke-width="1" stroke-dasharray="3,3" style="display:none" />
      <circle id="chartHoverDot" cx="0" cy="0" r="4.5" fill="#66c0f4" stroke="#0d1117" stroke-width="2" style="display:none" />
      <rect id="chartHitRect" x="${padL}" y="${padT}" width="${plotW}" height="${plotH}" fill="transparent" style="cursor:crosshair" />
    </svg>
    <div id="chartTooltip" class="chart-tooltip hidden"></div>
  `;

  // Wire interactive hover crosshair
  const svg = document.getElementById('priceChartSvg');
  const hitRect = document.getElementById('chartHitRect');
  const hoverLine = document.getElementById('chartHoverLine');
  const hoverDot = document.getElementById('chartHoverDot');
  const tooltip = document.getElementById('chartTooltip');

  hitRect.addEventListener('mousemove', (e) => {
    const rect = svg.getBoundingClientRect();
    const relX = ((e.clientX - rect.left) / rect.width) * W;
    const clampedX = Math.max(padL, Math.min(W - padR, relX));
    const targetTs = minTs + ((clampedX - padL) / plotW) * tsSpan;

    // Nearest point by timestamp
    let best = pts[0];
    let bestDist = Math.abs(pts[0].ts - targetTs);
    for (let i = 1; i < pts.length; i++) {
      const dist = Math.abs(pts[i].ts - targetTs);
      if (dist < bestDist) {
        best = pts[i];
        bestDist = dist;
      }
    }

    const px = xOf(best.ts);
    const py = yOf(best.price);
    hoverLine.setAttribute('x1', px.toFixed(1));
    hoverLine.setAttribute('x2', px.toFixed(1));
    hoverLine.style.display = '';
    hoverDot.setAttribute('cx', px.toFixed(1));
    hoverDot.setAttribute('cy', py.toFixed(1));
    hoverDot.style.display = '';

    tooltip.classList.remove('hidden');
    tooltip.innerHTML = `
      <div style="font-weight:700; color:var(--accent); font-family:monospace; font-size:14px">${formatUsd(best.price)}</div>
      <div class="muted">${esc(new Date(best.ts).toLocaleString())}</div>
      <div class="muted">Volume: <strong>${best.volume.toLocaleString()}</strong> sold</div>
    `;

    const stageRect = stage.getBoundingClientRect();
    let left = e.clientX - stageRect.left + 14;
    if (left + 170 > stageRect.width) left = e.clientX - stageRect.left - 170;
    const top = Math.max(8, e.clientY - stageRect.top - 58);
    tooltip.style.left = `${left}px`;
    tooltip.style.top = `${top}px`;
  });

  hitRect.addEventListener('mouseleave', () => {
    hoverLine.style.display = 'none';
    hoverDot.style.display = 'none';
    tooltip.classList.add('hidden');
  });
}

// Inventory tab event listeners
let isLoadingInventory = false;
async function triggerLoadInventory(silent = false) {
  if (isLoadingInventory) return;
  isLoadingInventory = true;
  const btn = document.getElementById('btnLoadInventory');
  btn.disabled = true;
  btn.textContent = 'Loading...';
  try {
    const res = await api('/api/inventory/load', { method: 'POST', body: JSON.stringify({}) });
    state.inventory = res.inventory;
    renderInventoryExplorer();
    if (!silent) {
      toast(`Loaded ${res.inventory.items.length} inventory item(s)`, 'success');
    }
    if (Array.isArray(res.inventory.errors) && res.inventory.errors.length > 0) {
      toast(`Partial load warning: ${res.inventory.errors[0]}`, 'error');
    }
  } catch (err) {
    if (!silent) toast(err.message, 'error');
  } finally {
    isLoadingInventory = false;
    btn.disabled = false;
    btn.textContent = 'Load Inventory';
  }
}

document.getElementById('btnLoadInventory').addEventListener('click', () => triggerLoadInventory(false));

function getFetchChartBatchCount() {
  const inp = document.getElementById('inputFetchChartCount');
  const raw = Math.round(Number(inp?.value || 10));
  return Math.max(1, Math.min(500, Number.isFinite(raw) ? raw : 10));
}

function updateFetchNChartsLabel() {
  const btn = document.getElementById('btnFetchNCharts');
  if (!btn) return;
  const n = getFetchChartBatchCount();
  btn.textContent = `Load Next ${n} Chart${n === 1 ? '' : 's'}`;
}

async function runInventoryChartFetch({ maxCount = null } = {}) {
  const rows = getFilteredInventoryRows();
  if (rows.length === 0) return toast('No items in current filter.', 'info');

  // Deduplicate unique items in current filter/sort order
  const uniqueRows = [];
  const seen = new Set();
  for (const r of rows) {
    if (!r?.marketHashName) continue;
    const k = `${r.appId}:${r.marketHashName}`;
    if (seen.has(k)) continue;
    seen.add(k);
    uniqueRows.push(r);
  }

  let targetRows = uniqueRows;
  if (maxCount !== null && Number.isFinite(maxCount) && maxCount > 0) {
    // Prioritize items that do NOT have a full price chart loaded yet
    const unpriced = uniqueRows.filter(
      (r) => !r.marketSummary?.hasFullHistory || getItemUnitPrice(r) === null
    );
    const pool = unpriced.length > 0 ? unpriced : uniqueRows;
    targetRows = pool.slice(0, maxCount);
  }

  if (targetRows.length === 0) return toast('No items to fetch prices for.', 'info');

  const wrap = document.getElementById('priceProgressWrap');
  wrap.classList.remove('hidden');
  document.getElementById('priceProgressText').textContent = `Starting price & chart lookup for ${targetRows.length} unique item(s)...`;
  document.getElementById('priceProgressFill').style.width = '0%';

  try {
    const res = await api('/api/inventory/fetch-prices', {
      method: 'POST',
      body: JSON.stringify({
        items: targetRows.map((r) => ({
          appId: r.appId,
          pluginId: r.pluginId,
          marketHashName: r.marketHashName,
          publisherFeeRate: r.publisherFeeRate,
          demoPriceHint: r.demoPriceHint || null,
        })),
      }),
    });
    if (res.inventory) state.inventory = res.inventory;
    renderInventoryExplorer();
    toast(`Loaded prices & charts for ${res.summary.completed}/${res.summary.total} unique item(s).`, 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
}

(() => {
  const inp = document.getElementById('inputFetchChartCount');
  if (inp) {
    try {
      const saved = Number(localStorage.getItem('sas_fetch_chart_count'));
      if (Number.isInteger(saved) && saved >= 1 && saved <= 500) {
        inp.value = String(saved);
      }
    } catch {}
    updateFetchNChartsLabel();
    inp.addEventListener('input', () => {
      updateFetchNChartsLabel();
      try {
        localStorage.setItem('sas_fetch_chart_count', String(getFetchChartBatchCount()));
      } catch {}
    });
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        const btn = document.getElementById('btnFetchNCharts');
        if (btn && !btn.disabled) btn.click();
      }
    });
  }
})();

document.getElementById('btnFetchNCharts')?.addEventListener('click', () => {
  runInventoryChartFetch({ maxCount: getFetchChartBatchCount() });
});

document.getElementById('btnFetchAllPrices').addEventListener('click', () => {
  runInventoryChartFetch({ maxCount: null });
});

document.getElementById('btnStopFetchPrices').addEventListener('click', async () => {
  await api('/api/inventory/fetch-prices/stop', { method: 'POST' });
  toast('Stopping batch price lookup...', 'info');
});

['invSearch', 'invRuleFilter', 'invSort', 'invGroupDuplicates'].forEach((id) => {
  const el = document.getElementById(id);
  if (el) {
    el.addEventListener(id === 'invSearch' ? 'input' : 'change', renderInventoryExplorer);
  }
});

// Chart modal listeners
document.querySelectorAll('#chartTimeframeTabs .tf-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    state.chartTimeframe = btn.dataset.tf;
    renderChartModalContent();
  });
});

function closeChartModal() {
  document.getElementById('chartModal').classList.add('hidden');
}

document.getElementById('btnCloseChartModal').addEventListener('click', closeChartModal);
document.getElementById('chartModal').addEventListener('click', (e) => {
  if (e.target.id === 'chartModal') closeChartModal();
});
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeChartModal();
    closeDirectSellModal();
    closeStepUpModal();
  }
});

// --- Master-Password Vault Overlay & Security Settings ---
function clearVaultThrottleTimer() {
  if (vaultThrottleTimerId) {
    clearInterval(vaultThrottleTimerId);
    vaultThrottleTimerId = null;
  }
}

function updateVaultThrottleBanner() {
  const noteEl = document.getElementById('vaultThrottleNote');
  const submitBtn = document.getElementById('btnVaultUnlockSubmit');
  if (!noteEl || !submitBtn) return;

  const lockedUntil = Number(state.vault?.lockedUntilMs || 0);
  const remMs = lockedUntil - Date.now();
  if (remMs > 0) {
    const secs = Math.ceil(remMs / 1000);
    noteEl.textContent = `Too many failed attempts. Try again in ${secs}s...`;
    noteEl.classList.remove('hidden');
    submitBtn.disabled = true;
  } else {
    noteEl.classList.add('hidden');
    noteEl.textContent = '';
    submitBtn.disabled = false;
    clearVaultThrottleTimer();
  }
}

function renderVaultSecuritySettings() {
  const vault = state.vault;
  if (!vault) return;

  const osToggle = document.getElementById('toggleVaultOsUnlock');
  const osLbl = document.getElementById('vaultOsUnlockLabel');
  const osDesc = document.getElementById('vaultOsUnlockDesc');
  const support = vault.osAuthSupport || {};

  if (osToggle) {
    if (document.activeElement !== osToggle) {
      osToggle.checked = Boolean(vault.osUnlockEnabled && support.supported);
    }
    osToggle.disabled = !support.supported;
  }
  if (osLbl) {
    osLbl.textContent = support.supported
      ? `Unlock with ${support.label} by default`
      : 'Computer Face / PIN unlock unavailable on this system';
  }
  if (osDesc && !support.supported && support.reason) {
    osDesc.textContent = support.reason;
  }

  const badge = document.getElementById('vault2faStatusBadge');
  const startBtn = document.getElementById('btnStartVault2fa');
  const disableBtn = document.getElementById('btnDisableVault2fa');
  const is2faOn = Boolean(vault.twoFactorEnabled);

  if (badge) {
    badge.textContent = is2faOn
      ? `2FA Active (${vault.recoveryCodesRemaining ?? 0} recovery codes left)`
      : 'Not Enabled';
    badge.style.color = is2faOn ? 'var(--green)' : '';
  }
  startBtn?.classList.toggle('hidden', is2faOn);
  disableBtn?.classList.toggle('hidden', !is2faOn);
}

async function triggerOsUnlock({ isAuto = false } = {}) {
  const btn = document.getElementById('btnVaultOsUnlock');
  const errEl = document.getElementById('vaultOsUnlockError');
  if (errEl) {
    errEl.textContent = '';
    errEl.classList.add('hidden');
  }
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Waiting for Computer Sign-In...';
  }
  try {
    await api('/api/vault/unlock-os', { method: 'POST', body: JSON.stringify({}) });
    state.locked = false;
    state.authRequired = false;
    vaultPassphraseExpanded = false;
    await refreshFullState();
    connectSse();
    toast('Vault unlocked!', 'success');
  } catch (err) {
    if (err.data?.vault) {
      state.vault = err.data.vault;
    }
    if (!isAuto && errEl) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    } else if (isAuto && errEl && err.data?.code !== 'OS_AUTH_BUSY') {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      const lbl = state.vault?.osAuthSupport?.label || 'Windows Hello (Face / PIN)';
      btn.textContent = `Unlock with ${lbl}`;
    }
  }
}

function renderVaultOverlay() {
  const overlay = document.getElementById('vaultOverlay');
  if (!overlay) return;

  const vault = state.vault || { state: 'locked', unlocked: false };
  const needsOverlay = Boolean(state.locked || state.authRequired || !vault.unlocked || vault.state !== 'unlocked');

  const wasHidden = overlay.classList.contains('hidden');
  overlay.classList.toggle('hidden', !needsOverlay);
  if (!needsOverlay) {
    clearVaultThrottleTimer();
    vaultPassphraseExpanded = false;
    return;
  }
  if (wasHidden) {
    vaultLockEpoch += 1;
  }

  const titleEl = document.getElementById('vaultOverlayTitle');
  const subEl = document.getElementById('vaultOverlaySubtitle');
  const migBanner = document.getElementById('vaultMigrationBanner');
  const corruptBox = document.getElementById('vaultCorruptBox');
  const corruptMsg = document.getElementById('vaultCorruptMsg');
  const restoreBtn = document.getElementById('btnVaultRestoreBackup');
  const setupForm = document.getElementById('vaultSetupForm');
  const setupBtn = document.getElementById('btnVaultSetupSubmit');
  const osUnlockBox = document.getElementById('vaultOsUnlockBox');
  const osUnlockBtn = document.getElementById('btnVaultOsUnlock');
  const unlockForm = document.getElementById('vaultUnlockForm');
  const machineBanner = document.getElementById('vaultMachineChangedBanner');
  const unlock2faWrap = document.getElementById('vaultUnlock2faWrap');
  const unlock2faInp = document.getElementById('vaultUnlock2faCode');

  migBanner?.classList.add('hidden');
  corruptBox?.classList.add('hidden');
  setupForm?.classList.add('hidden');
  osUnlockBox?.classList.add('hidden');
  unlockForm?.classList.add('hidden');
  machineBanner?.classList.add('hidden');
  clearVaultThrottleTimer();

  if (vault.state === 'corrupt') {
    titleEl.textContent = 'Encrypted Vault Damaged';
    subEl.textContent = 'Your vault file could not be verified. Nothing was overwritten.';
    corruptBox?.classList.remove('hidden');
    if (corruptMsg) {
      corruptMsg.textContent =
        vault.error || 'Your encrypted vault file (data/vault.json) appears damaged or unreadable.';
    }
    if (restoreBtn) {
      restoreBtn.disabled = !vault.hasBackup;
      restoreBtn.textContent = vault.hasBackup ? 'Restore From vault.json.bak' : 'No Valid Backup Available';
    }
  } else if (vault.state === 'needs_migration') {
    titleEl.textContent = 'Upgrade to Master-Password Vault';
    subEl.textContent = 'Set a Master Passphrase to encrypt your existing saved Steam accounts.';
    migBanner?.classList.remove('hidden');
    setupForm?.classList.remove('hidden');
    if (setupBtn) setupBtn.textContent = 'Encrypt & Migrate Accounts';
    setTimeout(() => document.getElementById('vaultSetupPass')?.focus(), 50);
  } else if (vault.state === 'needs_setup') {
    titleEl.textContent = 'Create Master Passphrase';
    subEl.textContent = 'Protect your Steam accounts, tokens, and built-in SDA authenticator keys.';
    setupForm?.classList.remove('hidden');
    if (setupBtn) setupBtn.textContent = 'Create Vault & Continue';
    setTimeout(() => document.getElementById('vaultSetupPass')?.focus(), 50);
  } else {
    const canUseOs = Boolean(vault.osUnlockReady && !vault.machineChanged && !state.authRequired);
    const show2fa = Boolean(vault.requires2faOnUnlock || vault.machineChanged && vault.twoFactorEnabled);

    titleEl.textContent = vault.machineChanged
      ? 'Authorize New Computer'
      : state.authRequired
      ? 'Unlock Dashboard Session'
      : 'Encrypted Vault Locked';
    subEl.textContent = canUseOs
      ? `Sign in with ${vault.osAuthSupport?.label || 'your computer PIN / Face'} or your Master Passphrase.`
      : vault.machineChanged
      ? 'This vault was moved to a new computer. Verify your Master Passphrase and 2FA code to unlock.'
      : 'Enter your Master Passphrase to unlock your saved Steam accounts and built-in SDA keys.';

    if (machineBanner) {
      machineBanner.classList.toggle('hidden', !vault.machineChanged);
    }
    if (unlock2faWrap) {
      unlock2faWrap.classList.toggle('hidden', !show2fa);
      if (unlock2faInp) unlock2faInp.required = show2fa;
    }

    if (canUseOs) {
      osUnlockBox?.classList.remove('hidden');
      if (osUnlockBtn) {
        osUnlockBtn.textContent = `Unlock with ${vault.osAuthSupport?.label || 'Windows Hello (Face / PIN)'}`;
      }
      unlockForm?.classList.toggle('hidden', !vaultPassphraseExpanded);
      if (osUnlockPromptedEpoch !== vaultLockEpoch && !vaultPassphraseExpanded) {
        osUnlockPromptedEpoch = vaultLockEpoch;
        setTimeout(() => {
          if (state.locked && state.vault?.osUnlockReady) {
            triggerOsUnlock({ isAuto: true });
          }
        }, 120);
      }
    } else {
      unlockForm?.classList.remove('hidden');
      setTimeout(() => document.getElementById('vaultUnlockPass')?.focus(), 50);
    }

    updateVaultThrottleBanner();
    if (Number(vault.lockedUntilMs || 0) > Date.now()) {
      vaultThrottleTimerId = setInterval(updateVaultThrottleBanner, 500);
    }
  }

  // Render Emergency Passwordless Steam Authenticator Removal section on Lock Screen if any tokens exist
  const emBox = document.getElementById('vaultEmergencyUnlinkBox');
  const emSel = document.getElementById('vaultEmergencyAccountSel');
  const emAccounts = Array.isArray(state.emergencyUnlinkAccounts) ? state.emergencyUnlinkAccounts : [];
  if (emBox && emSel) {
    emBox.classList.toggle('hidden', emAccounts.length === 0);
    if (emAccounts.length > 0) {
      const prevEm = emSel.value;
      emSel.innerHTML = emAccounts
        .map(
          (a) =>
            `<option value="${esc(a.accountId)}">${esc(a.label || a.username || a.accountId)}${
              a.steamId ? ` (${esc(a.steamId)})` : ''
            }</option>`
        )
        .join('');
      if (prevEm && emAccounts.some((a) => a.accountId === prevEm)) {
        emSel.value = prevEm;
      }
    }
  }
}

document.getElementById('btnVaultEmergencyUnlink')?.addEventListener('click', async () => {
  const sel = document.getElementById('vaultEmergencyAccountSel');
  const ack = document.getElementById('vaultEmergencyAckHold');
  const msgEl = document.getElementById('vaultEmergencyMsg');
  const btn = document.getElementById('btnVaultEmergencyUnlink');
  const accountId = sel?.value || '';

  if (msgEl) {
    msgEl.classList.add('hidden');
    msgEl.style.color = '';
  }
  if (!accountId) return;
  if (!ack?.checked) {
    if (msgEl) {
      msgEl.textContent = 'Check the 15-day Steam hold confirmation box first.';
      msgEl.classList.remove('hidden');
    }
    return;
  }

  btn.disabled = true;
  const prevText = btn.textContent;
  btn.textContent = 'Removing Authenticator on Steam...';
  try {
    const res = await api('/api/sda/emergency-disable', {
      method: 'POST',
      body: JSON.stringify({ accountId, confirmedHold: true }),
    });
    state.emergencyUnlinkAccounts = Array.isArray(res.emergencyUnlinkAccounts)
      ? res.emergencyUnlinkAccounts
      : [];
    if (ack) ack.checked = false;
    toast(`Removed Steam Authenticator for ${res.label || accountId}! You can now set up your phone app.`, 'success');
    renderVaultOverlay();
  } catch (err) {
    if (msgEl) {
      msgEl.textContent = err.message;
      msgEl.classList.remove('hidden');
    }
  } finally {
    btn.disabled = false;
    btn.textContent = prevText;
  }
});

function clearSensitiveClientState() {
  state.account = null;
  state.accounts = { activeAccountId: null, accounts: [] };
  state.lastScan = null;
  state.inventory = null;
  state.confirmations = null;
  state.sda = null;
  state.sdaRevocationCode = null;
  state.sdaConfirmedRevCode = '';
  state.sdaTotpCache = {};
  state.sdaLoginApprovals = null;
  hideSdaRevealBox();
  closeStepUpModal();
  pendingVault2faSecret = '';
  pendingVault2faUri = '';
  const qrImg = document.getElementById('vault2faQrImg');
  if (qrImg) qrImg.removeAttribute('src');
  const v2faDisp = document.getElementById('vault2faSecretDisplay');
  if (v2faDisp) v2faDisp.textContent = '';
  document.getElementById('vault2faSetupBox')?.classList.add('hidden');
  document.getElementById('vault2faRecoveryBox')?.classList.add('hidden');
  const v2faRec = document.getElementById('vault2faRecoveryCodes');
  if (v2faRec) v2faRec.textContent = '';
  document.getElementById('transferGeneratedCodeBox')?.classList.add('hidden');
  const tCode = document.getElementById('transferGeneratedCode');
  if (tCode) tCode.textContent = '------';
  document.getElementById('clusterKeyRevealBox')?.classList.add('hidden');
  const cKeyDisp = document.getElementById('clusterKeyDisplay');
  if (cKeyDisp) cKeyDisp.textContent = '';
  const cKeyInp = document.getElementById('inputClusterPairKey');
  if (cKeyInp) cKeyInp.value = '';
  pendingClusterPairKey = '';
  state.cluster = null;
  document.getElementById('sidebarClusterPill')?.classList.add('hidden');
  const sidebarTotp = document.getElementById('sidebarTotpBox');
  if (sidebarTotp) sidebarTotp.classList.add('hidden');
}

document.getElementById('vaultSetupForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const passInp = document.getElementById('vaultSetupPass');
  const confirmInp = document.getElementById('vaultSetupConfirm');
  const errEl = document.getElementById('vaultSetupError');
  const btn = document.getElementById('btnVaultSetupSubmit');

  const pass = passInp.value;
  const confirm = confirmInp.value;
  errEl.classList.add('hidden');

  if (pass.length < 8) {
    errEl.textContent = 'Master Passphrase must be at least 8 characters long.';
    errEl.classList.remove('hidden');
    return;
  }
  if (pass !== confirm) {
    errEl.textContent = 'Passphrases do not match.';
    errEl.classList.remove('hidden');
    return;
  }

  btn.disabled = true;
  const origLabel = btn.textContent;
  btn.textContent = 'Encrypting Vault...';
  try {
    await api('/api/vault/setup', {
      method: 'POST',
      body: JSON.stringify({ passphrase: pass }),
    });
    passInp.value = '';
    confirmInp.value = '';
    state.locked = false;
    state.authRequired = false;
    await refreshFullState();
    connectSse();
    toast('Encrypted vault unlocked!', 'success');
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
    if (err.data?.vault) {
      state.vault = err.data.vault;
      renderVaultOverlay();
    }
  } finally {
    btn.disabled = false;
    btn.textContent = origLabel;
  }
});

document.getElementById('btnVaultOsUnlock')?.addEventListener('click', () => triggerOsUnlock({ isAuto: false }));
document.getElementById('btnShowPassphraseUnlock')?.addEventListener('click', () => {
  vaultPassphraseExpanded = !vaultPassphraseExpanded;
  const form = document.getElementById('vaultUnlockForm');
  form?.classList.toggle('hidden', !vaultPassphraseExpanded);
  if (vaultPassphraseExpanded) {
    setTimeout(() => document.getElementById('vaultUnlockPass')?.focus(), 30);
  }
});

document.getElementById('vaultUnlockForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const passInp = document.getElementById('vaultUnlockPass');
  const codeInp = document.getElementById('vaultUnlock2faCode');
  const codeWrap = document.getElementById('vaultUnlock2faWrap');
  const errEl = document.getElementById('vaultUnlockError');
  const btn = document.getElementById('btnVaultUnlockSubmit');

  const pass = passInp.value;
  const twoFactorCode = (codeInp?.value || '').trim();
  errEl.classList.add('hidden');
  if (!pass) return;

  btn.disabled = true;
  btn.textContent = 'Unlocking...';
  try {
    await api('/api/vault/unlock', {
      method: 'POST',
      body: JSON.stringify({ passphrase: pass, twoFactorCode: twoFactorCode || undefined }),
    });
    passInp.value = '';
    if (codeInp) codeInp.value = '';
    state.locked = false;
    state.authRequired = false;
    vaultPassphraseExpanded = false;
    await refreshFullState();
    connectSse();
    toast('Vault unlocked!', 'success');
  } catch (err) {
    if (err.data?.code === 'TWO_FACTOR_REQUIRED' || err.data?.code === 'INVALID_TWO_FACTOR_CODE') {
      codeWrap?.classList.remove('hidden');
      if (codeInp) {
        codeInp.required = true;
        codeInp.focus();
      }
    } else {
      passInp.value = '';
      passInp.focus();
    }
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
    if (err.data?.vault) {
      state.vault = err.data.vault;
      renderVaultOverlay();
    }
  } finally {
    btn.disabled = false;
    btn.textContent = 'Unlock Vault';
    updateVaultThrottleBanner();
  }
});

document.getElementById('btnVaultRestoreBackup')?.addEventListener('click', async () => {
  const btn = document.getElementById('btnVaultRestoreBackup');
  if (!window.confirm('Restore data/vault.json from the last known good backup (data/vault.json.bak)?')) return;
  btn.disabled = true;
  try {
    const res = await api('/api/vault/restore-backup', { method: 'POST', body: JSON.stringify({}) });
    state.vault = res.vault;
    renderVaultOverlay();
    toast('Vault restored from backup! Enter your Master Passphrase to unlock.', 'success');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
  }
});

async function lockVaultNow() {
  try {
    const res = await api('/api/vault/lock', { method: 'POST', body: JSON.stringify({}) });
    state.vault = res.vault || { state: 'locked', unlocked: false };
    state.locked = true;
    state.authRequired = false;
    clearSensitiveClientState();
    renderVaultOverlay();
    toast('Vault locked and keys wiped from memory.', 'info');
  } catch (err) {
    toast(err.message, 'error');
  }
}

document.getElementById('btnLockVault')?.addEventListener('click', lockVaultNow);
document.getElementById('btnSetupLockVault')?.addEventListener('click', lockVaultNow);

document.getElementById('btnSaveVaultAutoLock')?.addEventListener('click', async () => {
  const mins = Math.max(0, Math.min(1440, Math.round(Number(document.getElementById('inputVaultAutoLockMins')?.value || 0))));
  try {
    await api('/api/config', {
      method: 'POST',
      body: JSON.stringify({ general: { vaultAutoLockMinutes: mins } }),
    });
    await refreshFullState();
    toast(
      mins === 0 ? 'Auto-lock disabled (manual lock only).' : `Vault auto-lock set to ${mins} minute(s).`,
      'success'
    );
  } catch (err) {
    toast(err.message, 'error');
  }
});

document.getElementById('toggleVaultOsUnlock')?.addEventListener('change', async (e) => {
  const enabled = Boolean(e.target.checked);
  try {
    const res = await api('/api/vault/os-unlock', {
      method: 'POST',
      body: JSON.stringify({ enabled }),
    });
    if (res.vault) state.vault = res.vault;
    renderVaultSecuritySettings();
    toast(
      enabled
        ? `Default sign-in set to ${state.vault?.osAuthSupport?.label || 'Computer Face / PIN'}!`
        : 'Computer Face / PIN sign-in disabled (Master Passphrase will be required).',
      'success'
    );
  } catch (err) {
    e.target.checked = !enabled;
    toast(err.message, 'error');
  }
});

// --- Vault 2FA Setup & Management (New-Computer Protection) ---
document.getElementById('btnStartVault2fa')?.addEventListener('click', async () => {
  try {
    const res = await api('/api/vault/2fa/start', { method: 'POST', body: JSON.stringify({}) });
    pendingVault2faSecret = res.secretBase32 || '';
    pendingVault2faUri = res.otpauthUri || '';
    const disp = document.getElementById('vault2faSecretDisplay');
    if (disp) disp.textContent = pendingVault2faSecret;
    const qrImg = document.getElementById('vault2faQrImg');
    const qrWrap = document.getElementById('vault2faQrWrap');
    if (qrImg && res.qrDataUrl) {
      qrImg.src = res.qrDataUrl;
      qrWrap?.classList.remove('hidden');
    } else if (qrWrap) {
      qrWrap.classList.add('hidden');
    }
    document.getElementById('vault2faSetupBox')?.classList.remove('hidden');
    document.getElementById('vault2faVerifyCode')?.focus();
  } catch (err) {
    toast(err.message, 'error');
  }
});

document.getElementById('btnCancelVault2fa')?.addEventListener('click', () => {
  pendingVault2faSecret = '';
  pendingVault2faUri = '';
  const qrImg = document.getElementById('vault2faQrImg');
  if (qrImg) qrImg.removeAttribute('src');
  document.getElementById('vault2faSetupBox')?.classList.add('hidden');
  const inp = document.getElementById('vault2faVerifyCode');
  if (inp) inp.value = '';
});

document.getElementById('btnCopyVault2faSecret')?.addEventListener('click', async () => {
  if (!pendingVault2faSecret) return;
  try {
    await navigator.clipboard.writeText(pendingVault2faSecret);
    toast('Copied Vault 2FA secret key.', 'info');
  } catch {}
});

document.getElementById('btnCopyVault2faUri')?.addEventListener('click', async () => {
  if (!pendingVault2faUri) return;
  try {
    await navigator.clipboard.writeText(pendingVault2faUri);
    toast('Copied otpauth:// URI.', 'info');
  } catch {}
});

document.getElementById('btnConfirmVault2fa')?.addEventListener('click', async () => {
  const code = (document.getElementById('vault2faVerifyCode')?.value || '').trim();
  if (!code) return toast('Enter the 6-digit code from your authenticator app.', 'error');
  try {
    const res = await api('/api/vault/2fa/confirm', {
      method: 'POST',
      body: JSON.stringify({ code }),
    });
    pendingVault2faSecret = '';
    pendingVault2faUri = '';
    const qrImg = document.getElementById('vault2faQrImg');
    if (qrImg) qrImg.removeAttribute('src');
    document.getElementById('vault2faSetupBox')?.classList.add('hidden');
    document.getElementById('vault2faVerifyCode').value = '';
    if (res.vault) state.vault = res.vault;
    renderVaultSecuritySettings();

    const recBox = document.getElementById('vault2faRecoveryBox');
    const recPre = document.getElementById('vault2faRecoveryCodes');
    if (recBox && recPre && Array.isArray(res.recoveryCodes)) {
      recPre.textContent = res.recoveryCodes.join('\n');
      recBox.classList.remove('hidden');
    }
    toast('Vault 2FA enabled! Save your 8 backup recovery codes.', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
});

document.getElementById('btnCopyVaultRecoveryCodes')?.addEventListener('click', async () => {
  const text = document.getElementById('vault2faRecoveryCodes')?.textContent || '';
  if (!text) return;
  try {
    await navigator.clipboard.writeText(text);
    toast('Copied backup recovery codes.', 'info');
  } catch {}
});

document.getElementById('btnHideVaultRecoveryCodes')?.addEventListener('click', () => {
  document.getElementById('vault2faRecoveryBox')?.classList.add('hidden');
  const pre = document.getElementById('vault2faRecoveryCodes');
  if (pre) pre.textContent = '';
});

document.getElementById('btnDisableVault2fa')?.addEventListener('click', () => {
  openStepUpModal('disable_vault_2fa', { id: 'vault', label: 'Encrypted Vault' });
});

// --- Cross-Computer / Cross-OS Transfer Bundle Export & Import ---
document.getElementById('transferExportForm')?.addEventListener('submit', (e) => {
  e.preventDefault();
  const pass = document.getElementById('transferExportPass')?.value || '';
  const confirmPass = document.getElementById('transferExportPassConfirm')?.value || '';
  const includeHistory = Boolean(document.getElementById('transferIncludeHistory')?.checked);

  if (pass.length < 8) {
    return toast('Transfer Passphrase must be at least 8 characters long.', 'error');
  }
  if (pass !== confirmPass) {
    return toast('Transfer passphrases do not match.', 'error');
  }

  pendingTransferExport = { transferPassphrase: pass, includeHistory };
  openStepUpModal('export_transfer', { id: 'vault', label: 'Full Cross-Computer Transfer' });
});

document.getElementById('btnCopyTransferCode')?.addEventListener('click', async () => {
  const code = document.getElementById('transferGeneratedCode')?.textContent || '';
  if (!code || code === '------') return;
  try {
    await navigator.clipboard.writeText(code);
    toast('Copied 6-digit Transfer 2FA Code.', 'info');
  } catch {}
});

document.getElementById('btnHideTransferCode')?.addEventListener('click', () => {
  document.getElementById('transferGeneratedCodeBox')?.classList.add('hidden');
  const el = document.getElementById('transferGeneratedCode');
  if (el) el.textContent = '------';
});

function wireTransferFileLabelDetection(fileInputId, labelId) {
  document.getElementById(fileInputId)?.addEventListener('change', async (e) => {
    const file = e.target.files?.[0];
    const lbl = document.getElementById(labelId);
    if (!file || !lbl) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (parsed?.twoFactorMode === 'totp') {
        lbl.textContent = '6-Digit Vault Authenticator 2FA Code (or Backup Recovery Code)';
      } else {
        lbl.textContent = '6-Digit One-Time Transfer 2FA Code (shown on your old computer)';
      }
    } catch {
      lbl.textContent = '6-Digit 2FA / Transfer Code (Required)';
    }
  });
}

wireTransferFileLabelDetection('overlayTransferFile', 'overlayTransfer2faLabel');
wireTransferFileLabelDetection('setupTransferFile', 'setupTransfer2faLabel');

async function handleTransferImportSubmit({ fileInputId, passId, codeId, newMasterId, errId, btnId }) {
  const file = document.getElementById(fileInputId)?.files?.[0];
  const passInp = document.getElementById(passId);
  const codeInp = document.getElementById(codeId);
  const newMasterInp = document.getElementById(newMasterId);
  const errEl = errId ? document.getElementById(errId) : null;
  const btn = document.getElementById(btnId);

  if (errEl) {
    errEl.textContent = '';
    errEl.classList.add('hidden');
  }
  if (!file) {
    const msg = 'Choose a .sas-transfer.enc transfer file first.';
    if (errEl) { errEl.textContent = msg; errEl.classList.remove('hidden'); } else toast(msg, 'error');
    return;
  }

  const bundleText = await file.text();
  const transferPassphrase = passInp?.value || '';
  const twoFactorCode = (codeInp?.value || '').trim();
  const newMasterPassphrase = newMasterInp?.value || '';

  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Verifying 2FA & Restoring...';
  }
  try {
    const res = await api('/api/vault/transfer/import', {
      method: 'POST',
      body: JSON.stringify({
        bundle: bundleText,
        transferPassphrase,
        twoFactorCode,
        newMasterPassphrase,
      }),
    });
    if (passInp) passInp.value = '';
    if (codeInp) codeInp.value = '';
    if (newMasterInp) newMasterInp.value = '';
    state.locked = false;
    state.authRequired = false;
    vaultPassphraseExpanded = false;
    await refreshFullState();
    connectSse();
    const s = res.summary || {};
    toast(
      `Transfer complete! Restored ${s.accountCount || 0} account(s), ${s.sdaCount || 0} authenticator(s), and ${s.timedSellCount || 0} timed sell(s).`,
      'success'
    );
  } catch (err) {
    if (errEl) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    } else {
      toast(err.message, 'error');
    }
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = btnId === 'btnOverlayImportTransfer' ? 'Verify 2FA & Restore Everything' : 'Import & Restore Everything';
    }
  }
}

document.getElementById('overlayTransferImportForm')?.addEventListener('submit', (e) => {
  e.preventDefault();
  handleTransferImportSubmit({
    fileInputId: 'overlayTransferFile',
    passId: 'overlayTransferPass',
    codeId: 'overlayTransfer2faCode',
    newMasterId: 'overlayTransferNewMasterPass',
    errId: 'overlayTransferError',
    btnId: 'btnOverlayImportTransfer',
  });
});

document.getElementById('transferImportSetupForm')?.addEventListener('submit', (e) => {
  e.preventDefault();
  if (!window.confirm('Importing a transfer bundle will replace your current accounts, settings, and schedules on this PC. Continue?')) {
    return;
  }
  handleTransferImportSubmit({
    fileInputId: 'setupTransferFile',
    passId: 'setupTransferPass',
    codeId: 'setupTransfer2faCode',
    newMasterId: 'setupTransferNewMasterPass',
    errId: null,
    btnId: 'btnSetupImportTransfer',
  });
});

document.getElementById('changePassphraseForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const oldInp = document.getElementById('vaultOldPass');
  const newInp = document.getElementById('vaultNewPass');
  const confirmInp = document.getElementById('vaultNewPassConfirm');
  const btn = document.getElementById('btnChangePassphrase');

  if (newInp.value.length < 8) {
    toast('New Master Passphrase must be at least 8 characters long.', 'error');
    return;
  }
  if (newInp.value !== confirmInp.value) {
    toast('New passphrases do not match.', 'error');
    return;
  }

  btn.disabled = true;
  btn.textContent = 'Re-encrypting...';
  try {
    const res = await api('/api/vault/change-passphrase', {
      method: 'POST',
      body: JSON.stringify({ oldPassphrase: oldInp.value, newPassphrase: newInp.value }),
    });
    state.vault = res.vault || state.vault;
    oldInp.value = '';
    newInp.value = '';
    confirmInp.value = '';
    toast('Master Passphrase updated and vault re-encrypted!', 'success');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    btn.disabled = false;
    btn.textContent = 'Update Master Passphrase';
  }
});

// --- Built-in Authenticator (SDA) Tab & Step-Up Modal ---
function hideSdaRevealBox() {
  if (sdaRevealTimerId) {
    clearInterval(sdaRevealTimerId);
    sdaRevealTimerId = null;
  }
  const box = document.getElementById('sdaRevealBox');
  const codeEl = document.getElementById('sdaRevealCode');
  if (codeEl) codeEl.textContent = 'R-----';
  if (box) box.classList.add('hidden');
}

function showSdaRevealBox(label, revocationCode) {
  hideSdaRevealBox();
  const box = document.getElementById('sdaRevealBox');
  const labelEl = document.getElementById('sdaRevealLabel');
  const codeEl = document.getElementById('sdaRevealCode');
  const timerEl = document.getElementById('sdaRevealTimer');
  if (!box || !codeEl) return;

  labelEl.textContent = `Revocation Code for ${label} — Write this down safely!`;
  codeEl.textContent = revocationCode;
  box.classList.remove('hidden');

  let remaining = 15;
  if (timerEl) timerEl.textContent = `Auto-hides in ${remaining}s`;
  sdaRevealTimerId = setInterval(() => {
    remaining -= 1;
    if (remaining <= 0) {
      hideSdaRevealBox();
    } else if (timerEl) {
      timerEl.textContent = `Auto-hides in ${remaining}s`;
    }
  }, 1000);
}

document.getElementById('btnSdaHideReveal')?.addEventListener('click', hideSdaRevealBox);
document.getElementById('btnSdaCopyReveal')?.addEventListener('click', async () => {
  const code = document.getElementById('sdaRevealCode')?.textContent || '';
  if (!code || code === 'R-----') return;
  try {
    await navigator.clipboard.writeText(code);
    toast('Revocation code copied to clipboard.', 'info');
  } catch {
    toast('Could not copy to clipboard — copy manually.', 'error');
  }
});

function downloadTextFile(filename, content, contentType = 'application/json; charset=utf-8') {
  const blob = new Blob([content], { type: contentType });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function closeStepUpModal() {
  state.stepUpAction = null;
  document.getElementById('stepUpModal')?.classList.add('hidden');
  ['stepUpMasterPass', 'stepUpExportPass', 'stepUpDisableRevCode'].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
  const ackEl = document.getElementById('stepUpDisableAckHold');
  if (ackEl) ackEl.checked = false;
  const errEl = document.getElementById('stepUpError');
  if (errEl) {
    errEl.textContent = '';
    errEl.classList.add('hidden');
  }
}

function syncStepUpExportFields() {
  const fmt = document.getElementById('stepUpExportFormat')?.value || 'encrypted';
  document.getElementById('stepUpExportPassWrap')?.classList.toggle('hidden', fmt !== 'encrypted');
  document.getElementById('stepUpPlaintextWarn')?.classList.toggle('hidden', fmt !== 'plaintext');
}

function openStepUpModal(actionType, account) {
  state.stepUpAction = {
    type: actionType,
    accountId: account.id,
    accountLabel: account.label || account.username || account.id,
    hasRevocationCode: Boolean(account.hasRevocationCode),
  };
  const modal = document.getElementById('stepUpModal');
  const titleEl = document.getElementById('stepUpTitle');
  const subEl = document.getElementById('stepUpSubtitle');
  const warnEl = document.getElementById('stepUpWarning');
  const exportFields = document.getElementById('stepUpExportFields');
  const disableFields = document.getElementById('stepUpDisableFields');
  const masterPassWrap = document.getElementById('stepUpMasterPassWrap');
  const masterPassInp = document.getElementById('stepUpMasterPass');
  const disableRevWrap = document.getElementById('stepUpDisableRevWrap');
  const submitBtn = document.getElementById('btnConfirmStepUp');
  const errEl = document.getElementById('stepUpError');

  errEl.classList.add('hidden');
  warnEl.classList.add('hidden');
  exportFields.classList.add('hidden');
  disableFields.classList.add('hidden');

  if (actionType === 'reveal') {
    titleEl.textContent = 'Reveal Revocation Code (Rxxxxx)';
    subEl.textContent = `Verify your Master Passphrase to briefly reveal the recovery code for ${state.stepUpAction.accountLabel}.`;
    masterPassWrap?.classList.remove('hidden');
    if (masterPassInp) masterPassInp.required = true;
    submitBtn.textContent = 'Reveal Code';
    submitBtn.className = 'btn primary';
  } else if (actionType === 'export') {
    titleEl.textContent = 'Export Authenticator Backup (.maFile)';
    subEl.textContent = `Export Steam Guard secrets for ${state.stepUpAction.accountLabel}.`;
    exportFields.classList.remove('hidden');
    masterPassWrap?.classList.remove('hidden');
    if (masterPassInp) masterPassInp.required = true;
    document.getElementById('stepUpExportFormat').value = 'encrypted';
    syncStepUpExportFields();
    submitBtn.textContent = 'Download Backup';
    submitBtn.className = 'btn primary';
  } else if (actionType === 'disable_vault_2fa') {
    titleEl.textContent = 'Disable New-Computer Vault 2FA';
    subEl.textContent = 'Verify your Master Passphrase to disable 2FA protection on new computers.';
    masterPassWrap?.classList.remove('hidden');
    if (masterPassInp) masterPassInp.required = true;
    submitBtn.textContent = 'Disable Vault 2FA';
    submitBtn.className = 'btn danger';
  } else if (actionType === 'export_transfer') {
    titleEl.textContent = 'Export Encrypted Cross-Computer Transfer';
    subEl.textContent = 'Verify your Master Passphrase to package all accounts, Built-in SDA keys, and config for another computer/OS.';
    masterPassWrap?.classList.remove('hidden');
    if (masterPassInp) masterPassInp.required = true;
    submitBtn.textContent = 'Export Transfer File';
    submitBtn.className = 'btn primary';
  } else if (actionType === 'reveal_cluster_key') {
    titleEl.textContent = 'Reveal LAN Cluster Pairing Key';
    subEl.textContent = 'Verify your Master Passphrase to reveal your private LAN pairing key for linking another PC.';
    masterPassWrap?.classList.remove('hidden');
    if (masterPassInp) masterPassInp.required = true;
    submitBtn.textContent = 'Reveal Pairing Key';
    submitBtn.className = 'btn primary';
  } else if (actionType === 'set_cluster_key') {
    titleEl.textContent = 'Pair This PC With Another Computer';
    subEl.textContent = 'Verify your Master Passphrase to switch this PC to the pasted LAN Cluster Pairing Key.';
    masterPassWrap?.classList.remove('hidden');
    if (masterPassInp) masterPassInp.required = true;
    submitBtn.textContent = 'Confirm Pairing';
    submitBtn.className = 'btn success';
  } else if (actionType === 'disable') {
    titleEl.textContent = 'Remove Steam Guard Authenticator (No Password)';
    subEl.textContent = `Remove built-in Mobile Authenticator from ${state.stepUpAction.accountLabel} so you can use your phone app instead.`;
    disableFields.classList.remove('hidden');
    masterPassWrap?.classList.add('hidden');
    if (masterPassInp) masterPassInp.required = false;
    // Only show manual R-code input if the vault doesn't already have one stored (e.g. partial .maFile import)
    disableRevWrap?.classList.toggle('hidden', Boolean(account.hasRevocationCode));
    submitBtn.textContent = 'Remove Authenticator on Steam';
    submitBtn.className = 'btn danger';
  }

  modal.classList.remove('hidden');
  if (actionType !== 'disable') {
    setTimeout(() => masterPassInp?.focus(), 50);
  }
}

document.getElementById('stepUpExportFormat')?.addEventListener('change', syncStepUpExportFields);
document.getElementById('btnCloseStepUpModal')?.addEventListener('click', closeStepUpModal);
document.getElementById('btnCancelStepUp')?.addEventListener('click', closeStepUpModal);
document.getElementById('stepUpModal')?.addEventListener('click', (e) => {
  if (e.target.id === 'stepUpModal') closeStepUpModal();
});

document.getElementById('stepUpForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const action = state.stepUpAction;
  if (!action) return;

  const masterPass = document.getElementById('stepUpMasterPass').value;
  const errEl = document.getElementById('stepUpError');
  const submitBtn = document.getElementById('btnConfirmStepUp');
  errEl.classList.add('hidden');

  if (action.type === 'disable') {
    const ackHold = Boolean(document.getElementById('stepUpDisableAckHold')?.checked);
    if (!ackHold) {
      errEl.textContent = 'Please check the 15-day Steam hold confirmation box first.';
      errEl.classList.remove('hidden');
      return;
    }
    const manualRev = (document.getElementById('stepUpDisableRevCode')?.value || '').trim();
    if (!action.hasRevocationCode && !manualRev) {
      errEl.textContent = 'Enter your Rxxxxx revocation code to remove 2FA (none is stored for this imported account).';
      errEl.classList.remove('hidden');
      return;
    }

    submitBtn.disabled = true;
    const prevText = submitBtn.textContent;
    submitBtn.textContent = 'Removing 2FA on Steam...';
    try {
      await api(`/api/sda/${encodeURIComponent(action.accountId)}/disable`, {
        method: 'POST',
        body: JSON.stringify({
          confirmedHold: true,
          revocationCode: manualRev || undefined,
        }),
      });
      closeStepUpModal();
      await refreshFullState();
      toast('Steam Guard Mobile Authenticator removed! You can now set up your phone app.', 'success');
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = prevText;
    }
    return;
  }

  if (!masterPass) {
    errEl.textContent = 'Master Passphrase is required.';
    errEl.classList.remove('hidden');
    return;
  }

  if (action.type === 'export') {
    const fmt = document.getElementById('stepUpExportFormat').value;
    const expPass = document.getElementById('stepUpExportPass').value;
    if (fmt === 'encrypted' && expPass.length < 8) {
      errEl.textContent = 'Backup encryption passphrase must be at least 8 characters long.';
      errEl.classList.remove('hidden');
      return;
    }
  }

  submitBtn.disabled = true;
  const prevText = submitBtn.textContent;
  submitBtn.textContent = 'Verifying...';
  try {
    const stepRes = await api('/api/vault/step-up', {
      method: 'POST',
      body: JSON.stringify({ passphrase: masterPass }),
    });
    const stepUpToken = stepRes.stepUpToken;

    if (action.type === 'reveal') {
      const res = await api(`/api/sda/${encodeURIComponent(action.accountId)}/reveal-revocation`, {
        method: 'POST',
        body: JSON.stringify({ stepUpToken }),
      });
      const label = action.accountLabel;
      closeStepUpModal();
      showSdaRevealBox(label, res.revocationCode);
    } else if (action.type === 'export') {
      const format = document.getElementById('stepUpExportFormat').value;
      const exportPassphrase = document.getElementById('stepUpExportPass').value;
      const res = await api(`/api/sda/${encodeURIComponent(action.accountId)}/export-mafile`, {
        method: 'POST',
        body: JSON.stringify({ format, exportPassphrase, stepUpToken }),
      });
      closeStepUpModal();
      downloadTextFile(res.filename, res.content, res.contentType);
      toast(`Downloaded ${res.filename}`, 'success');
    } else if (action.type === 'disable_vault_2fa') {
      const res = await api('/api/vault/2fa/disable', {
        method: 'POST',
        body: JSON.stringify({ stepUpToken }),
      });
      if (res.vault) state.vault = res.vault;
      closeStepUpModal();
      renderVaultSecuritySettings();
      toast('Vault 2FA disabled.', 'info');
    } else if (action.type === 'export_transfer') {
      const opts = pendingTransferExport || {};
      const res = await api('/api/vault/transfer/export', {
        method: 'POST',
        body: JSON.stringify({
          stepUpToken,
          transferPassphrase: opts.transferPassphrase,
          includeHistory: opts.includeHistory !== false,
        }),
      });
      pendingTransferExport = null;
      document.getElementById('transferExportPass').value = '';
      document.getElementById('transferExportPassConfirm').value = '';
      closeStepUpModal();
      downloadTextFile(res.filename, res.content, res.contentType);
      if (res.transferCode) {
        const codeBox = document.getElementById('transferGeneratedCodeBox');
        const codeEl = document.getElementById('transferGeneratedCode');
        if (codeEl) codeEl.textContent = res.transferCode;
        codeBox?.classList.remove('hidden');
        toast(`Downloaded ${res.filename}! Write down the 6-digit Transfer 2FA Code shown below.`, 'success');
      } else {
        toast(`Downloaded ${res.filename}! Your Vault Authenticator 2FA code will be required on the new PC.`, 'success');
      }
    } else if (action.type === 'reveal_cluster_key') {
      const res = await api('/api/cluster/pairing-key/reveal', {
        method: 'POST',
        body: JSON.stringify({ stepUpToken }),
      });
      closeStepUpModal();
      const box = document.getElementById('clusterKeyRevealBox');
      const disp = document.getElementById('clusterKeyDisplay');
      if (disp) disp.textContent = res.clusterKey || '';
      box?.classList.remove('hidden');
      toast('Revealed LAN Cluster Pairing Key. Copy it to your 2nd PC!', 'info');
    } else if (action.type === 'set_cluster_key') {
      const res = await api('/api/cluster/pairing-key/set', {
        method: 'POST',
        body: JSON.stringify({ stepUpToken, clusterKey: pendingClusterPairKey }),
      });
      pendingClusterPairKey = '';
      const inp = document.getElementById('inputClusterPairKey');
      if (inp) inp.value = '';
      closeStepUpModal();
      if (res.cluster) state.cluster = res.cluster;
      renderClusterSettings();
      toast('Paired with LAN cluster! Discovering peers on your network...', 'success');
    }
  } catch (err) {
    errEl.textContent = err.message;
    errEl.classList.remove('hidden');
  } finally {
    submitBtn.disabled = false;
    submitBtn.textContent = prevText;
  }
});

async function pollAllSdaTotpCodes() {
  if (state.locked || isShuttingDown) return;
  const accounts = (state.accounts?.accounts || []).filter((a) => a.hasSharedSecret);
  if (accounts.length === 0) return;

  await Promise.all(
    accounts.map(async (acc) => {
      try {
        const res = await api(`/api/steam/auth-code?accountId=${encodeURIComponent(acc.id)}`);
        state.sdaTotpCache[acc.id] = { code: res.code, secondsRemaining: res.secondsRemaining };
      } catch {
        // Ignore transient errors
      }
    })
  );

  for (const acc of accounts) {
    const cached = state.sdaTotpCache[acc.id];
    const codeEl = document.getElementById(`sdaTotpCode-${acc.id}`);
    const timerEl = document.getElementById(`sdaTotpTimer-${acc.id}`);
    if (cached && codeEl) codeEl.textContent = cached.code;
    if (cached && timerEl) timerEl.textContent = `${cached.secondsRemaining}s`;
  }
}

function renderAuthenticatorTab() {
  const accounts = state.accounts?.accounts || [];
  const enrolledAccounts = accounts.filter((a) => a.hasSharedSecret);
  const pendingIncomplete = accounts.filter((a) => a.hasSharedSecret && !a.fullyEnrolled);
  const sda = state.sda || { state: 'idle' };

  // 1. Unfinished enrollment recovery banner
  const resumeBanner = document.getElementById('sdaResumeBanner');
  const resumeActions = document.getElementById('sdaResumeActions');
  if (resumeBanner && resumeActions) {
    const showResume = pendingIncomplete.length > 0 && sda.state === 'idle';
    resumeBanner.classList.toggle('hidden', !showResume);
    if (showResume) {
      resumeActions.innerHTML = pendingIncomplete
        .map(
          (acc) =>
            `<button type="button" class="btn primary btn-sm btn-sda-resume" data-id="${esc(acc.id)}">Resume ${esc(
              acc.label || acc.username
            )}</button>`
        )
        .join('');
      resumeActions.querySelectorAll('.btn-sda-resume').forEach((btn) => {
        btn.addEventListener('click', async () => {
          try {
            const res = await api('/api/sda/enroll/resume', {
              method: 'POST',
              body: JSON.stringify({ accountId: btn.dataset.id }),
            });
            state.sda = res.sda || state.sda;
            state.sdaRevocationCode = res.revocationCode || null;
            state.sdaConfirmedRevCode = '';
            renderAuthenticatorTab();
            toast('Resumed pending authenticator enrollment.', 'info');
          } catch (err) {
            toast(err.message, 'error');
          }
        });
      });
    }
  }

  // 2. Live Multi-Account TOTP Grid
  const countBadge = document.getElementById('sdaActiveCountBadge');
  if (countBadge) countBadge.textContent = `${enrolledAccounts.length} Enrolled`;
  const totpGrid = document.getElementById('sdaTotpGrid');
  if (totpGrid) {
    if (enrolledAccounts.length === 0) {
      totpGrid.innerHTML =
        '<div class="empty-cell">No accounts have Steam Guard secrets yet. Enroll an account below or import a <code>.maFile</code> in Setup.</div>';
    } else {
      totpGrid.innerHTML = enrolledAccounts
        .map((acc) => {
          const cached = state.sdaTotpCache[acc.id];
          return `
            <div class="sda-totp-card">
              <div style="display:flex; justify-content:space-between; align-items:center; gap:8px">
                <strong>${esc(acc.label || acc.username)}</strong>
                <span class="tag-badge">${acc.fullyEnrolled ? 'Active 2FA' : 'Pending SMS'}</span>
              </div>
              <div class="muted" style="font-size:12px">${esc(acc.username || acc.steamId || '')}</div>
              <div class="sda-totp-row">
                <span class="sda-totp-code" id="sdaTotpCode-${esc(acc.id)}">${esc(cached?.code || '-----')}</span>
                <span class="totp-timer" id="sdaTotpTimer-${esc(acc.id)}">${cached ? `${cached.secondsRemaining}s` : '30s'}</span>
                <button type="button" class="btn secondary btn-sm btn-copy-totp" data-id="${esc(acc.id)}">Copy</button>
              </div>
            </div>
          `;
        })
        .join('');

      totpGrid.querySelectorAll('.btn-copy-totp').forEach((btn) => {
        btn.addEventListener('click', async () => {
          const code = document.getElementById(`sdaTotpCode-${btn.dataset.id}`)?.textContent || '';
          if (!code || code === '-----') return;
          try {
            await navigator.clipboard.writeText(code);
            toast(`Copied Steam Guard code: ${code}`, 'success');
          } catch {
            toast('Could not copy to clipboard.', 'error');
          }
        });
      });
    }
  }

  // 2B. Sign-In Approvals Account Selector & List
  const approvalSel = document.getElementById('sdaApprovalAccount');
  const checkApprovalsBtn = document.getElementById('btnSdaCheckApprovals');
  if (approvalSel) {
    const prevApp = approvalSel.value || state.accounts?.activeAccountId || '';
    if (enrolledAccounts.length === 0) {
      approvalSel.innerHTML = '<option value="">No enrolled accounts</option>';
      approvalSel.disabled = true;
      if (checkApprovalsBtn) checkApprovalsBtn.disabled = true;
    } else {
      approvalSel.disabled = false;
      if (checkApprovalsBtn) checkApprovalsBtn.disabled = false;
      approvalSel.innerHTML = enrolledAccounts
        .map((a) => `<option value="${esc(a.id)}">${esc(a.label || a.username)}</option>`)
        .join('');
      if (enrolledAccounts.some((a) => a.id === prevApp)) {
        approvalSel.value = prevApp;
      }
    }
  }
  renderSdaLoginApprovals();

  // 3. Enroll Account Select Dropdown
  const enrollSel = document.getElementById('sdaEnrollAccount');
  if (enrollSel) {
    const prev = enrollSel.value;
    const eligible = accounts.filter((a) => !a.fullyEnrolled);
    enrollSel.innerHTML =
      '<option value="">-- Select an account --</option>' +
      eligible
        .map(
          (a) =>
            `<option value="${esc(a.id)}">${esc(a.label || a.username)} (${esc(a.username || 'no username')})</option>`
        )
        .join('');
    if (prev && eligible.some((a) => a.id === prev)) {
      enrollSel.value = prev;
    } else if (eligible.length === 1) {
      enrollSel.value = eligible[0].id;
    }
  }

  // 4. Enrollment Wizard Stage
  const stageBadge = document.getElementById('sdaStageBadge');
  const startBox = document.getElementById('sdaWizardStart');
  const activeBox = document.getElementById('sdaWizardActive');
  const wizardErrEl = document.getElementById('sdaWizardError');
  const stageLabels = {
    idle: 'Idle',
    authenticating: 'Signing In...',
    awaiting_login_guard: sda.awaitingDeviceConfirm && !sda.acceptsGuardCode
      ? 'Step 1: Approve Sign-In'
      : 'Step 1: Steam Guard Verification',
    enabling_2fa: 'Contacting Steam...',
    awaiting_revocation_confirm: 'Step 2: Save Revocation Code',
    awaiting_sms_code: 'Step 3: Enter SMS Code',
    finalizing: 'Finalizing 2FA...',
    uncertain: 'Verify / Retry Finalize',
    completed: 'Completed',
    error: 'Error',
  };
  if (stageBadge) stageBadge.textContent = stageLabels[sda.state] || sda.state;

  const isIdle = !sda.state || sda.state === 'idle' || sda.state === 'completed' || sda.state === 'error';
  startBox?.classList.toggle('hidden', !isIdle);
  activeBox?.classList.toggle('hidden', isIdle);

  if (wizardErrEl) {
    if (isIdle && sda.lastError) {
      wizardErrEl.textContent = sda.lastError;
      wizardErrEl.classList.remove('hidden');
    } else {
      wizardErrEl.textContent = '';
      wizardErrEl.classList.add('hidden');
    }
  }

  if (!isIdle && activeBox) {
    const errHtml = sda.lastError ? `<div class="vault-error">${esc(sda.lastError)}</div>` : '';
    if (sda.state === 'awaiting_login_guard') {
      const acceptsCode = Boolean(sda.acceptsGuardCode);
      const awaitingApproval = Boolean(sda.awaitingDeviceConfirm);
      const interactionNote = sda.remoteInteractionSeen
        ? '<div style="margin-top:6px; color:var(--accent); font-weight:600">Sign-in prompt opened on your device — tap Approve to continue automatically...</div>'
        : '';

      if (awaitingApproval && !acceptsCode) {
        activeBox.innerHTML = `
          <div class="alert-box">
            <strong>Approve Sign-In to Continue (No Code Needed)</strong><br />
            Steam sent a sign-in confirmation request via <strong>${esc(sda.guardDomain || 'Steam Mobile App')}</strong> for <strong>${esc(sda.accountLabel)}</strong>.
            Tap <strong>Approve</strong> (or click the link in your email) — this page will automatically move to Step 2 as soon as you approve.
            ${interactionNote}
          </div>
          ${errHtml}
          <div class="btn-row">
            <button type="button" class="btn secondary" id="btnSdaCancelEnroll">Cancel</button>
          </div>
        `;
      } else {
        activeBox.innerHTML = `
          <div class="alert-box">
            <strong>Steam Login Verification Required</strong><br />
            ${
              awaitingApproval
                ? `Tap <strong>Approve</strong> on your <strong>${esc(sda.guardDomain || 'Steam Mobile App')}</strong> notification (no code needed — continues automatically), <strong>OR</strong> enter the 5-character Guard code below for <strong>${esc(sda.accountLabel)}</strong>.`
                : `Enter the Steam Guard code sent to <strong>${esc(sda.guardDomain || 'your email')}</strong> for <strong>${esc(sda.accountLabel)}</strong>.`
            }
            ${interactionNote}
          </div>
          ${errHtml}
          <label class="field">
            <span>Steam Guard Login Code${awaitingApproval ? ' (Optional if approving on phone)' : ''}</span>
            <input type="text" id="sdaLoginGuardInput" maxlength="10" autocomplete="off" placeholder="e.g. X7K9P" style="font-family:monospace" />
          </label>
          <div class="btn-row">
            <button type="button" class="btn primary" id="btnSdaSubmitLoginGuard">Submit Guard Code</button>
            <button type="button" class="btn secondary" id="btnSdaCancelEnroll">Cancel</button>
          </div>
        `;
      }
    } else if (sda.state === 'awaiting_revocation_confirm') {
      const revDisplay = state.sdaRevocationCode || '(Use Reveal Code on the right if reloaded)';
      activeBox.innerHTML = `
        <div class="alert-box danger">
          <strong>WRITE DOWN YOUR REVOCATION CODE NOW!</strong><br />
          Steam generated your emergency recovery code and saved an encrypted backup${
            sda.recoveryFileName ? ` (<code>data/${esc(sda.recoveryFileName)}</code>)` : ''
          }. You MUST re-type this code below before Steam will activate 2FA.
        </div>
        <div class="sda-reveal-box">
          <div style="display:flex; justify-content:space-between; align-items:center; gap:8px; flex-wrap:wrap">
            <div class="sda-revocation-code">${esc(revDisplay)}</div>
            ${
              state.sdaRevocationCode
                ? '<button type="button" class="btn secondary btn-sm" id="btnSdaCopyWizardRev">Copy</button>'
                : ''
            }
          </div>
        </div>
        ${errHtml}
        <label class="field">
          <span>Re-type your Revocation Code (Rxxxxx) to prove you saved it</span>
          <input type="text" id="sdaConfirmRevInput" maxlength="16" autocomplete="off" placeholder="e.g. R12345" style="font-family:monospace" />
        </label>
        <div class="btn-row">
          <button type="button" class="btn primary" id="btnSdaConfirmRev">Confirm Saved &amp; Continue to SMS</button>
          <button type="button" class="btn secondary" id="btnSdaCancelEnroll">Cancel Session</button>
        </div>
      `;
    } else if (sda.state === 'awaiting_sms_code' || sda.state === 'uncertain') {
      activeBox.innerHTML = `
        <div class="alert-box">
          <strong>Enter Steam SMS / Email Activation Code</strong><br />
          Check your phone SMS (or email) from Steam for <strong>${esc(sda.accountLabel)}</strong> and enter the activation code below to finish linking this built-in authenticator.
        </div>
        ${errHtml}
        <label class="field">
          <span>SMS / Email Activation Code</span>
          <input type="text" id="sdaSmsCodeInput" maxlength="20" autocomplete="off" placeholder="e.g. 12345" style="font-family:monospace" />
        </label>
        ${
          !state.sdaConfirmedRevCode
            ? `<label class="field">
                <span>Confirm Revocation Code (Rxxxxx)</span>
                <input type="text" id="sdaFinalRevInput" maxlength="16" autocomplete="off" placeholder="e.g. R12345" style="font-family:monospace" />
              </label>`
            : ''
        }
        ${
          sda.needsReauth
            ? `<label class="field">
                <span>Steam Password (if not saved in vault — needed after restart)</span>
                <input type="password" id="sdaFinalPasswordInput" autocomplete="off" placeholder="Leave blank to use saved password" />
              </label>`
            : ''
        }
        <div class="btn-row">
          <button type="button" class="btn success" id="btnSdaFinalize">Finalize Built-in Authenticator</button>
          <button type="button" class="btn secondary" id="btnSdaCancelEnroll">Pause / Cancel</button>
        </div>
      `;
    } else {
      activeBox.innerHTML = `
        <div class="alert-box">
          <strong>${esc(stageLabels[sda.state] || 'Working...')}</strong><br />
          Communicating with Steam for <strong>${esc(sda.accountLabel || 'account')}</strong>...
        </div>
        ${errHtml}
        <div class="btn-row">
          <button type="button" class="btn secondary" id="btnSdaCancelEnroll">Cancel</button>
        </div>
      `;
    }

    // Bind dynamic wizard buttons
    document.getElementById('btnSdaCopyWizardRev')?.addEventListener('click', async () => {
      if (!state.sdaRevocationCode) return;
      try {
        await navigator.clipboard.writeText(state.sdaRevocationCode);
        toast('Revocation code copied.', 'info');
      } catch {}
    });

    document.getElementById('btnSdaSubmitLoginGuard')?.addEventListener('click', async () => {
      const code = document.getElementById('sdaLoginGuardInput')?.value.trim();
      if (!code) return toast('Enter the Steam Guard login code.', 'error');
      const btn = document.getElementById('btnSdaSubmitLoginGuard');
      btn.disabled = true;
      btn.textContent = 'Verifying...';
      try {
        const res = await api('/api/sda/enroll/guard-code', {
          method: 'POST',
          body: JSON.stringify({ code }),
        });
        state.sda = res.sda || state.sda;
        if (res.revocationCode) state.sdaRevocationCode = res.revocationCode;
        renderAuthenticatorTab();
        toast('Steam login verified! Save your revocation code now.', 'success');
      } catch (err) {
        toast(err.message, 'error');
        if (err.data?.sda) state.sda = err.data.sda;
        renderAuthenticatorTab();
      }
    });

    document.getElementById('btnSdaConfirmRev')?.addEventListener('click', async () => {
      const typed = document.getElementById('sdaConfirmRevInput')?.value.trim();
      if (!typed) return toast('Re-type your Rxxxxx revocation code first.', 'error');
      try {
        const res = await api('/api/sda/enroll/confirm-revocation', {
          method: 'POST',
          body: JSON.stringify({ revocationCode: typed }),
        });
        state.sdaConfirmedRevCode = typed.toUpperCase();
        state.sda = res.sda || state.sda;
        renderAuthenticatorTab();
        toast('Revocation code verified! Now enter your SMS activation code.', 'success');
      } catch (err) {
        toast(err.message, 'error');
      }
    });

    document.getElementById('btnSdaFinalize')?.addEventListener('click', async () => {
      const activationCode = document.getElementById('sdaSmsCodeInput')?.value.trim();
      const confirmedRevocationCode =
        state.sdaConfirmedRevCode || document.getElementById('sdaFinalRevInput')?.value.trim() || '';
      const password = document.getElementById('sdaFinalPasswordInput')?.value || undefined;
      if (!activationCode) return toast('Enter the SMS/Email activation code.', 'error');
      if (!confirmedRevocationCode) return toast('Enter your Rxxxxx revocation code to confirm.', 'error');

      const btn = document.getElementById('btnSdaFinalize');
      btn.disabled = true;
      btn.textContent = 'Finalizing...';
      try {
        const res = await api('/api/sda/enroll/finalize', {
          method: 'POST',
          body: JSON.stringify({ activationCode, confirmedRevocationCode, password }),
        });
        state.sda = res.sda || { state: 'idle' };
        state.sdaRevocationCode = null;
        state.sdaConfirmedRevCode = '';
        await refreshFullState();
        toast('Built-in Steam Guard Authenticator is now ACTIVE!', 'success');
      } catch (err) {
        toast(err.message, 'error');
        if (err.data?.sda) state.sda = err.data.sda;
        renderAuthenticatorTab();
      }
    });

    document.getElementById('btnSdaCancelEnroll')?.addEventListener('click', async () => {
      try {
        const res = await api('/api/sda/enroll/cancel', { method: 'POST', body: JSON.stringify({}) });
        state.sda = res.sda || { state: 'idle' };
        state.sdaRevocationCode = null;
        state.sdaConfirmedRevCode = '';
        renderAuthenticatorTab();
        toast('Enrollment wizard session closed (any committed pending secrets remain safely saved in vault).', 'info');
      } catch (err) {
        toast(err.message, 'error');
      }
    });
  }

  // 5. Manage Enrolled Authenticators List
  const manageList = document.getElementById('sdaManageList');
  if (manageList) {
    const manageable = accounts.filter((a) => a.hasSharedSecret || a.hasRevocationCode);
    if (manageable.length === 0) {
      manageList.innerHTML = '<div class="empty-cell">No enrolled authenticators to manage yet.</div>';
    } else {
      manageList.innerHTML = manageable
        .map(
          (acc) => `
          <div class="conf-item" style="align-items:flex-start">
            <div>
              <div style="font-weight:700">${esc(acc.label || acc.username)}</div>
              <div class="muted" style="font-size:12px">${esc(acc.username || '')}${
            acc.steamId ? ` · SteamID ${esc(acc.steamId)}` : ''
          }</div>
              <div class="badges-row" style="margin-top:6px">
                ${acc.sdaManaged ? '<span class="tag-badge" style="color:var(--accent)">Built-in SDA</span>' : '<span class="tag-badge">Imported .maFile</span>'}
                ${acc.fullyEnrolled ? '<span class="plan-badge auto">Enrolled</span>' : '<span class="plan-badge hold">Pending Finalization</span>'}
                ${acc.hasIdentitySecret ? '<span class="tag-badge">Auto-Confirm Ready</span>' : ''}
                ${acc.archivedAuthenticatorCount > 0 ? `<span class="tag-badge">Archived: ${acc.archivedAuthenticatorCount}</span>` : ''}
              </div>
            </div>
            <div class="btn-row">
              ${
                acc.hasRevocationCode
                  ? `<button type="button" class="btn secondary btn-sm btn-sda-reveal" data-id="${esc(acc.id)}">Reveal R-Code</button>`
                  : ''
              }
              ${
                acc.hasSharedSecret
                  ? `<button type="button" class="btn secondary btn-sm btn-sda-clone" data-id="${esc(acc.id)}" title="Use this same authenticator on another PC with zero Steam hold">Clone to 2nd PC</button>`
                  : ''
              }
              ${
                acc.hasSharedSecret
                  ? `<button type="button" class="btn secondary btn-sm btn-sda-export" data-id="${esc(acc.id)}">Export Backup</button>`
                  : ''
              }
              <button type="button" class="btn danger btn-sm btn-sda-disable" data-id="${esc(acc.id)}">Disable 2FA</button>
            </div>
          </div>
        `
        )
        .join('');

      manageList.querySelectorAll('.btn-sda-reveal').forEach((btn) => {
        btn.addEventListener('click', () => {
          const acc = accounts.find((a) => a.id === btn.dataset.id);
          if (acc) openStepUpModal('reveal', acc);
        });
      });
      manageList.querySelectorAll('.btn-sda-clone').forEach((btn) => {
        btn.addEventListener('click', () => {
          openSettingsSubtab('cluster');
          toast('Export a Transfer Bundle or share your LAN Pairing Key so both PCs run this authenticator with zero hold!', 'info');
        });
      });
      manageList.querySelectorAll('.btn-sda-export').forEach((btn) => {
        btn.addEventListener('click', () => {
          const acc = accounts.find((a) => a.id === btn.dataset.id);
          if (acc) openStepUpModal('export', acc);
        });
      });
      manageList.querySelectorAll('.btn-sda-disable').forEach((btn) => {
        btn.addEventListener('click', () => {
          const acc = accounts.find((a) => a.id === btn.dataset.id);
          if (acc) openStepUpModal('disable', acc);
        });
      });
    }
  }
}

document.getElementById('btnSdaJumpConfirmations')?.addEventListener('click', () => {
  document.querySelector('.nav-btn[data-tab="confirmations"]')?.click();
});

function renderSdaLoginApprovals() {
  const listEl = document.getElementById('sdaApprovalsList');
  if (!listEl) return;
  const data = state.sdaLoginApprovals;
  if (!data) {
    listEl.innerHTML =
      '<div class="empty-cell">Click <strong>Check Sign-In Requests</strong> while a Steam login is waiting for Mobile App approval.</div>';
    return;
  }

  const sessions = Array.isArray(data.sessions) ? data.sessions : [];
  if (sessions.length === 0) {
    listEl.innerHTML = `<div class="empty-cell">No pending Steam sign-in requests for <strong>${esc(
      data.accountLabel || 'selected account'
    )}</strong> (checked ${new Date(data.checkedAt).toLocaleTimeString()}).</div>`;
    return;
  }

  listEl.innerHTML = sessions
    .map((s) => {
      const locParts = [s.city, s.state, s.geoloc].filter(Boolean);
      const locText = locParts.length > 0 ? locParts.join(', ') : 'Unknown location';
      return `
        <div class="conf-item" style="align-items:center">
          <div>
            <div style="font-weight:700; font-size:14px">
              ${esc(s.deviceFriendlyName || 'Steam Sign-In')}
              <span class="tag-badge" style="margin-left:6px">${esc(s.platformLabel || 'Steam')}</span>
              ${s.locationMismatch ? '<span class="plan-badge err" style="margin-left:6px">Unusual Location</span>' : ''}
            </div>
            <div class="muted" style="margin-top:4px; font-size:12.5px">
              Account: <strong>${esc(s.accountLabel)}</strong> · Location: ${esc(locText)}${s.ip ? ` · IP: <code>${esc(s.ip)}</code>` : ''}
            </div>
          </div>
          <div class="btn-row">
            <button type="button" class="btn success btn-sm btn-sda-approve-session" data-account-id="${esc(s.accountId)}" data-client-id="${esc(s.clientId)}" data-version="${esc(s.version)}" data-persistence="${esc(s.requestedPersistence)}" data-approve="true">Approve Sign-In</button>
            <button type="button" class="btn danger btn-sm btn-sda-approve-session" data-account-id="${esc(s.accountId)}" data-client-id="${esc(s.clientId)}" data-version="${esc(s.version)}" data-persistence="${esc(s.requestedPersistence)}" data-approve="false">Deny</button>
          </div>
        </div>
      `;
    })
    .join('');

  listEl.querySelectorAll('.btn-sda-approve-session').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const approve = btn.dataset.approve === 'true';
      btn.disabled = true;
      try {
        await api('/api/sda/login-approvals/respond', {
          method: 'POST',
          body: JSON.stringify({
            accountId: btn.dataset.accountId,
            clientId: btn.dataset.clientId,
            version: Number(btn.dataset.version || 1),
            persistence: Number(btn.dataset.persistence || 1),
            approve,
          }),
        });
        toast(approve ? 'Steam sign-in approved!' : 'Steam sign-in denied.', approve ? 'success' : 'info');
        if (state.sdaLoginApprovals?.sessions) {
          state.sdaLoginApprovals.sessions = state.sdaLoginApprovals.sessions.filter(
            (x) => x.clientId !== btn.dataset.clientId
          );
          renderSdaLoginApprovals();
        }
      } catch (err) {
        toast(err.message, 'error');
        btn.disabled = false;
      }
    });
  });
}

async function checkPendingSdaLoginApprovals() {
  const accountId = document.getElementById('sdaApprovalAccount')?.value || '';
  const btn = document.getElementById('btnSdaCheckApprovals');
  if (!accountId) return toast('Enroll an account or import a .maFile first.', 'error');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Checking...';
  }
  try {
    const res = await api(`/api/sda/login-approvals?accountId=${encodeURIComponent(accountId)}`);
    state.sdaLoginApprovals = res;
    renderSdaLoginApprovals();
    if (res.sessions?.length > 0) {
      toast(`Found ${res.sessions.length} pending Steam sign-in request(s)!`, 'info');
    }
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Check Sign-In Requests';
    }
  }
}

document.getElementById('btnSdaCheckApprovals')?.addEventListener('click', checkPendingSdaLoginApprovals);

async function submitSdaQrApproval(approve) {
  const accountId = document.getElementById('sdaApprovalAccount')?.value || '';
  const qrInput = document.getElementById('sdaQrUrlInput');
  const qrUrl = (qrInput?.value || '').trim();
  if (!accountId) return toast('Select an enrolled account first.', 'error');
  if (!qrUrl) return toast('Paste a Steam QR login URL (https://s.team/q/...) first.', 'error');
  try {
    await api('/api/sda/login-approvals/respond', {
      method: 'POST',
      body: JSON.stringify({ accountId, qrUrl, approve }),
    });
    if (qrInput) qrInput.value = '';
    toast(approve ? 'Steam QR sign-in approved!' : 'Steam QR sign-in denied.', approve ? 'success' : 'info');
  } catch (err) {
    toast(err.message, 'error');
  }
}

document.getElementById('btnSdaApproveQr')?.addEventListener('click', () => submitSdaQrApproval(true));
document.getElementById('btnSdaDenyQr')?.addEventListener('click', () => submitSdaQrApproval(false));

document.getElementById('btnSdaStart')?.addEventListener('click', async () => {
  const accountId = document.getElementById('sdaEnrollAccount')?.value;
  const password = document.getElementById('sdaEnrollPassword')?.value || undefined;
  const acknowledgedHolds = Boolean(document.getElementById('sdaAckHolds')?.checked);
  const btn = document.getElementById('btnSdaStart');

  if (!accountId) return toast('Select a saved Steam account first.', 'error');
  if (!acknowledgedHolds) {
    return toast('Please check the Steam 7–15 day hold acknowledgment box first.', 'error');
  }

  btn.disabled = true;
  btn.textContent = 'Starting...';
  try {
    const res = await api('/api/sda/enroll/start', {
      method: 'POST',
      body: JSON.stringify({ accountId, password, acknowledgedHolds }),
    });
    document.getElementById('sdaEnrollPassword').value = '';
    state.sda = res.sda || state.sda;
    state.sdaRevocationCode = res.revocationCode || null;
    state.sdaConfirmedRevCode = '';
    renderAuthenticatorTab();
    toast(
      res.state === 'awaiting_login_guard'
        ? res.awaitingDeviceConfirm && !res.acceptsGuardCode
          ? 'Tap Approve on the Steam notification on your phone (or email link) — no code needed!'
          : res.awaitingDeviceConfirm
          ? 'Tap Approve on your phone (or enter a 5-character Guard code).'
          : 'Check your email / Steam Guard for the login verification code.'
        : 'Authenticator initialized! Save your Rxxxxx revocation code.',
      'info'
    );
  } catch (err) {
    toast(err.message, 'error');
    if (err.data?.sda) state.sda = err.data.sda;
    renderAuthenticatorTab();
  } finally {
    btn.disabled = false;
    btn.textContent = 'Start Enrollment';
  }
});

// --- Live 2FA Guard Code Widget ---
async function pollTotpCode() {
  if (state.locked || isShuttingDown) return;
  const box = document.getElementById('sidebarTotpBox');
  if (!state.account?.hasSharedSecret) {
    box?.classList.add('hidden');
  } else {
    try {
      const res = await api('/api/steam/auth-code');
      box?.classList.remove('hidden');
      document.getElementById('sidebarTotpCode').textContent = res.code;
      document.getElementById('sidebarTotpTimer').textContent = `${res.secondsRemaining}s`;
    } catch {
      box?.classList.add('hidden');
    }
  }
  if (activeTab === 'authenticator') {
    pollAllSdaTotpCodes();
  }
}

// --- Multi-Device LAN Sync & Failover UI ---
function renderClusterSettings() {
  const c = state.cluster;
  const pill = document.getElementById('sidebarClusterPill');
  const tabBadge = document.getElementById('settingsClusterPeerBadge');
  const roleBadge = document.getElementById('clusterRoleBadge');
  const roleBanner = document.getElementById('clusterRoleBanner');
  const cidBadge = document.getElementById('clusterIdBadge');
  const nodesEl = document.getElementById('clusterNodesList');

  if (!c) {
    pill?.classList.add('hidden');
    tabBadge?.classList.add('hidden');
    return;
  }

  // Sidebar pill: show whenever 1+ peer is online OR this PC is in standby/standby_only mode
  const showPill = Boolean(c.enabled && (c.peerCount > 0 || c.role === 'standby'));
  if (pill) {
    pill.classList.toggle('hidden', !showPill);
    pill.classList.remove('primary', 'standby');
    if (showPill) {
      if (c.isPrimary) {
        pill.classList.add('primary');
        pill.innerHTML = `<span>LAN: PRIMARY</span><span>${c.onlineCount} PCs</span>`;
        pill.title = c.reason || 'This PC is Primary and runs Auto-Sell & Auto-Confirm';
      } else {
        pill.classList.add('standby');
        pill.innerHTML = `<span>LAN: STANDBY</span><span>${esc(c.leaderName || 'Primary')}</span>`;
        pill.title = c.reason || 'This PC is in Standby — live 2FA codes only until Primary goes offline';
      }
    }
  }

  if (tabBadge) {
    tabBadge.classList.toggle('hidden', !c.enabled || c.onlineCount < 2);
    tabBadge.textContent = `${c.onlineCount} PCs`;
  }

  if (roleBadge) {
    if (!c.enabled) {
      roleBadge.className = 'tag-badge';
      roleBadge.textContent = 'STANDALONE (OFF)';
    } else if (c.isPrimary) {
      roleBadge.className = 'plan-badge auto';
      roleBadge.textContent = 'PRIMARY (AUTO-SELL ACTIVE)';
    } else {
      roleBadge.className = 'plan-badge hold';
      roleBadge.textContent = 'STANDBY (CODES ONLY)';
    }
  }

  if (roleBanner) {
    roleBanner.className = c.socketError
      ? 'alert-box warn'
      : !c.enabled
      ? 'alert-box'
      : c.isPrimary
      ? 'alert-box'
      : 'alert-box warn';
    roleBanner.innerHTML = c.socketError
      ? `<strong>LAN Socket Notice:</strong> ${esc(c.socketError)} — running locally as Primary.`
      : `<strong>${c.isPrimary ? 'This PC triggers Auto-Sell, Timed Sells & Auto-Confirm:' : 'Standby Mode (No Duplicate Sells):'}</strong> ${esc(
          c.reason || ''
        )}`;
  }

  if (cidBadge) {
    cidBadge.textContent = c.clusterId ? `Cluster: ${c.clusterId}` : 'Cluster: —';
  }

  // Sync config form inputs (without clobbering focused input)
  const cfg = state.config?.cluster || {};
  const setChk = (id, v) => {
    const el = document.getElementById(id);
    if (el && document.activeElement !== el) el.checked = Boolean(v);
  };
  const setVal = (id, v) => {
    const el = document.getElementById(id);
    if (el && document.activeElement !== el) el.value = String(v);
  };
  setChk('clusterEnabled', cfg.enabled !== false);
  setVal('clusterNodeName', cfg.nodeName || c.self?.nodeName || '');
  setVal('clusterPriority', cfg.priority ?? c.self?.priority ?? 100);
  setVal('clusterRoleMode', cfg.roleMode || c.self?.roleMode || 'auto');
  setVal('clusterFailoverSec', cfg.failoverTimeoutSec ?? c.failoverTimeoutSec ?? 20);
  setVal('clusterPeerIps', Array.isArray(cfg.peerIps) ? cfg.peerIps.join(', ') : '');

  if (nodesEl) {
    const nodes = Array.isArray(c.nodes) ? c.nodes : [];
    if (nodes.length === 0) {
      nodesEl.innerHTML = '<div class="empty-cell">Multi-Device LAN Sync is paused.</div>';
    } else {
      nodesEl.innerHTML = nodes
        .map((n) => {
          const osLabel = n.platform === 'win32' ? 'Windows' : n.platform === 'linux' ? 'Linux' : n.platform || 'PC';
          const roleTag = n.isPrimary
            ? '<span class="plan-badge auto">PRIMARY</span>'
            : n.roleMode === 'standby_only'
            ? '<span class="tag-badge">STANDBY ONLY</span>'
            : '<span class="plan-badge hold">STANDBY</span>';
          const syncTag = n.isSelf
            ? ''
            : n.twoWay === true
            ? '<span class="tag-badge" style="color:var(--green)" title="Both PCs can see each other over LAN">2-Way Synced</span>'
            : n.twoWay === false
            ? '<span class="plan-badge hold" title="This PC sees the peer, but the peer is not receiving heartbeats back — check firewall UDP port">1-Way Only</span>'
            : '<span class="tag-badge" title="Update the peer PC to the latest version for 2-way sync verification">Peer Needs Update</span>';
          const seenTxt = n.isSelf
            ? 'This PC'
            : n.lastSeenMsAgo < 5000
            ? `${n.address || 'LAN'} · just now`
            : `${n.address || 'LAN'} · ${Math.round(n.lastSeenMsAgo / 1000)}s ago`;
          return `
            <div class="cluster-node-row ${n.isPrimary ? 'is-primary' : ''}">
              <div>
                <div style="font-weight:700; font-size:13.5px">
                  ${esc(n.nodeName)}${n.isSelf ? ' <span class="muted" style="font-weight:500">(This PC)</span>' : ''}
                </div>
                <div class="muted" style="font-size:12px; margin-top:2px">
                  ${esc(osLabel)} · Priority <strong>${Number(n.priority || 100)}</strong> · ${esc(seenTxt)}
                  ${n.sdaCount > 0 ? ` · ${n.sdaCount} SDA` : ''}
                </div>
              </div>
              <div class="badges-row">
                ${n.isSelling ? '<span class="plan-badge hold">Selling Now</span>' : ''}
                ${syncTag}
                ${n.steamConnected ? '<span class="tag-badge" style="color:var(--green)">Steam Connected</span>' : '<span class="tag-badge">Steam Not Connected</span>'}
                ${roleTag}
              </div>
            </div>
          `;
        })
        .join('');
    }
  }

  // Two-way LAN diagnostics banner & stats
  const diagBanner = document.getElementById('clusterDiagnosticBanner');
  const diagStats = document.getElementById('clusterDiagStats');
  const diag = c.diagnostics || {};
  const udpPort = Number(c.udpPort || 34567);

  if (diagBanner) {
    const oneWayPeers = (c.nodes || []).filter((n) => !n.isSelf && n.twoWay === false);
    const legacyPeers = (c.nodes || []).filter((n) => !n.isSelf && n.twoWay === null);
    if (oneWayPeers.length > 0) {
      const peer = oneWayPeers[0];
      const isLinuxPeer = peer.platform === 'linux';
      const fwCmd = isLinuxPeer
        ? `<code>sudo ufw allow ${udpPort}/udp</code> (Ubuntu/Debian) or <code>sudo firewall-cmd --add-port=${udpPort}/udp --permanent &amp;&amp; sudo firewall-cmd --reload</code> (Fedora/RHEL)`
        : `Allow inbound UDP port <code>${udpPort}</code> in Windows Defender Firewall`;
      diagBanner.classList.remove('hidden');
      diagBanner.innerHTML = `
        <strong>1-Way LAN Visibility Detected:</strong> This PC receives heartbeats from <strong>${esc(
          peer.nodeName
        )}</strong> (${esc(peer.address)}), but <strong>${esc(
        peer.nodeName
      )}</strong> is not receiving replies back yet.<br />
        <div style="margin-top:5px">
          <strong>Fix on ${esc(peer.nodeName)}:</strong> Open inbound UDP port <code>${udpPort}</code>: ${fwCmd}. If it runs in Docker/container, publish <code>-p ${udpPort}:${udpPort}/udp</code>. You can also add this PC&rsquo;s LAN IP to <em>Direct Peer IPs</em> on ${esc(
        peer.nodeName
      )}.
        </div>
      `;
    } else if (legacyPeers.length > 0) {
      const peer = legacyPeers[0];
      diagBanner.classList.remove('hidden');
      diagBanner.innerHTML = `
        <strong>Peer Update Recommended:</strong> <strong>${esc(
          peer.nodeName
        )}</strong> is running an older version of Steam Auto-Seller. Click <strong>Check Updates &rarr; Install Update &rarr; Restart Now</strong> on ${esc(
        peer.nodeName
      )} so both PCs verify 2-way LAN sync and share Steam sessions cleanly.
      `;
    } else if (diag.lastSendError) {
      diagBanner.classList.remove('hidden');
      diagBanner.innerHTML = `<strong>LAN Unicast Warning:</strong> Could not send UDP packet to ${esc(
        diag.lastSendError
      )}.`;
    } else {
      diagBanner.classList.add('hidden');
      diagBanner.innerHTML = '';
    }
  }

  if (diagStats) {
    const sent = Number(diag.packetsSent || 0);
    const recv = Number(diag.packetsReceived || 0);
    diagStats.innerHTML = `UDP :<code>${udpPort}</code> · Heartbeats sent: <strong>${sent}</strong> · Received: <strong>${recv}</strong> · Encrypted with AES-256-GCM. Dashboard remains locked to <code>127.0.0.1</code>.`;
  }
}

document.getElementById('btnClusterPing')?.addEventListener('click', async () => {
  const btn = document.getElementById('btnClusterPing');
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Pinging...';
  }
  try {
    const res = await api('/api/cluster/ping', { method: 'POST', body: JSON.stringify({}) });
    if (res.cluster) state.cluster = res.cluster;
    renderClusterSettings();
    renderTopAndSidebar();
    toast('Sent encrypted LAN heartbeat ping!', 'info');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Ping LAN Now';
    }
  }
});

document.getElementById('sidebarClusterPill')?.addEventListener('click', () => {
  openSettingsSubtab('cluster');
});

document.querySelectorAll('.cluster-pri-preset').forEach((btn) => {
  btn.addEventListener('click', () => {
    const inp = document.getElementById('clusterPriority');
    if (inp) inp.value = String(btn.dataset.pri || '100');
  });
});

document.getElementById('btnClusterJumpTransfer')?.addEventListener('click', () => {
  openSettingsSubtab('transfer');
});

document.getElementById('clusterConfigForm')?.addEventListener('submit', async (e) => {
  e.preventDefault();
  const btn = document.getElementById('btnSaveClusterConfig');
  const payload = {
    enabled: Boolean(document.getElementById('clusterEnabled')?.checked),
    nodeName: (document.getElementById('clusterNodeName')?.value || '').trim(),
    priority: Number(document.getElementById('clusterPriority')?.value || 100),
    roleMode: document.getElementById('clusterRoleMode')?.value || 'auto',
    failoverTimeoutSec: Number(document.getElementById('clusterFailoverSec')?.value || 20),
    peerIps: (document.getElementById('clusterPeerIps')?.value || '')
      .split(/[\s,]+/)
      .map((s) => s.trim())
      .filter(Boolean),
  };
  if (btn) {
    btn.disabled = true;
    btn.textContent = 'Saving...';
  }
  try {
    const res = await api('/api/cluster/config', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    if (res.config) state.config = res.config;
    if (res.cluster) state.cluster = res.cluster;
    renderClusterSettings();
    toast('Saved Multi-Device LAN settings!', 'success');
  } catch (err) {
    toast(err.message, 'error');
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'Save Device Settings';
    }
  }
});

document.getElementById('btnRevealClusterKey')?.addEventListener('click', () => {
  openStepUpModal('reveal_cluster_key', { id: 'cluster', label: 'LAN Cluster Pairing Key' });
});

document.getElementById('btnCopyClusterKey')?.addEventListener('click', async () => {
  const key = document.getElementById('clusterKeyDisplay')?.textContent || '';
  if (!key) return;
  try {
    await navigator.clipboard.writeText(key);
    toast('Copied LAN Cluster Pairing Key.', 'info');
  } catch {}
});

document.getElementById('btnHideClusterKey')?.addEventListener('click', () => {
  document.getElementById('clusterKeyRevealBox')?.classList.add('hidden');
  const disp = document.getElementById('clusterKeyDisplay');
  if (disp) disp.textContent = '';
});

document.getElementById('btnApplyClusterPairKey')?.addEventListener('click', () => {
  const raw = (document.getElementById('inputClusterPairKey')?.value || '').trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(raw)) {
    return toast('Paste the exact 64-character hex Pairing Key from PC #1.', 'error');
  }
  pendingClusterPairKey = raw;
  openStepUpModal('set_cluster_key', { id: 'cluster', label: 'LAN Cluster Pairing' });
});

// --- Bootstrap & SSE ---
async function refreshFullState() {
  const data = await api('/api/state');
  state.csrfToken = data.csrfToken || state.csrfToken;
  state.vault = data.vault || state.vault;
  state.locked = Boolean(data.locked);
  state.authRequired = Boolean(data.authRequired);
  state.runnerTokenSupport = data.runnerTokenSupport || state.runnerTokenSupport;
  if (Array.isArray(data.emergencyUnlinkAccounts)) {
    state.emergencyUnlinkAccounts = data.emergencyUnlinkAccounts;
  }

  if (state.locked) {
    clearSensitiveClientState();
    renderVaultOverlay();
    return;
  }

  state.config = data.config;
  state.currencies = Array.isArray(data.currencies) ? data.currencies : state.currencies;
  state.account = data.account;
  state.accounts =
    data.accounts || { activeAccountId: data.account?.id || null, accounts: data.account?.id ? [data.account] : [] };
  state.steam = data.steam;
  state.seller = data.seller;
  state.confirmations = data.confirmations;
  state.plugins = data.plugins || [];
  state.lastScan = data.lastScan;
  state.inventory = data.lastFullInventory;
  state.history = data.history;
  state.timedSells = data.timedSells || state.timedSells;
  state.cluster = data.cluster || null;
  state.update = data.update;
  state.sda = data.sda || { state: 'idle' };

  renderVaultOverlay();
  renderTopAndSidebar();
  renderClusterSettings();
  renderScanResults();
  renderInventoryExplorer();
  renderPlugins();
  renderTimedSells();
  renderConfirmations();
  renderAuthenticatorTab();
  renderHistory();
  renderAccountForm();
  renderUpdateStatus();
  pollTotpCode();

  const consoleEl = document.getElementById('liveLogConsole');
  if (consoleEl.children.length === 0 && Array.isArray(data.logs)) {
    data.logs.forEach(appendLogEntry);
  }
}

function connectSse() {
  if (eventSource) {
    try {
      eventSource.close();
    } catch {}
    eventSource = null;
  }
  const es = new EventSource('/api/events');
  eventSource = es;

  es.addEventListener('vaultStatus', (e) => {
    const incoming = JSON.parse(e.data);
    state.vault = incoming;
    if (!incoming.unlocked || incoming.state !== 'unlocked') {
      state.locked = true;
      state.authRequired = false;
      clearSensitiveClientState();
      renderVaultOverlay();
    }
  });
  es.addEventListener('sdaStatus', async (e) => {
    const prevState = state.sda?.state;
    const prevErr = state.sda?.lastError;
    state.sda = JSON.parse(e.data);
    if (state.sda?.state === 'awaiting_revocation_confirm' && !state.sdaRevocationCode) {
      try {
        const revRes = await api('/api/sda/enroll/pending-revocation');
        if (revRes?.revocationCode) {
          state.sdaRevocationCode = revRes.revocationCode;
        }
      } catch {
        // Ignore if session changed
      }
      toast('Sign-in approved! Write down your Rxxxxx revocation code now.', 'success');
    } else if (state.sda?.lastError && state.sda.lastError !== prevErr && prevState !== 'idle') {
      toast(state.sda.lastError, 'error');
    }
    renderAuthenticatorTab();
  });
  es.addEventListener('log', (e) => appendLogEntry(JSON.parse(e.data)));
  es.addEventListener('steamStatus', (e) => {
    const prev = state.steam?.status;
    state.steam = JSON.parse(e.data);
    renderTopAndSidebar();
    renderInventoryExplorer();
    if (state.steam.status === 'connected' && prev !== 'connected' && !state.inventory) {
      triggerLoadInventory(true);
    }
  });
  es.addEventListener('inventoryUpdated', (e) => {
    state.inventory = JSON.parse(e.data);
    renderInventoryExplorer();
    renderTimedSells();
  });
  es.addEventListener('configUpdated', (e) => {
    state.config = JSON.parse(e.data);
    if (state.config?.plugins && Array.isArray(state.plugins)) {
      for (const p of state.plugins) {
        if (state.config.plugins[p.id]) {
          p.config = state.config.plugins[p.id];
        }
      }
    }
    renderTopAndSidebar();
    renderScanResults();
    renderInventoryExplorer();
    renderPlugins();
    renderConfirmations();
    renderHistory();
    if (state.chartData) renderChartModalContent();
  });
  es.addEventListener('sellerStatus', (e) => {
    state.seller = JSON.parse(e.data);
    renderTopAndSidebar();
    renderInventoryExplorer();
  });
  es.addEventListener('priceProgress', (e) => {
    const ev = JSON.parse(e.data);
    const wrap = document.getElementById('priceProgressWrap');
    const txt = document.getElementById('priceProgressText');
    const fill = document.getElementById('priceProgressFill');

    if (ev.done) {
      fill.style.width = '100%';
      txt.textContent = ev.stopped
        ? `Stopped after ${ev.current}/${ev.total} unique items.`
        : `Done: loaded ${ev.current}/${ev.total} unique item prices.`;
      setTimeout(() => wrap.classList.add('hidden'), 2500);
      return;
    }

    wrap.classList.remove('hidden');
    const pct = Math.round((ev.current / Math.max(1, ev.total)) * 100);
    fill.style.width = `${pct}%`;
    txt.textContent = `Fetching prices (${ev.current}/${ev.total}): ${ev.marketHashName}`;

    if (state.inventory?.items) {
      for (const item of state.inventory.items) {
        if (Number(item.appId) === Number(ev.appId) && item.marketHashName === ev.marketHashName) {
          item.marketSummary = ev.marketSummary;
          item.pricing = ev.pricing;
        }
      }
      renderInventoryExplorer();
    }
  });
  es.addEventListener('confirmations', (e) => {
    state.confirmations = JSON.parse(e.data);
    renderTopAndSidebar();
    renderConfirmations();
  });
  es.addEventListener('accountsUpdated', (e) => {
    state.accounts = JSON.parse(e.data);
    state.timedGameItems = {};
    state.account =
      (state.accounts.accounts || []).find((a) => a.id === state.accounts.activeAccountId) || null;
    renderTopAndSidebar();
    renderAccountForm();
    renderAuthenticatorTab();
    renderTimedSells();
  });
  es.addEventListener('timedSells', (e) => {
    state.timedSells = JSON.parse(e.data);
    renderTopAndSidebar();
    renderTimedSells();
  });
  es.addEventListener('clusterStatus', (e) => {
    state.cluster = JSON.parse(e.data);
    renderClusterSettings();
    renderTopAndSidebar();
  });
  es.addEventListener('updateStatus', (e) => {
    const incoming = JSON.parse(e.data);
    if (incoming.updateAvailable && !state.update?.updateAvailable) {
      state.updateDismissed = false;
    }
    state.update = incoming;
    renderUpdateStatus();
  });
}

refreshFullState().then(() => {
  connectSse();
  if (!totpIntervalId) {
    totpIntervalId = setInterval(pollTotpCode, 1000);
  }
});
