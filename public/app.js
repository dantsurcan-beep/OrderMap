'use strict';

(() => {
  const SYM_KEYS = ['BTC', 'ETH', 'SOL', 'UNI', 'PEPE'];

  // State
  let ws = null;
  let reconnectAttempt = 0;
  let symbolsCatalog = {};
  let userState = null;
  let currentSymbol = 'BTC';
  let currentSource = 'ALL';
  let latestSnapshot = null;
  let alertsList = [];
  let whalesList = [];
  let alertFilter = 'ALL';
  let isPaused = false;
  let unreadAlerts = 0;
  let drawerOpen = false;
  let activeDrawerTab = 'alerts';
  let maximizedPanel = null; // 'ladder' | 'heatmap' | 'micro' | null
  let lastCvdSpot = [];
  let lastCvdFut = [];

  const audio = new window.HybridAudioEngine();
  const heatmap = new window.LiquidityHeatmap(
    document.getElementById('heatmapCanvas'),
    document.getElementById('heatmapTooltip')
  );

  // DOM helpers
  const $ = (id) => document.getElementById(id);
  const ladderTooltip = $('ladderTooltip');

  function fmtUsd(val, signed = false) {
    if (!Number.isFinite(val)) return '--';
    const sign = signed ? (val > 0 ? '+' : val < 0 ? '-' : '') : val < 0 ? '-' : '';
    const abs = Math.abs(val);
    if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
    if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
    if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(1)}k`;
    return `${sign}$${Math.round(abs)}`;
  }

  function fmtPrice(p) {
    const cfg = symbolsCatalog[currentSymbol];
    const dec = cfg ? cfg.decimals : 2;
    if (!Number.isFinite(p)) return '--';
    return p.toFixed(dec);
  }

  function fmtAge(sec) {
    if (!sec || sec < 1) return '0s';
    if (sec < 60) return `${sec}s`;
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    if (m < 60) return `${m}m ${String(s).padStart(2, '0')}s`;
    const h = Math.floor(m / 60);
    return `${h}h ${m % 60}m`;
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  // --- BUCHAREST CLOCK + ACTIVE MARKET SESSION ---
  function updateClock() {
    const now = new Date();
    const roTime = new Intl.DateTimeFormat('ro-RO', {
      timeZone: 'Europe/Bucharest',
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    }).format(now);
    $('roClock').textContent = roTime;

    const utcH = now.getUTCHours();
    let sess = 'ASIA';
    if (utcH >= 13 && utcH < 16) sess = 'LON/NY';
    else if (utcH >= 7 && utcH < 16) sess = 'LONDRA';
    else if (utcH >= 16 && utcH < 21) sess = 'NEW YORK';
    $('sessionTag').textContent = sess;
  }
  updateClock();
  setInterval(updateClock, 1000);

  // --- WEBSOCKET CONNECTION ---
  function wsSend(payload) {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(payload));
    }
  }

  function connectWs() {
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    ws = new WebSocket(`${proto}//${location.host}/ws`);

    ws.onopen = () => {
      reconnectAttempt = 0;
    };

    ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }

      if (msg.type === 'init') {
        symbolsCatalog = msg.symbols || symbolsCatalog;
        userState = msg.userState || userState;
        currentSymbol = msg.symbol || 'BTC';
        currentSource = msg.source || 'ALL';
        whalesList = msg.whales || [];
        alertsList = msg.alerts || [];
        applyUserStateUI();
        if (msg.heatmap) {
          heatmap.setData(msg.heatmap.cols || [], msg.heatmap.markers || []);
        }
        renderWhalesFull();
        renderAlerts();
        renderNotes();
        if (msg.snapshot) {
          latestSnapshot = msg.snapshot;
          renderSnapshot(msg.snapshot);
        }
        checkLegacyLocalStorage();
        return;
      }

      if (msg.type === 'user_state') {
        userState = msg.userState;
        applyUserStateUI();
        renderNotes();
        return;
      }

      if (msg.type === 'snapshot') {
        latestSnapshot = msg;
        if (!isPaused) {
          renderSnapshot(msg);
        } else {
          // Always keep connection pills live even when ladder is paused
          renderConnections(msg.exchanges);
        }
        return;
      }

      if (msg.type === 'heatmap_col') {
        heatmap.pushColumn(msg.col);
        return;
      }

      if (msg.type === 'marker') {
        heatmap.pushMarker(msg.marker);
        return;
      }

      if (msg.type === 'whale') {
        whalesList.unshift(msg.whale);
        if (whalesList.length > 120) whalesList.length = 120;
        if (!isPaused) {
          prependWhaleRow(msg.whale);
        }
        if (currentSource === 'ALL' || msg.whale.exchange === currentSource) {
          audio.playWhale(msg.whale.side, msg.whale.tier);
        }
        return;
      }

      if (msg.type === 'alert') {
        alertsList.unshift(msg.alert);
        if (alertsList.length > 250) alertsList.length = 250;
        if (!drawerOpen || activeDrawerTab !== 'alerts') {
          unreadAlerts += 1;
          updateUnreadBadge();
        }
        renderAlerts();
        if (msg.alert.type === 'SPOOF') audio.playSpoof();
        else if (msg.alert.type === 'ABSORBȚIE') audio.playAbsorption();
        return;
      }

      if (msg.type === 'alerts_cleared') {
        alertsList = [];
        unreadAlerts = 0;
        updateUnreadBadge();
        renderAlerts();
      }
    };

    ws.onclose = () => {
      const delay = Math.min(10000, 1000 * Math.pow(1.6, reconnectAttempt++));
      setTimeout(connectWs, delay);
    };
  }

  // --- APPLY USER STATE TO CONTROLS ---
  function applyUserStateUI() {
    if (!userState) return;
    const ui = userState.ui;
    const symCfg = symbolsCatalog[currentSymbol];
    const symSettings = userState.symbolSettings ? userState.symbolSettings[currentSymbol] : null;

    // Symbol buttons
    document.querySelectorAll('#symbolGroup .seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.symbol === currentSymbol);
    });
    // Source buttons
    document.querySelectorAll('#sourceGroup .seg-btn').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.source === currentSource);
    });
    // Ladder symbol badge
    if (symCfg) {
      $('ladderSymBadge').textContent = symCfg.label;
      populateSteps(symCfg, symSettings ? symSettings.step : symCfg.defaultStep);
    }

    // Audio
    audio.configure({
      muted: ui.muted,
      mode: ui.audioMode,
      volume: ui.audioVolume
    });
    const muteBtn = $('muteBtn');
    if (ui.muted) {
      muteBtn.textContent = '🔇 Mut';
      muteBtn.classList.remove('active-green');
      muteBtn.classList.add('active-red');
    } else {
      muteBtn.textContent = ui.audioMode === 'wav' ? '🔊 WAV' : '🔊 Audio';
      muteBtn.classList.add('active-green');
      muteBtn.classList.remove('active-red');
    }

    // Ladder mode
    document.querySelectorAll('#ladderModeGroup .seg-mini-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.mode === ui.ladderMode);
    });

    // Heatmap controls
    document.querySelectorAll('#hmPaletteGroup .seg-mini-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.palette === ui.heatmapPalette);
    });
    document.querySelectorAll('#hmWindowGroup .seg-mini-btn').forEach((b) => {
      b.classList.toggle('active', Number(b.dataset.min) === Number(ui.heatmapMinutes));
    });

    const pins = getPinnedPrices();
    $('clearPinsBtn').classList.toggle('hidden', pins.length === 0);

    if (symCfg) {
      heatmap.setConfig({
        decimals: symCfg.decimals,
        step: symSettings ? symSettings.step : symCfg.defaultStep,
        wallUsdRef: symSettings ? symSettings.wallUsd : symCfg.defaultWallUsd,
        palette: ui.heatmapPalette,
        windowMinutes: ui.heatmapMinutes,
        pinnedPrices: pins
      });
    }
  }

  function populateSteps(symCfg, activeStep) {
    const sel = $('stepSelect');
    sel.innerHTML = '';
    for (const st of symCfg.steps) {
      const opt = document.createElement('option');
      opt.value = st;
      opt.textContent = symCfg.decimals >= 8 ? st.toFixed(8) : `$${st}`;
      if (Math.abs(st - activeStep) < 1e-11) opt.selected = true;
      sel.appendChild(opt);
    }
  }

  function getPinnedPrices() {
    if (!userState || !userState.ui || !userState.ui.pinnedPrices) return [];
    return userState.ui.pinnedPrices[currentSymbol] || [];
  }

  function togglePinPrice(price) {
    if (!userState) return;
    const allPins = { ...(userState.ui.pinnedPrices || {}) };
    const list = [...(allPins[currentSymbol] || [])];
    const idx = list.findIndex((p) => Math.abs(p - price) < 1e-10);
    if (idx >= 0) list.splice(idx, 1);
    else list.push(price);
    allPins[currentSymbol] = list.slice(-10);
    wsSend({ action: 'update_ui', patch: { pinnedPrices: allPins } });
  }

  // --- RENDER SNAPSHOT (150ms throttled) ---
  function renderConnections(exchanges) {
    if (!exchanges) return;
    for (const id of ['BN-F', 'BN-S', 'OKX']) {
      const el = $(`conn-${id}`);
      const info = exchanges[id];
      if (!el || !info) continue;
      el.classList.remove('connected', 'syncing', 'disconnected');
      el.classList.add(info.status || 'disconnected');
      const latEl = el.querySelector('.lat');
      latEl.textContent = info.latencyMs !== null ? `${info.latencyMs}ms` : '--';
      el.title = `${id}: ${info.status} | Niveluri B:${info.bidLevels} / A:${info.askLevels} | Resync: ${info.resyncCount}${info.ctVal ? ` | ctVal: ${info.ctVal}` : ''}`;
    }
  }

  function renderSnapshot(snap) {
    renderConnections(snap.exchanges);
    renderMidAndBasis(snap);
    renderLadder(snap);
    renderObi(snap.obi);
    renderCvd(snap.cvd);
    renderDerivatives(snap.derivatives);
  }

  function renderMidAndBasis(snap) {
    if (snap.price) {
      $('midPrice').textContent = fmtPrice(snap.price.mid);
      $('spreadInfo').textContent = `Spread: ${fmtPrice(snap.price.spreadUsd)} (${snap.price.spreadBps.toFixed(2)} bps)`;
    } else {
      $('midPrice').textContent = '--';
      $('spreadInfo').textContent = 'Spread: --';
    }

    const basisEl = $('basisInfo');
    if (snap.basis) {
      const sign = snap.basis.diffUsd >= 0 ? '+' : '';
      basisEl.textContent = `Basis F-S: ${sign}${fmtPrice(snap.basis.diffUsd)} (${sign}${snap.basis.diffPct.toFixed(3)}%)`;
      basisEl.className = `basis-pill ${snap.basis.diffUsd >= 0 ? 'txt-green' : 'txt-red'}`;
    } else {
      basisEl.textContent = 'Basis F-S: --';
      basisEl.className = 'basis-pill';
    }

    const asks = snap.ladder?.asks || [];
    const bids = snap.ladder?.bids || [];
    let top5Bid = 0;
    let top5Ask = 0;
    for (let i = 0; i < Math.min(5, bids.length); i++) top5Bid += bids[i].usd;
    for (let i = 0; i < Math.min(5, asks.length); i++) top5Ask += asks[i].usd;
    $('top5Info').innerHTML = `Top5 <span class="txt-green">${fmtUsd(top5Bid)}</span> / <span class="txt-red">${fmtUsd(top5Ask)}</span>`;
  }

  function renderLadder(snap) {
    const asks = snap.ladder?.asks || [];
    const bids = snap.ladder?.bids || [];
    const mode = userState?.ui?.ladderMode || 'level';
    const pins = getPinnedPrices();

    // Compute visible row capacity dynamically so there's zero overflow/scroll
    const asksContainer = $('asksList');
    const bidsContainer = $('bidsList');
    const maxVisible = Math.max(8, Math.floor(asksContainer.clientHeight / 21));

    const visAsks = asks.slice(0, maxVisible).reverse(); // Highest price at top, best ask near mid
    const visBids = bids.slice(0, maxVisible); // Best bid near mid, descending

    let maxBarVal = 1;
    for (const r of visAsks) maxBarVal = Math.max(maxBarVal, mode === 'cumulative' ? r.cumUsd : r.usd);
    for (const r of visBids) maxBarVal = Math.max(maxBarVal, mode === 'cumulative' ? r.cumUsd : r.usd);

    const buildRowsHtml = (list, side) =>
      list
        .map((r) => {
          const val = mode === 'cumulative' ? r.cumUsd : r.usd;
          const pct = Math.min(100, (val / maxBarVal) * 100).toFixed(1);
          const isPinned = pins.some((p) => Math.abs(p - r.price) < 1e-10);
          const cls = `ladder-row ${side}${r.isMajorWall ? ' major-wall' : ''}${isPinned ? ' pinned' : ''}`;
          const distStr = `${r.distPct >= 0 ? '+' : ''}${r.distPct.toFixed(2)}%`;
          const deltaStr =
            Math.abs(r.deltaUsd) >= 1000
              ? `<span class="${r.deltaUsd > 0 ? 'l-delta-pos' : 'l-delta-neg'}">${fmtUsd(r.deltaUsd, true)}</span>`
              : '';
          const payload = encodeURIComponent(
            JSON.stringify({
              side,
              price: r.price,
              usd: r.usd,
              cumUsd: r.cumUsd,
              qty: r.qty,
              ageSec: r.ageSec,
              deltaUsd: r.deltaUsd,
              byEx: r.byEx
            })
          );
          return `<div class="${cls}" data-price="${r.price}" data-info="${payload}">
            <div class="depth-bar" style="width:${pct}%"></div>
            <span class="l-price">${r.isMajorWall ? '★ ' : ''}${fmtPrice(r.price)}</span>
            <span class="l-dist r">${distStr}</span>
            <span class="l-usd r">${fmtUsd(val)}</span>
            <span class="l-meta r"><span>${fmtAge(r.ageSec)}</span>${deltaStr}</span>
          </div>`;
        })
        .join('');

    asksContainer.innerHTML = buildRowsHtml(visAsks, 'ask');
    bidsContainer.innerHTML = buildRowsHtml(visBids, 'bid');
  }

  function renderObi(obi) {
    if (!obi) return;
    const applyObi = (prefix, pct, bidUsd, askUsd) => {
      const valEl = $(`${prefix}Val`);
      valEl.textContent = `${pct > 0 ? '+' : ''}${pct.toFixed(1)}%`;
      valEl.className = `obi-val ${pct > 5 ? 'txt-green' : pct < -5 ? 'txt-red' : 'txt-muted'}`;
      const total = bidUsd + askUsd;
      const bidPct = total > 0 ? (bidUsd / total) * 100 : 50;
      $(`${prefix}BidBar`).style.width = `${bidPct.toFixed(1)}%`;
      $(`${prefix}AskBar`).style.width = `${(100 - bidPct).toFixed(1)}%`;
      $(`${prefix}BidTxt`).textContent = fmtUsd(bidUsd);
      $(`${prefix}AskTxt`).textContent = fmtUsd(askUsd);
    };
    applyObi('obi05', obi.pct05, obi.bid05Usd, obi.ask05Usd);
    applyObi('obi10', obi.pct10, obi.bid10Usd, obi.ask10Usd);
  }

  function renderCvd(cvd) {
    if (!cvd) return;
    const setCell = (id, val) => {
      const el = $(id);
      el.textContent = fmtUsd(val, true);
      el.className = `r ${val > 0 ? 'txt-green' : val < 0 ? 'txt-red' : 'txt-muted'}`;
    };
    setCell('cvdSpot1m', cvd.m1.spot);
    setCell('cvdSpot5m', cvd.m5.spot);
    setCell('cvdSpot15m', cvd.m15.spot);
    setCell('cvdFut1m', cvd.m1.futures);
    setCell('cvdFut5m', cvd.m5.futures);
    setCell('cvdFut15m', cvd.m15.futures);

    lastCvdSpot = cvd.sparkSpot || [];
    lastCvdFut = cvd.sparkFut || [];
    drawCvdSparkline(lastCvdSpot, lastCvdFut);
  }

  function resizeCvdSparkline(redraw = true) {
    const canvas = $('cvdSparkline');
    if (!canvas || !canvas.parentElement) return;
    const parent = canvas.parentElement;
    const w = parent.clientWidth;
    const h = parent.clientHeight;
    if (w === 0 || h === 0) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    canvas.width = Math.floor(w * dpr);
    canvas.height = Math.floor(h * dpr);
    canvas._logicalW = w;
    canvas._logicalH = h;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    if (redraw) {
      drawCvdSparkline(lastCvdSpot, lastCvdFut);
    }
  }

  function drawCvdSparkline(spotArr, futArr) {
    const canvas = $('cvdSparkline');
    if (!canvas) return;
    if (!canvas._logicalW || !canvas._logicalH) {
      resizeCvdSparkline(false);
    }
    const w = canvas._logicalW || canvas.clientWidth || 320;
    const h = canvas._logicalH || canvas.clientHeight || 44;
    if (w === 0 || h === 0) return;
    const ctx = canvas.getContext('2d');
    ctx.clearRect(0, 0, w, h);

    const all = [...spotArr, ...futArr, 0];
    let min = Math.min(...all);
    let max = Math.max(...all);
    if (max - min < 1000) {
      min -= 500;
      max += 500;
    }
    const yOf = (v) => h - 4 - ((v - min) / (max - min)) * (h - 8);

    // Zero line
    const zy = Math.round(yOf(0)) + 0.5;
    ctx.strokeStyle = 'rgba(139, 152, 174, 0.25)';
    ctx.setLineDash([2, 3]);
    ctx.beginPath();
    ctx.moveTo(0, zy);
    ctx.lineTo(w, zy);
    ctx.stroke();
    ctx.setLineDash([]);

    const drawSeries = (arr, color) => {
      if (arr.length < 2) return;
      ctx.beginPath();
      ctx.strokeStyle = color;
      ctx.lineWidth = 1.6;
      for (let i = 0; i < arr.length; i++) {
        const x = (i / (arr.length - 1)) * (w - 8) + 4;
        const y = yOf(arr[i]);
        if (i === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.stroke();
    };

    drawSeries(spotArr, '#38bdf8');
    drawSeries(futArr, '#fb923c');
  }

  function renderDerivatives(d) {
    if (!d) return;
    const fmtFr = (v) => (v !== null && Number.isFinite(v) ? `${(v * 100).toFixed(4)}%` : '--');
    const bnfStr = fmtFr(d.bnfFunding);
    const okxStr = fmtFr(d.okxFunding);
    const frEl = $('fundingVal');
    frEl.innerHTML = `<span class="${d.bnfFunding >= 0 ? 'txt-green' : 'txt-red'}">${bnfStr}</span> <span class="txt-muted">/</span> <span class="${d.okxFunding >= 0 ? 'txt-violet' : 'txt-red'}">${okxStr}</span>`;

    if (d.nextFundingTime) {
      const remSec = Math.max(0, Math.floor((d.nextFundingTime - Date.now()) / 1000));
      const hh = Math.floor(remSec / 3600);
      const mm = Math.floor((remSec % 3600) / 60);
      $('fundingCountdown').textContent = `Next FR: ${hh}h ${String(mm).padStart(2, '0')}m`;
    }

    const oiEl = $('oiVal');
    oiEl.textContent = d.totalOiUsd > 0 ? fmtUsd(d.totalOiUsd) : '--';
    oiEl.title = `BN-F: ${fmtUsd(d.bnfOiUsd)} | OKX: ${fmtUsd(d.okxOiUsd)} | Delta: ${fmtUsd(d.oiDeltaUsd, true)}`;

    const arrow = $('oiArrow');
    if (d.oiDirection === 'up') {
      arrow.textContent = '▲';
      arrow.className = 'txt-green';
    } else if (d.oiDirection === 'down') {
      arrow.textContent = '▼';
      arrow.className = 'txt-red';
    } else {
      arrow.textContent = '';
    }
  }

  // --- WHALE TAPE ---
  function createWhaleRowHtml(w) {
    const timeShort = (w.timeRO || '').slice(0, 11);
    const exCls = `ex-${w.exchange}`;
    const countTag = w.count > 1 ? ` <span class="txt-muted">(${w.count}x)</span>` : '';
    const sideCls = w.side === 'buy' ? 'buy' : 'sell';
    const valCls = w.side === 'buy' ? 'txt-green' : 'txt-red';
    return `<div class="tape-row ${sideCls} tier-${w.tier}">
      <span class="txt-muted">${timeShort}</span>
      <span><span class="ex-badge ${exCls}">${w.exchange}</span></span>
      <span class="r">${fmtPrice(w.price)}</span>
      <span class="r ${valCls}" style="font-weight:800">${fmtUsd(w.usd)}${countTag}</span>
      <span class="r"><span class="tier-pill t${w.tier}">${w.side === 'buy' ? 'B' : 'S'} N${w.tier}</span></span>
    </div>`;
  }

  function prependWhaleRow(w) {
    if (currentSource !== 'ALL' && w.exchange !== currentSource) return;
    const list = $('whaleList');
    list.insertAdjacentHTML('afterbegin', createWhaleRowHtml(w));
    while (list.children.length > 90) {
      list.removeChild(list.lastChild);
    }
  }

  function renderWhalesFull() {
    const list = $('whaleList');
    const filtered = whalesList.filter((w) => currentSource === 'ALL' || w.exchange === currentSource).slice(0, 90);
    list.innerHTML = filtered.map(createWhaleRowHtml).join('');
  }

  // --- ALERTS & NOTES DRAWER ---
  function updateUnreadBadge() {
    const b = $('unreadBadge');
    if (unreadAlerts > 0) {
      b.textContent = unreadAlerts > 99 ? '99+' : String(unreadAlerts);
      b.classList.remove('hidden');
    } else {
      b.classList.add('hidden');
    }
  }

  function renderAlerts() {
    $('alertsTabCount').textContent = String(alertsList.length);
    const listEl = $('alertsList');
    const filtered =
      alertFilter === 'ALL' ? alertsList : alertsList.filter((a) => a.type === alertFilter);

    if (filtered.length === 0) {
      listEl.innerHTML = '<div class="empty-msg">Nicio alertă pentru filtrul selectat...</div>';
      return;
    }

    listEl.innerHTML = filtered
      .slice(0, 120)
      .map(
        (a) => `<div class="alert-card type-${a.type}">
        <div class="alert-top">
          <div>
            <span class="alert-tag tag-${a.type}">${a.type}</span>
            <b>${a.symbol}</b> @ <span class="txt-gold">${a.formattedPrice}</span>
          </div>
          <span class="txt-muted">${a.timeRO || ''}</span>
        </div>
        <div class="alert-desc">${escapeHtml(a.detail || '')}</div>
      </div>`
      )
      .join('');
  }

  function renderNotes() {
    const notes = userState?.notes || [];
    $('notesTabCount').textContent = String(notes.length);
    const listEl = $('notesList');
    if (notes.length === 0) {
      listEl.innerHTML = '<div class="empty-msg">Nicio notiță salvată încă...</div>';
      return;
    }

    listEl.innerHTML = notes
      .map(
        (n, idx) => `<div class="note-card">
        <div style="flex:1;min-width:0">
          <div class="note-meta">#${notes.length - idx} · <b class="txt-cyan">${escapeHtml(n.symbol || 'BTC')}</b> · ${escapeHtml(n.time || '')}</div>
          <div class="note-text">${escapeHtml(n.text || '')}</div>
        </div>
        <button class="mini-action danger" data-del-note="${escapeHtml(n.id)}">Șterge</button>
      </div>`
      )
      .join('');
  }

  function openDrawer(tab) {
    drawerOpen = true;
    $('sideDrawer').classList.remove('hidden');
    if (tab) setDrawerTab(tab);
    if (activeDrawerTab === 'alerts') {
      unreadAlerts = 0;
      updateUnreadBadge();
    }
  }

  function closeDrawer() {
    drawerOpen = false;
    $('sideDrawer').classList.add('hidden');
  }

  function setDrawerTab(tab) {
    activeDrawerTab = tab;
    document.querySelectorAll('.drawer-tabs .tab-btn').forEach((b) => {
      b.classList.toggle('active', b.dataset.tab === tab);
    });
    $('paneAlerts').classList.toggle('hidden', tab !== 'alerts');
    $('paneNotes').classList.toggle('hidden', tab !== 'notes');
    if (tab === 'alerts') {
      unreadAlerts = 0;
      updateUnreadBadge();
    }
  }

  function insertLiveStatsIntoNote(customPrice) {
    const input = $('noteInput');
    const mid = customPrice !== undefined ? fmtPrice(customPrice) : latestSnapshot?.price ? fmtPrice(latestSnapshot.price.mid) : '--';
    const obi05 = latestSnapshot?.obi ? `${latestSnapshot.obi.pct05 >= 0 ? '+' : ''}${latestSnapshot.obi.pct05}%` : '--';
    const cvdS = latestSnapshot?.cvd ? fmtUsd(latestSnapshot.cvd.m5.spot, true) : '--';
    const cvdF = latestSnapshot?.cvd ? fmtUsd(latestSnapshot.cvd.m5.futures, true) : '--';
    const oi = latestSnapshot?.derivatives?.totalOiUsd ? fmtUsd(latestSnapshot.derivatives.totalOiUsd) : '--';
    const fr =
      latestSnapshot?.derivatives?.bnfFunding !== null && latestSnapshot?.derivatives?.bnfFunding !== undefined
        ? `${(latestSnapshot.derivatives.bnfFunding * 100).toFixed(4)}%`
        : '--';

    const snippet = `[${currentSymbol} | Preț: ${mid} | OBI±0.5%: ${obi05} | CVD 5m S:${cvdS} F:${cvdF} | FR: ${fr} | OI: ${oi}] `;
    input.value = input.value && !input.value.endsWith(' ') ? `${input.value} ${snippet}` : `${input.value}${snippet}`;
    input.focus();
  }

  async function submitNote() {
    const input = $('noteInput');
    const text = input.value.trim();
    if (!text) return;
    input.value = '';
    await fetch('/api/notes', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ symbol: currentSymbol, text })
    });
  }

  // --- LEGACY LOCALSTORAGE MIGRATION ---
  function checkLegacyLocalStorage() {
    if (!userState || userState.migratedLegacy) return;
    try {
      const rawNotes = localStorage.getItem('kraken_stat_notes');
      const parsedNotes = rawNotes ? JSON.parse(rawNotes) : [];
      if (Array.isArray(parsedNotes) && parsedNotes.length > 0) {
        $('legacyBannerText').textContent = `Găsite ${parsedNotes.length} notițe din vechiul statistici.html.`;
        $('legacyBanner').classList.remove('hidden');
      }
    } catch {
      // ignore
    }
  }

  async function importLegacyData() {
    try {
      const rawNotes = localStorage.getItem('kraken_stat_notes');
      const notes = rawNotes ? JSON.parse(rawNotes) : [];
      const btcStep = localStorage.getItem('kraken_stepSelect');
      const res = await fetch('/api/migrate-legacy', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notes, btcStep })
      });
      if (res.ok) {
        $('legacyBanner').classList.add('hidden');
      }
    } catch {
      // ignore
    }
  }

  // --- SETTINGS MODAL ---
  function openSettingsModal() {
    if (!userState) return;
    const s = userState.symbolSettings[currentSymbol];
    const ui = userState.ui;
    $('settingsSymTitle').textContent = currentSymbol;
    $('cfgWallUsd').value = s.wallUsd;
    $('cfgWallMult').value = s.wallMultiplier;
    $('cfgSpoofDist').value = s.spoofDistancePct;
    $('cfgSpoofDrop').value = s.spoofDropPct;
    $('cfgSpoofTraded').value = s.spoofMaxTradedPct;
    $('cfgAbsMult').value = s.absorptionMultiplier;
    $('cfgAbsMinUsd').value = s.minAbsorptionUsd;
    $('cfgTier1').value = s.whaleTiersUsd[0];
    $('cfgTier2').value = s.whaleTiersUsd[1];
    $('cfgTier3').value = s.whaleTiersUsd[2];
    $('cfgTier4').value = s.whaleTiersUsd[3];
    $('cfgAudioMode').value = ui.audioMode || 'synth';
    $('cfgAudioVol').value = ui.audioVolume ?? 0.65;
    $('cfgVolLabel').textContent = `${Math.round((ui.audioVolume ?? 0.65) * 100)}%`;
    $('settingsModal').classList.remove('hidden');
  }

  async function saveSettingsModal() {
    const symPatch = {
      wallUsd: Number($('cfgWallUsd').value),
      wallMultiplier: Number($('cfgWallMult').value),
      spoofDistancePct: Number($('cfgSpoofDist').value),
      spoofDropPct: Number($('cfgSpoofDrop').value),
      spoofMaxTradedPct: Number($('cfgSpoofTraded').value),
      absorptionMultiplier: Number($('cfgAbsMult').value),
      minAbsorptionUsd: Number($('cfgAbsMinUsd').value),
      whaleTiersUsd: [
        Number($('cfgTier1').value),
        Number($('cfgTier2').value),
        Number($('cfgTier3').value),
        Number($('cfgTier4').value)
      ]
    };

    const uiPatch = {
      audioMode: $('cfgAudioMode').value,
      audioVolume: Number($('cfgAudioVol').value)
    };

    await Promise.all([
      fetch('/api/state/symbol', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ symbol: currentSymbol, settings: symPatch })
      }),
      fetch('/api/state/ui', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(uiPatch)
      })
    ]);

    $('settingsModal').classList.add('hidden');
  }

  // --- EVENT LISTENERS ---
  $('symbolGroup').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    const sym = btn.dataset.symbol;
    if (sym && sym !== currentSymbol) {
      wsSend({ action: 'switch_symbol', symbol: sym });
    }
  });

  $('sourceGroup').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-btn');
    if (!btn) return;
    currentSource = btn.dataset.source;
    wsSend({ action: 'set_source', source: currentSource });
    renderWhalesFull();
  });

  $('stepSelect').addEventListener('change', (e) => {
    wsSend({ action: 'set_step', step: Number(e.target.value) });
  });

  $('pauseBtn').addEventListener('click', () => {
    isPaused = !isPaused;
    const btn = $('pauseBtn');
    btn.textContent = isPaused ? '▶ Reia' : '⏸ Pauză';
    btn.classList.toggle('active-amber', isPaused);
    if (!isPaused && latestSnapshot) {
      renderSnapshot(latestSnapshot);
      renderWhalesFull();
    }
  });

  $('muteBtn').addEventListener('click', () => {
    const nextMuted = !(userState?.ui?.muted);
    wsSend({ action: 'update_ui', patch: { muted: nextMuted } });
  });

  $('settingsBtn').addEventListener('click', openSettingsModal);
  $('closeSettingsBtn').addEventListener('click', () => $('settingsModal').classList.add('hidden'));
  $('saveSettingsBtn').addEventListener('click', saveSettingsModal);
  $('cfgAudioVol').addEventListener('input', (e) => {
    const v = Number(e.target.value);
    $('cfgVolLabel').textContent = `${Math.round(v * 100)}%`;
    audio.configure({ volume: v, mode: $('cfgAudioMode').value });
  });
  $('cfgAudioMode').addEventListener('change', (e) => {
    audio.configure({ mode: e.target.value });
  });
  $('testBuyAudio').addEventListener('click', () => audio.playWhale('buy', 3, true));
  $('testSellAudio').addEventListener('click', () => audio.playWhale('sell', 3, true));
  $('testSpoofAudio').addEventListener('click', () => audio.playSpoof(true));
  $('testAbsAudio').addEventListener('click', () => audio.playAbsorption(true));

  // Export menu
  $('exportBtn').addEventListener('click', (e) => {
    e.stopPropagation();
    $('exportMenu').classList.toggle('hidden');
  });
  $('exportMenu').addEventListener('click', (e) => {
    const btn = e.target.closest('button[data-export]');
    if (!btn) return;
    $('exportMenu').classList.add('hidden');
    window.location.href = `/api/export?format=${btn.dataset.export}`;
  });
  document.addEventListener('click', () => $('exportMenu').classList.add('hidden'));

  // Drawer controls
  $('drawerBtn').addEventListener('click', () => {
    if (drawerOpen) closeDrawer();
    else openDrawer(activeDrawerTab);
  });
  $('closeDrawerBtn').addEventListener('click', closeDrawer);
  document.querySelectorAll('.drawer-tabs .tab-btn').forEach((btn) => {
    btn.addEventListener('click', () => setDrawerTab(btn.dataset.tab));
  });
  $('alertFilterGroup').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-mini-btn');
    if (!btn) return;
    alertFilter = btn.dataset.filter;
    document.querySelectorAll('#alertFilterGroup .seg-mini-btn').forEach((b) => {
      b.classList.toggle('active', b === btn);
    });
    renderAlerts();
  });
  $('clearAlertsBtn').addEventListener('click', () => fetch('/api/alerts/clear', { method: 'POST' }));
  $('clearTapeBtn').addEventListener('click', () => {
    whalesList = [];
    $('whaleList').innerHTML = '';
  });

  // Notes actions
  $('insertLiveStatsBtn').addEventListener('click', () => insertLiveStatsIntoNote());
  $('addNoteBtn').addEventListener('click', submitNote);
  $('noteInput').addEventListener('keydown', (e) => {
    if (e.ctrlKey && e.key === 'Enter') {
      e.preventDefault();
      submitNote();
    }
  });
  $('clearNotesBtn').addEventListener('click', async () => {
    if (!confirm('Sigur ștergi toate notițele salvate pe disc?')) return;
    await fetch('/api/notes', { method: 'DELETE' });
  });
  $('notesList').addEventListener('click', async (e) => {
    const btn = e.target.closest('button[data-del-note]');
    if (!btn) return;
    await fetch(`/api/notes/${encodeURIComponent(btn.dataset.delNote)}`, { method: 'DELETE' });
  });
  $('importLegacyBtn').addEventListener('click', importLegacyData);

  // Ladder controls & interactivity (Click-to-Pin + Shift+Click Note + Exchange Breakdown Tooltip)
  $('ladderModeGroup').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-mini-btn');
    if (!btn) return;
    wsSend({ action: 'update_ui', patch: { ladderMode: btn.dataset.mode } });
  });

  $('clearPinsBtn').addEventListener('click', () => {
    if (!userState) return;
    const allPins = { ...(userState.ui.pinnedPrices || {}) };
    allPins[currentSymbol] = [];
    wsSend({ action: 'update_ui', patch: { pinnedPrices: allPins } });
  });

  const handleLadderClick = (e) => {
    const row = e.target.closest('.ladder-row');
    if (!row) return;
    const price = Number(row.dataset.price);
    if (!Number.isFinite(price)) return;
    if (e.shiftKey) {
      openDrawer('notes');
      insertLiveStatsIntoNote(price);
    } else {
      togglePinPrice(price);
    }
  };

  const handleLadderMove = (e) => {
    const row = e.target.closest('.ladder-row');
    if (!row || !row.dataset.info) {
      ladderTooltip.classList.add('hidden');
      return;
    }
    try {
      const info = JSON.parse(decodeURIComponent(row.dataset.info));
      const total = Math.max(1, info.usd);
      const pBnf = ((info.byEx['BN-F'] / total) * 100).toFixed(0);
      const pBns = ((info.byEx['BN-S'] / total) * 100).toFixed(0);
      const pOkx = ((info.byEx.OKX / total) * 100).toFixed(0);
      const sideClr = info.side === 'bid' ? '#00e5a0' : '#ff3b6b';

      ladderTooltip.innerHTML = `
        <div style="margin-bottom:4px"><b style="color:${sideClr}">${info.side.toUpperCase()}</b> @ <b style="color:#fbbf24">${fmtPrice(info.price)}</b></div>
        <div>Nivel: <b>${fmtUsd(info.usd)}</b> · Cumul: <b>${fmtUsd(info.cumUsd)}</b></div>
        <div>Vârstă: <b>${fmtAge(info.ageSec)}</b> · Δ 10s: <b>${fmtUsd(info.deltaUsd, true)}</b></div>
        <div style="margin-top:4px;padding-top:4px;border-top:1px solid #2f3c55;font-size:10px">
          <span class="txt-gold">BN-F:</span> ${fmtUsd(info.byEx['BN-F'])} (${pBnf}%)<br/>
          <span class="txt-cyan">BN-S:</span> ${fmtUsd(info.byEx['BN-S'])} (${pBns}%)<br/>
          <span class="txt-violet">OKX:</span> ${fmtUsd(info.byEx.OKX)} (${pOkx}%)
        </div>
        <div style="margin-top:4px;color:#64748b;font-size:10px">Click = Fixează linie · Shift+Click = Notă rapidă</div>
      `;
      ladderTooltip.classList.remove('hidden');
      ladderTooltip.style.left = `${Math.min(window.innerWidth - 270, e.clientX + 16)}px`;
      ladderTooltip.style.top = `${Math.min(window.innerHeight - 150, e.clientY + 12)}px`;
    } catch {
      ladderTooltip.classList.add('hidden');
    }
  };

  for (const el of [$('asksList'), $('bidsList')]) {
    el.addEventListener('click', handleLadderClick);
    el.addEventListener('mousemove', handleLadderMove);
    el.addEventListener('mouseleave', () => ladderTooltip.classList.add('hidden'));
  }

  // Heatmap controls
  $('hmPaletteGroup').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-mini-btn');
    if (!btn) return;
    wsSend({ action: 'update_ui', patch: { heatmapPalette: btn.dataset.palette } });
  });

  $('hmWindowGroup').addEventListener('click', (e) => {
    const btn = e.target.closest('.seg-mini-btn');
    if (!btn) return;
    wsSend({ action: 'update_ui', patch: { heatmapMinutes: Number(btn.dataset.min) } });
  });

  // --- PANEL MAXIMIZE / RESTORE ---
  function triggerPanelsResize() {
    const runResize = () => {
      window.dispatchEvent(new Event('resize'));
      heatmap.resize();
      resizeCvdSparkline(true);
      if (latestSnapshot) {
        renderLadder(latestSnapshot);
      }
    };
    runResize();
    requestAnimationFrame(runResize);
  }

  function setMaximizedPanel(panelKey) {
    const next = panelKey && panelKey !== maximizedPanel ? panelKey : null;
    maximizedPanel = next;

    const grid = $('terminalGrid');
    grid.classList.toggle('has-maximized', Boolean(maximizedPanel));

    document.querySelectorAll('#terminalGrid > .panel[data-panel]').forEach((panel) => {
      panel.classList.toggle('is-maximized', panel.dataset.panel === maximizedPanel);
    });

    document.querySelectorAll('.panel-max-btn[data-max-panel]').forEach((btn) => {
      const active = btn.dataset.maxPanel === maximizedPanel;
      btn.classList.toggle('is-active', active);
      btn.setAttribute('aria-pressed', active ? 'true' : 'false');
      btn.title = active ? 'Restaurează layout 3 coloane (Esc)' : 'Mărește panoul';
      const expandIcon = btn.querySelector('.icon-expand');
      const restoreIcon = btn.querySelector('.icon-restore');
      if (expandIcon) expandIcon.classList.toggle('hidden', active);
      if (restoreIcon) restoreIcon.classList.toggle('hidden', !active);
    });

    ladderTooltip.classList.add('hidden');
    $('heatmapTooltip').classList.add('hidden');
    triggerPanelsResize();
  }

  document.querySelectorAll('.panel-max-btn[data-max-panel]').forEach((btn) => {
    btn.addEventListener('click', () => {
      setMaximizedPanel(btn.dataset.maxPanel);
    });
  });

  // Keep CVD sparkline & ladder crisp on window or container resize
  const sparkParent = $('cvdSparkline')?.parentElement;
  if (sparkParent && typeof ResizeObserver !== 'undefined') {
    new ResizeObserver(() => resizeCvdSparkline(true)).observe(sparkParent);
  }
  window.addEventListener('resize', () => {
    resizeCvdSparkline(true);
    if (latestSnapshot) {
      renderLadder(latestSnapshot);
    }
  });
  resizeCvdSparkline(false);

  // Keyboard Shortcuts: 1-5 Symbols, Space Pause, M Mute, N Drawer, Esc Close Modals / Restore Panel
  document.addEventListener('keydown', (e) => {
    const tag = (e.target.tagName || '').toUpperCase();
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') {
      if (e.key === 'Escape') {
        e.target.blur();
      }
      return;
    }

    if (e.key >= '1' && e.key <= '5') {
      const targetSym = SYM_KEYS[Number(e.key) - 1];
      if (targetSym && targetSym !== currentSymbol) {
        wsSend({ action: 'switch_symbol', symbol: targetSym });
      }
    } else if (e.code === 'Space') {
      e.preventDefault();
      $('pauseBtn').click();
    } else if (e.key === 'm' || e.key === 'M') {
      $('muteBtn').click();
    } else if (e.key === 'n' || e.key === 'N') {
      $('drawerBtn').click();
    } else if (e.key === 'Escape') {
      const settingsModal = $('settingsModal');
      if (!settingsModal.classList.contains('hidden')) {
        settingsModal.classList.add('hidden');
      } else if (drawerOpen) {
        closeDrawer();
      } else if (maximizedPanel) {
        setMaximizedPanel(null);
      }
    }
  });

  connectWs();
})();
