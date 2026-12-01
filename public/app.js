const state = {
  config: null,
  account: null,
  steam: null,
  seller: null,
  confirmations: null,
  plugins: [],
  lastScan: null,
  history: null,
  update: null,
  updateDismissed: false,
  selectedAssetIds: new Set(),
};

// --- Helpers ---
async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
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
    .replaceAll('"', '&quot;');
}

function formatUsd(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  return `$${Number(n).toFixed(2)}`;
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
document.querySelectorAll('.nav-btn').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.nav-btn').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(`tab-${btn.dataset.tab}`)?.classList.add('active');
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

  // Demo mode chip
  document.getElementById('toggleDemoMode').checked = Boolean(cfg.general.demoMode);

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

  // Guard prompt in Setup tab
  const guardBox = document.getElementById('guardCodeBox');
  guardBox.classList.toggle('hidden', !steam.awaitingGuardCode);
  if (steam.awaitingGuardCode) {
    document.getElementById('guardCodeHint').textContent =
      steam.lastError || `Enter Steam Guard code from ${steam.guardDomain}:`;
  }

  // Pending confirmations badge
  const pendingCount = state.confirmations?.pendingCount || 0;
  const badge = document.getElementById('navPendingBadge');
  badge.textContent = String(pendingCount);
  badge.classList.toggle('hidden', pendingCount === 0);

  // Plugin count
  document.getElementById('navPluginCount').textContent = String(state.plugins.length);

  // Stats cards
  const scanSummary = state.lastScan?.summary;
  document.getElementById('statMatched').textContent = String(scanSummary?.matchedCount || 0);
  document.getElementById('statMatchedVal').textContent = `${formatUsd(scanSummary?.totalSellerUsd || 0)} est. net`;
  document.getElementById('statAutoConf').textContent = String(scanSummary?.autoConfirmCount || 0);
  document.getElementById('statHeld').textContent = String(pendingCount || scanSummary?.heldCount || 0);

  const histStats = state.history?.stats;
  document.getElementById('statTotalRev').textContent = formatUsd(histStats?.estimatedRevenueUsd || 0);
  document.getElementById('statListedCount').textContent = `${histStats?.totalListed || 0} live / ${histStats?.totalSimulated || 0} simulated`;

  updateSellButtonLabel();
}

function updateSellButtonLabel() {
  const btn = document.getElementById('btnSellSelected');
  const count = state.selectedAssetIds.size;
  const dryRun = Boolean(state.config?.general?.dryRun);
  const demoMode = Boolean(state.config?.general?.demoMode);
  btn.disabled = count === 0 || Boolean(state.seller?.isSelling);
  if (dryRun) {
    btn.textContent = `Simulate Sell Selected (${count})`;
    btn.className = 'btn primary';
  } else if (demoMode) {
    btn.textContent = `Demo-Sell Selected (${count})`;
    btn.className = 'btn success';
  } else {
    btn.textContent = `List Selected on Steam (${count})`;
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

  document.getElementById('scanSubtitle').innerHTML = `Last scanned ${new Date(
    scan.scannedAt
  ).toLocaleTimeString()} (${scan.demoMode ? 'Demo Inventory' : 'Live Steam Inventory'}) — <strong>${
    scan.matched.length
  }</strong> matched, <strong>${scan.skipped.length}</strong> skipped/protected.`;

  if (scan.matched.length === 0) {
    tbody.innerHTML =
      '<tr><td colspan="7" class="empty-cell">0 items matched your current plugin rules. Adjust criteria in the <strong>Game Plugins</strong> tab and scan again.</td></tr>';
  } else {
    tbody.innerHTML = scan.matched
      .map((item) => {
        const checked = state.selectedAssetIds.has(String(item.assetId)) ? 'checked' : '';
        const isAuto = item.confirmationPlan?.mode === 'auto_confirm';
        const iconHtml = item.iconUrl
          ? `<img src="${esc(item.iconUrl)}" alt="" />`
          : `<span>${esc(item.gameIcon)}</span>`;
        const badges = (item.badges || [])
          .map((b) => `<span class="tag-badge">${esc(b)}</span>`)
          .join('');
        const dupBadge =
          item.totalCopies > 1
            ? `<span class="tag-badge">Copy #${item.copyIndex}/${item.totalCopies}</span>`
            : '';

        return `
          <tr>
            <td><input type="checkbox" class="row-chk" data-asset-id="${esc(item.assetId)}" ${checked} /></td>
            <td>
              <div class="item-cell">
                <div class="item-icon" style="border-color:${esc(item.rarityColor || '#2a3444')}">${iconHtml}</div>
                <div>
                  <div class="item-name" style="color:${esc(item.rarityColor || 'var(--text)')}">${esc(item.marketHashName)}</div>
                  <div class="badges-row">
                    <span class="tag-badge">${esc(item.gameIcon)} ${esc(item.gameShortName)}</span>
                    ${badges}
                    ${dupBadge}
                  </div>
                </div>
              </div>
            </td>
            <td><span class="muted">${esc((item.reasons || []).join(' · '))}</span></td>
            <td>${buildSparklineSvg(item.pricing?.history?.sparkline)}</td>
            <td>
              <div class="price-main">${formatUsd(item.pricing?.buyerPaysUsd)}</div>
              <div class="price-sub">${esc(item.pricing?.basisLabel || '')}</div>
            </td>
            <td>
              <div class="price-main" style="color:var(--green)">${formatUsd(item.pricing?.sellerReceivesUsd)}</div>
              <div class="price-sub">fee -${formatUsd(item.pricing?.totalFeeUsd)}</div>
            </td>
            <td>
              <span class="plan-badge ${isAuto ? 'auto' : 'hold'}">${esc(item.confirmationPlan?.label || '')}</span>
            </td>
          </tr>
        `;
      })
      .join('');

    tbody.querySelectorAll('.row-chk').forEach((chk) => {
      chk.addEventListener('change', () => {
        const id = chk.dataset.assetId;
        if (chk.checked) state.selectedAssetIds.add(id);
        else state.selectedAssetIds.delete(id);
        updateSellButtonLabel();
      });
    });
  }

  skippedSummary.textContent = `Skipped / Protected Items (${scan.skipped.length})`;
  skippedBody.innerHTML = scan.skipped
    .map(
      (item) => `
      <tr>
        <td><strong>${esc(item.gameIcon)} ${esc(item.marketHashName)}</strong></td>
        <td>${(item.badges || []).map((b) => `<span class="tag-badge">${esc(b)}</span>`).join(' ')}</td>
        <td><span class="muted">${esc((item.reasons || []).join(' · '))}</span></td>
      </tr>
    `
    )
    .join('');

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

      return `
        <div class="plugin-card" data-plugin-card="${esc(p.id)}">
          <div class="plugin-header">
            <div class="plugin-title-row">
              <span class="plugin-icon">${esc(p.icon)}</span>
              <div>
                <h2 style="margin:0">${esc(p.name)} <span class="tag-badge">AppID ${p.appId}</span></h2>
                <p class="muted">${esc(p.description)}</p>
              </div>
            </div>
            <div class="btn-row">
              <label class="inline-check">
                <input type="checkbox" data-top-key="enabled" ${cfg.enabled !== false ? 'checked' : ''} />
                <strong>Enabled</strong>
              </label>
              <button type="button" class="btn primary btn-sm btn-save-plugin" data-plugin="${esc(p.id)}">Save ${esc(
        p.shortName
      )} Rules</button>
            </div>
          </div>

          ${presetsHtml ? `<div class="preset-row">${presetsHtml}</div>` : ''}

          <div class="plugin-fields-grid">
            <label class="field">
              <span>Pricing Strategy</span>
              <select data-top-key="pricingStrategy">
                <option value="week_max" ${cfg.pricingStrategy === 'week_max' ? 'selected' : ''}>Max Price of Past N Days (Default)</option>
                <option value="week_avg" ${cfg.pricingStrategy === 'week_avg' ? 'selected' : ''}>Volume-Weighted Avg (Past N Days)</option>
                <option value="week_median" ${cfg.pricingStrategy === 'week_median' ? 'selected' : ''}>Median Price (Past N Days)</option>
                <option value="lowest_undercut" ${cfg.pricingStrategy === 'lowest_undercut' ? 'selected' : ''}>Undercut Lowest Listing (-$0.01)</option>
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
              <span>Min Sell Price (USD)</span>
              <input type="number" min="0.03" step="0.01" data-top-num="minBuyerPriceUsd" value="${esc(
                cfg.minBuyerPriceUsd ?? 0.03
              )}" />
            </label>

            <label class="field">
              <span>Max Auto-Sell Guard (USD)</span>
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
      `;
    })
    .join('');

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

function renderAccountForm() {
  if (!state.account) return;
  document.getElementById('credUsername').value = state.account.username || '';
  document.getElementById('credPassword').placeholder = state.account.hasPassword
    ? '•••••••• (saved locally)'
    : 'Enter Steam password';
  document.getElementById('credSharedSecret').placeholder = state.account.hasSharedSecret
    ? '•••••••• (saved locally)'
    : 'Base64 shared_secret from .maFile';
  document.getElementById('credIdentitySecret').placeholder = state.account.hasIdentitySecret
    ? '•••••••• (saved locally)'
    : 'Base64 identity_secret from .maFile';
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

  if (u.checking) {
    checkBtn.disabled = true;
    checkBtn.textContent = 'Checking...';
    hintEl.textContent = 'Checking GitHub...';
  } else {
    checkBtn.disabled = false;
    checkBtn.textContent = 'Check for Updates';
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
    linkEl.href = u.repoUrl || 'https://github.com/derrrene/steam-auto-seller';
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
      descEl.textContent = `${errNote}${commitSummary}`.trim();
      applyBtn.classList.toggle('hidden', !u.isGitRepo);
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

document.getElementById('toggleDemoMode').addEventListener('change', async (e) => {
  const demoMode = e.target.checked;
  await api('/api/config', { method: 'POST', body: JSON.stringify({ general: { demoMode } }) });
  await refreshFullState();
  toast(demoMode ? 'Demo Inventory Mode ON — click Scan & Preview to test!' : 'Demo Mode OFF', 'info');
});

document.getElementById('btnSaveQuickSettings').addEventListener('click', async () => {
  try {
    await api('/api/config', {
      method: 'POST',
      body: JSON.stringify({
        general: {
          autoScheduleEnabled: document.getElementById('toggleAutoSchedule').checked,
          scheduleIntervalMinutes: Number(document.getElementById('inputScheduleMins').value || 30),
        },
        confirmation: {
          autoConfirmEnabled: document.getElementById('toggleAutoConfirm').checked,
          autoConfirmMaxUsd: Number(document.getElementById('inputConfirmCap').value || 1.0),
        },
      }),
    });
    await refreshFullState();
    toast('Saved schedule & safety cap controls!', 'success');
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

// Account setup form
document.getElementById('credentialsForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const payload = { username: document.getElementById('credUsername').value.trim() };
  const pw = document.getElementById('credPassword').value;
  const ss = document.getElementById('credSharedSecret').value.trim();
  const is = document.getElementById('credIdentitySecret').value.trim();
  if (pw) payload.password = pw;
  if (ss) payload.sharedSecret = ss;
  if (is) payload.identitySecret = is;

  try {
    await api('/api/account/credentials', { method: 'POST', body: JSON.stringify(payload) });
    document.getElementById('credPassword').value = '';
    document.getElementById('credSharedSecret').value = '';
    document.getElementById('credIdentitySecret').value = '';
    await refreshFullState();
    toast('Saved Steam credentials locally!', 'success');
  } catch (err) {
    toast(err.message, 'error');
  }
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

document.getElementById('btnSubmitGuardCode').addEventListener('click', async () => {
  const code = document.getElementById('inputGuardCode').value.trim();
  if (!code) return;
  try {
    await api('/api/steam/guard-code', { method: 'POST', body: JSON.stringify({ code }) });
    document.getElementById('inputGuardCode').value = '';
    toast('Submitted Steam Guard code.', 'info');
  } catch (err) {
    toast(err.message, 'error');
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
  try {
    await api('/api/account/mafile', { method: 'POST', body: JSON.stringify({ maFile: raw }) });
    document.getElementById('maFileTextarea').value = '';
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
  state.config = data.config;
  state.account = data.account;
  state.steam = data.steam;
  state.seller = data.seller;
  state.confirmations = data.confirmations;
  state.plugins = data.plugins;
  state.lastScan = data.lastScan;
  state.history = data.history;
  state.update = data.update;

  renderTopAndSidebar();
  renderScanResults();
  renderPlugins();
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
    state.steam = JSON.parse(e.data);
    renderTopAndSidebar();
  });
  es.addEventListener('sellerStatus', (e) => {
    state.seller = JSON.parse(e.data);
    renderTopAndSidebar();
  });
  es.addEventListener('confirmations', (e) => {
    state.confirmations = JSON.parse(e.data);
    renderTopAndSidebar();
    renderConfirmations();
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
