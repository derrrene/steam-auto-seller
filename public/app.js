const state = {
  csrfToken: null,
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
};

function estimateSellerReceivesUsd(buyerUsd, publisherFeeRate = 0.10) {
  const buyerCents = Math.max(3, Math.round(Number(buyerUsd || 0.03) * 100));
  const approx = Math.max(1, Math.floor(buyerCents / (1.05 + publisherFeeRate)) + 4);
  for (let s = Math.min(buyerCents - 2, approx); s >= 1; s--) {
    const steamFee = Math.max(1, Math.floor(s * 0.05));
    const pubFee = Math.max(1, Math.floor(s * publisherFeeRate));
    if (s + steamFee + pubFee <= buyerCents) {
      return s / 100;
    }
  }
  return 0.01;
}

// --- Helpers ---
function getCsrfToken() {
  if (state.csrfToken) return state.csrfToken;
  const match = document.cookie.match(/(?:^|;\s*)sas_csrf=([a-f0-9]+)/i);
  return match ? match[1] : '';
}

async function api(url, options = {}) {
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
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function toast(message, type = 'info') {
  const container = document.getElementById('toastContainer');
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = message;
  container.appendChild(el);
  setTimeout(() => el.remove(), 4200);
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

  // Schedule & quick controls
  document.getElementById('toggleAutoSchedule').checked = Boolean(cfg.general.autoScheduleEnabled);
  document.getElementById('inputScheduleMins').value = cfg.general.scheduleIntervalMinutes || 30;
  document.getElementById('toggleAutoConfirm').checked = Boolean(cfg.confirmation.autoConfirmEnabled);
  document.getElementById('inputConfirmCap').value = Number(cfg.confirmation.autoConfirmMaxUsd || 1.0).toFixed(2);
  document.getElementById('nextScheduleLabel').textContent = seller?.nextScheduledRunAt
    ? `Next run: ${new Date(seller.nextScheduledRunAt).toLocaleTimeString()}`
    : '';

  // Stop button
  document.getElementById('btnStopSelling').classList.toggle('hidden', !seller?.isSelling);

  // Steam status sidebar
  const dot = document.getElementById('steamDot');
  dot.className = 'dot ' + (steam.status === 'connected' ? 'online' : steam.status === 'connecting' || steam.status === 'awaiting_guard' ? 'connecting' : steam.status === 'error' ? 'error' : 'offline');

  const statusLabels = {
    connected: 'Connected to Steam',
    connecting: 'Connecting...',
    awaiting_guard: 'Needs Guard Code',
    disconnected: 'Disconnected',
    error: 'Connection Error',
  };
  document.getElementById('steamStatusText').textContent = statusLabels[steam.status] || steam.status;
  document.getElementById('steamAccountMeta').textContent =
    steam.personaName || steam.username
      ? `${steam.personaName || steam.username}${steam.walletBalance !== null ? ` · Wallet ${formatUsd(steam.walletBalance)}` : ''}`
      : cfg.general.demoMode
      ? 'Running in Demo Mode'
      : 'Not signed in';

  const sideConnectBtn = document.getElementById('btnSidebarConnect');
  if (sideConnectBtn) {
    const showConnect = steam.status === 'disconnected' || steam.status === 'error';
    sideConnectBtn.classList.toggle('hidden', !showConnect);
    const hasSaved = Boolean(state.account?.hasRefreshToken || state.account?.hasPassword);
    sideConnectBtn.textContent = hasSaved ? 'Reconnect to Steam' : 'Sign In to Steam';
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
    const defaultMsg = steam.awaitingDeviceConfirm
      ? `Tap "Approve" on the Steam Mobile notification on your phone for ${
          steam.accountLabel || steam.username || 'your account'
        } — OR enter a 5-character Guard code:`
      : `Enter Steam Guard code for ${steam.accountLabel || steam.username || 'your account'} (${
          steam.guardDomain || 'Steam Guard'
        }):`;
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
            <td><span class="plan-badge ${r.status === 'error' ? 'err' : r.status === 'pending_confirmation' ? 'hold' : 'auto'}">${esc(
              r.status
            )}</span></td>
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
  const symEl = document.getElementById('timedCurrencySym');
  if (symEl) symEl.textContent = cur.symbol.trim() || cur.code;

  const rawFixed = document.getElementById('timedJobFixedPrice')?.value ?? '';
  const feeHint = document.getElementById('timedFixedFeeHint');
  if (feeHint) {
    if (rawFixed === '' || !Number.isFinite(Number(rawFixed))) {
      feeHint.textContent = '';
    } else {
      const fixedVal = Math.max(0.03, Number(rawFixed));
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
            <span class="tag-badge">${esc(shutLabels[j.shutdownMode] || j.shutdownMode)}</span>
            ${j.enabled ? '<span class="plan-badge auto">Enabled</span>' : '<span class="tag-badge">Paused</span>'}
          </div>
          ${
            j.lastRunAt
              ? `<div class="muted">Last run ${new Date(j.lastRunAt).toLocaleString()} (${esc(j.lastRunStatus || '')}): ${esc(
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
      document.getElementById('timedJobFixedPrice').value = Number(job.fixedPriceUsd || 0.03).toFixed(2);
      document.getElementById('timedJobKeepAtLeast').value = job.keepAtLeast ?? 0;
      document.getElementById('timedJobMaxItems').value = job.maxItems || 100;
      document.getElementById('timedJobFrequency').value = job.frequency || 'daily';
      document.getElementById('timedJobSellTime').value = job.sellTime || '11:00';
      document.getElementById('timedJobWarmup').value = job.warmupMinutes ?? 5;
      document.getElementById('timedJobShutdownMode').value = job.shutdownMode || 'auto_started_only';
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
    document.querySelector('.nav-btn[data-tab="setup"]')?.click();
    return;
  }
  try {
    await api('/api/steam/connect', { method: 'POST', body: JSON.stringify({}) });
    toast('Connecting to Steam...', 'info');
  } catch (err) {
    toast(err.message, 'error');
    document.querySelector('.nav-btn[data-tab="setup"]')?.click();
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
    toast(
      dryRun
        ? `Simulated ${res.result.processedCount} item(s) in Dry-Run Mode.`
        : `Processed ${res.result.processedCount} item(s)! Check Confirmations & History.`,
      'success'
    );
  } catch (err) {
    toast(err.message, 'error');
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
    document.querySelector('.nav-btn[data-tab="setup"]')?.click();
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
  document.getElementById('timedJobFixedPrice').value =
    d?.fixedPriceUsd !== undefined && d?.fixedPriceUsd !== null ? Number(d.fixedPriceUsd).toFixed(2) : '';
  document.getElementById('timedJobKeepAtLeast').value =
    d?.keepAtLeast !== undefined && d?.keepAtLeast !== null ? String(d.keepAtLeast) : '';
  document.getElementById('timedJobMaxItems').value =
    d?.maxItems !== undefined && d?.maxItems !== null ? String(d.maxItems) : '';
  document.getElementById('timedJobSellTime').value = d?.sellTime || '';
  document.getElementById('timedJobWarmup').value =
    d?.warmupMinutes !== undefined && d?.warmupMinutes !== null ? String(d.warmupMinutes) : '';
  document.getElementById('timedJobFrequency').value = d?.frequency || 'daily';
  document.getElementById('timedJobShutdownMode').value = d?.shutdownMode || 'auto_started_only';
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
  if (mode === 'specific_item' && pricingMode === 'fixed' && (rawFixed === '' || Number(rawFixed) < 0.03)) {
    toast('Enter a Fixed Price of at least 0.03.', 'error');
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
    fixedPriceUsd: rawFixed === '' ? 0.03 : Number(rawFixed),
    keepAtLeast: document.getElementById('timedJobKeepAtLeast').value === '' ? 0 : Number(document.getElementById('timedJobKeepAtLeast').value),
    maxItems: Number(document.getElementById('timedJobMaxItems').value),
    frequency: document.getElementById('timedJobFrequency').value,
    sellTime: document.getElementById('timedJobSellTime').value,
    warmupMinutes: Number(document.getElementById('timedJobWarmup').value),
    shutdownMode: document.getElementById('timedJobShutdownMode').value,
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
    await api('/api/system/shutdown', { method: 'POST' });
    document.body.innerHTML =
      '<div style="display:grid;place-items:center;min-height:100vh;color:#e6edf3;font-family:sans-serif;text-align:center;padding:24px"><div><h2>Steam Auto-Seller Stopped</h2><p style="color:#8b949e">You can close this browser tab. Double-click the Desktop icon anytime to open it again.</p></div></div>';
  } catch (err) {
    toast(err.message, 'error');
  }
});

// --- Full Inventory Explorer & Interactive Price History Charts ---
function syncInventoryGameDropdown() {
  const sel = document.getElementById('invGameFilter');
  if (!sel) return;
  const current = sel.value || 'all';
  sel.innerHTML =
    '<option value="all">All Games</option>' +
    state.plugins.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
  if (Array.from(sel.options).some((o) => o.value === current)) {
    sel.value = current;
  }
}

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
  const gameFilter = document.getElementById('invGameFilter')?.value || 'all';
  const ruleFilter = document.getElementById('invRuleFilter')?.value || 'all';
  const sortMode = document.getElementById('invSort')?.value || 'price_desc';
  const groupDups = Boolean(document.getElementById('invGroupDuplicates')?.checked);

  let filtered = inv.items.filter((item) => {
    if (gameFilter !== 'all' && item.pluginId !== gameFilter) return false;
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

  const totalUnits = inv.items.reduce((sum, i) => sum + Math.max(1, Number(i.amount || 1)), 0);
  navPill.textContent = totalUnits.toLocaleString();
  navPill.classList.remove('hidden');
  fetchBtn.disabled = isFetching || inv.items.length === 0;

  // Summary stats (stack-aware!)
  let totalEstUsd = 0;
  for (const item of inv.items) {
    const unit = getItemUnitPrice(item);
    if (unit !== null) totalEstUsd += unit * Math.max(1, Number(item.amount || 1));
  }
  const uniqueKeys = new Set(inv.items.map((i) => `${i.appId}:${i.marketHashName}`));
  const pricedUnique = new Set(
    inv.items.filter((i) => getItemUnitPrice(i) !== null).map((i) => `${i.appId}:${i.marketHashName}`)
  );

  document.getElementById('invStatTotal').textContent = totalUnits.toLocaleString();
  document.getElementById('invStatUnique').textContent = `${uniqueKeys.size} unique · ${inv.items.length} stack(s)`;
  document.getElementById('invStatPriced').textContent = `${pricedUnique.size} / ${uniqueKeys.size}`;
  document.getElementById('invStatMarketable').textContent = `${(inv.summary?.marketableCount || 0).toLocaleString()} marketable`;
  document.getElementById('invStatValue').textContent = formatUsd(totalEstUsd);
  document.getElementById('invStatMatched').textContent = (inv.summary?.matchedRuleCount || 0).toLocaleString();
  const errNote =
    Array.isArray(inv.errors) && inv.errors.length > 0
      ? ` <span style="color:#ffa198">(${esc(inv.errors.join(' | '))})</span>`
      : '';
  document.getElementById('invSubtitle').innerHTML = `Loaded ${totalUnits.toLocaleString()} item(s) across ${inv.items.length} stack(s) at ${new Date(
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
    const defaultFixed = Number(Math.max(0.03, lowest ?? max7d ?? 0.03).toFixed(2));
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
  document.getElementById('directSellModal').classList.remove('hidden');
  renderDirectSellModal();
}

function closeDirectSellModal() {
  document.getElementById('directSellModal')?.classList.add('hidden');
}

function getDraftUnitBuyerPrice(d) {
  if (d.pricingMode === 'fixed') return Math.max(0.03, Number(d.fixedPriceUsd || 0.03));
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
              min="0.03"
              max="10000"
              step="0.01"
              value="${Number(d.fixedPriceUsd || 0.03).toFixed(2)}"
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
      d.fixedPriceUsd = Math.max(0.03, Number(inp.value || 0.03));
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
  const mode = document.getElementById('directSellBulkMode')?.value || 'fixed';
  const price = Math.max(0.03, Number(document.getElementById('directSellBulkPrice')?.value || 0.03));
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
    state.selectedInvKeys.clear();
    closeDirectSellModal();
    renderTopAndSidebar();
    renderInventoryExplorer();
    renderHistory();
    renderConfirmations();
    toast(
      res.result?.dryRun
        ? `[DRY-RUN] Simulated selling ${res.result.processedCount.toLocaleString()} item(s)!`
        : `Listed ${res.result?.processedCount?.toLocaleString() || 0} item(s) on Steam Market!`,
      'success'
    );
  } catch (err) {
    toast(err.message, 'error');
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

document.getElementById('btnFetchAllPrices').addEventListener('click', async () => {
  const rows = getFilteredInventoryRows();
  if (rows.length === 0) return toast('No items in current filter.', 'info');
  const wrap = document.getElementById('priceProgressWrap');
  wrap.classList.remove('hidden');
  document.getElementById('priceProgressText').textContent = `Starting price lookup for ${rows.length} item(s)...`;
  document.getElementById('priceProgressFill').style.width = '0%';

  try {
    const res = await api('/api/inventory/fetch-prices', {
      method: 'POST',
      body: JSON.stringify({
        items: rows.map((r) => ({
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
    toast(`Loaded prices for ${res.summary.completed}/${res.summary.total} unique item(s).`, 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
});

document.getElementById('btnStopFetchPrices').addEventListener('click', async () => {
  await api('/api/inventory/fetch-prices/stop', { method: 'POST' });
  toast('Stopping batch price lookup...', 'info');
});

['invSearch', 'invGameFilter', 'invRuleFilter', 'invSort', 'invGroupDuplicates'].forEach((id) => {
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
  }
});

// --- Live 2FA Guard Code Widget ---
async function pollTotpCode() {
  const box = document.getElementById('sidebarTotpBox');
  if (!state.account?.hasSharedSecret) {
    box.classList.add('hidden');
    return;
  }
  try {
    const res = await api('/api/steam/auth-code');
    box.classList.remove('hidden');
    document.getElementById('sidebarTotpCode').textContent = res.code;
    document.getElementById('sidebarTotpTimer').textContent = `${res.secondsRemaining}s`;
  } catch {
    box.classList.add('hidden');
  }
}

// --- Bootstrap & SSE ---
async function refreshFullState() {
  const data = await api('/api/state');
  state.csrfToken = data.csrfToken || state.csrfToken;
  state.config = data.config;
  state.currencies = Array.isArray(data.currencies) ? data.currencies : state.currencies;
  state.account = data.account;
  state.accounts = data.accounts || { activeAccountId: data.account?.id || null, accounts: data.account?.id ? [data.account] : [] };
  state.steam = data.steam;
  state.seller = data.seller;
  state.confirmations = data.confirmations;
  state.plugins = data.plugins;
  state.lastScan = data.lastScan;
  state.inventory = data.lastFullInventory;
  state.history = data.history;
  state.timedSells = data.timedSells || state.timedSells;
  state.update = data.update;

  renderTopAndSidebar();
  renderScanResults();
  renderInventoryExplorer();
  renderPlugins();
  renderTimedSells();
  renderConfirmations();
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
  const es = new EventSource('/api/events');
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
    renderTimedSells();
  });
  es.addEventListener('timedSells', (e) => {
    state.timedSells = JSON.parse(e.data);
    renderTopAndSidebar();
    renderTimedSells();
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
  setInterval(pollTotpCode, 1000);
});
