'use strict';

function thermalColor(t) {
  // t in [0, 1]: dark blue -> purple -> magenta -> orange -> bright gold
  if (t <= 0.04) return null;
  const stops = [
    [0.04, 15, 23, 52, 0.25],
    [0.22, 59, 28, 118, 0.55],
    [0.48, 168, 36, 116, 0.78],
    [0.74, 245, 118, 32, 0.90],
    [1.00, 255, 238, 150, 0.98]
  ];
  for (let i = 1; i < stops.length; i++) {
    const a = stops[i - 1];
    const b = stops[i];
    if (t <= b[0]) {
      const f = (t - a[0]) / (b[0] - a[0]);
      const r = Math.round(a[1] + (b[1] - a[1]) * f);
      const g = Math.round(a[2] + (b[2] - a[2]) * f);
      const bl = Math.round(a[3] + (b[3] - a[3]) * f);
      const al = (a[4] + (b[4] - a[4]) * f).toFixed(2);
      return `rgba(${r},${g},${bl},${al})`;
    }
  }
  return 'rgba(255,238,150,0.98)';
}

function splitColor(t, side) {
  if (t <= 0.04) return null;
  const alpha = Math.min(0.95, 0.14 + t * 0.82).toFixed(2);
  if (t > 0.84) {
    return `rgba(251,191,36,${alpha})`;
  }
  if (side === 'bid') {
    const g = Math.round(160 + t * 85);
    const b = Math.round(110 + t * 65);
    return `rgba(0,${g},${b},${alpha})`;
  }
  const r = Math.round(195 + t * 60);
  const g = Math.round(40 + t * 40);
  const b = Math.round(80 + t * 40);
  return `rgba(${r},${g},${b},${alpha})`;
}

function fmtUsdShort(v) {
  const abs = Math.abs(v);
  if (abs >= 1e6) return `$${(v / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `$${(v / 1e3).toFixed(1)}k`;
  return `$${Math.round(v)}`;
}

const roTimeFmt = new Intl.DateTimeFormat('ro-RO', {
  timeZone: 'Europe/Bucharest',
  hour12: false,
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit'
});

class LiquidityHeatmap {
  constructor(canvas, tooltipEl) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.tooltipEl = tooltipEl;

    this.cols = [];
    this.markers = [];
    this.pinnedPrices = [];
    this.decimals = 2;
    this.step = 25;
    this.wallUsdRef = 500000;
    this.palette = 'thermal'; // 'thermal' | 'split'
    this.windowMinutes = 20;

    this.mouse = null; // { x, y, clientX, clientY }
    this._dirty = true;
    this._rafId = null;
    this._pausedHidden = false;
    this._lastBounds = null;
    this._renderedMarkers = [];

    this._bindEvents();
    this._resize();
    this._startLoop();
  }

  _bindEvents() {
    this._ro = new ResizeObserver(() => this._resize());
    this._ro.observe(this.canvas.parentElement);
    window.addEventListener('resize', () => this._resize());

    this.canvas.addEventListener('mousemove', (e) => {
      const rect = this.canvas.getBoundingClientRect();
      this.mouse = {
        x: e.clientX - rect.left,
        y: e.clientY - rect.top,
        clientX: e.clientX,
        clientY: e.clientY
      };
      this._dirty = true;
    });

    this.canvas.addEventListener('mouseleave', () => {
      this.mouse = null;
      this.tooltipEl.classList.add('hidden');
      this._dirty = true;
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'hidden') {
        this._pausedHidden = true;
        if (this._rafId) {
          cancelAnimationFrame(this._rafId);
          this._rafId = null;
        }
      } else {
        this._pausedHidden = false;
        this._dirty = true;
        this._startLoop();
      }
    });
  }

  _resize() {
    const parent = this.canvas.parentElement;
    if (!parent) return;
    if (parent.clientWidth === 0 || parent.clientHeight === 0) return;
    const w = Math.max(100, parent.clientWidth);
    const h = Math.max(100, parent.clientHeight);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this.width = w;
    this.height = h;
    this.canvas.width = Math.floor(w * dpr);
    this.canvas.height = Math.floor(h * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this._dirty = true;
  }

  resize() {
    this._resize();
    if (this.width > 0 && this.height > 0) {
      this._dirty = false;
      this.draw();
    }
  }

  setConfig({ decimals, step, wallUsdRef, palette, windowMinutes, pinnedPrices }) {
    if (decimals !== undefined) this.decimals = decimals;
    if (step !== undefined) this.step = step;
    if (wallUsdRef !== undefined) this.wallUsdRef = wallUsdRef;
    if (palette !== undefined) this.palette = palette;
    if (windowMinutes !== undefined) this.windowMinutes = windowMinutes;
    if (pinnedPrices !== undefined) this.pinnedPrices = pinnedPrices;
    this._dirty = true;
  }

  setData(cols, markers) {
    this.cols = Array.isArray(cols) ? cols.slice(-1800) : [];
    this.markers = Array.isArray(markers) ? markers.slice(-250) : [];
    this._dirty = true;
  }

  pushColumn(col) {
    this.cols.push(col);
    if (this.cols.length > 1800) this.cols.shift();
    this._dirty = true;
  }

  pushMarker(marker) {
    this.markers.push(marker);
    if (this.markers.length > 250) this.markers.shift();
    this._dirty = true;
  }

  _startLoop() {
    if (this._rafId || this._pausedHidden) return;
    const tick = () => {
      if (this._pausedHidden) {
        this._rafId = null;
        return;
      }
      if (this._dirty) {
        this._dirty = false;
        this.draw();
      }
      this._rafId = requestAnimationFrame(tick);
    };
    this._rafId = requestAnimationFrame(tick);
  }

  draw() {
    const ctx = this.ctx;
    const w = this.width;
    const h = this.height;
    const rightAxisW = this.decimals >= 8 ? 86 : 74;
    const bottomAxisH = 22;
    const plotW = Math.max(40, w - rightAxisW);
    const plotH = Math.max(40, h - bottomAxisH);

    // Clear background
    ctx.fillStyle = '#080b10';
    ctx.fillRect(0, 0, w, h);

    if (this.cols.length === 0) {
      ctx.fillStyle = '#5c677d';
      ctx.font = '12px Segoe UI, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('Se colectează lichiditatea istorică (1 snapshot/sec)...', plotW / 2, plotH / 2);
      return;
    }

    const now = this.cols[this.cols.length - 1].ts;
    const windowMs = this.windowMinutes * 60 * 1000;
    const minTs = now - windowMs;
    const visibleCols = this.cols.filter((c) => c.ts >= minTs);
    if (visibleCols.length === 0) return;

    // Determine Y price bounds around visible mid-prices
    let minMid = Infinity;
    let maxMid = -Infinity;
    let maxLevelUsd = this.wallUsdRef * 0.65;

    for (const c of visibleCols) {
      if (c.mid < minMid) minMid = c.mid;
      if (c.mid > maxMid) maxMid = c.mid;
      for (const [, usd] of c.asks) if (usd > maxLevelUsd) maxLevelUsd = usd;
      for (const [, usd] of c.bids) if (usd > maxLevelUsd) maxLevelUsd = usd;
    }

    const latestCol = visibleCols[visibleCols.length - 1];
    const activeStep = latestCol.step || this.step;
    const padPrice = Math.max(activeStep * 14, latestCol.mid * 0.0028);
    const minPrice = Math.max(0, minMid - padPrice);
    const maxPrice = maxMid + padPrice;
    const priceSpan = Math.max(maxPrice - minPrice, activeStep * 4);

    // Time mapping: stretch if < windowMs accumulated yet, so chart looks full & readable from minute 1
    const firstTs = visibleCols[0].ts;
    const actualSpan = Math.max(60 * 1000, now - firstTs);
    const displaySpan = Math.min(windowMs, Math.max(actualSpan, 120 * 1000));
    const displayMinTs = now - displaySpan;

    const xOf = (ts) => ((ts - displayMinTs) / displaySpan) * plotW;
    const yOf = (p) => plotH - ((p - minPrice) / priceSpan) * plotH;
    const priceOfY = (y) => minPrice + ((plotH - y) / plotH) * priceSpan;
    const tsOfX = (x) => displayMinTs + (x / plotW) * displaySpan;

    this._lastBounds = { plotW, plotH, minPrice, maxPrice, displayMinTs, displaySpan, visibleCols, activeStep };

    // Subtle horizontal gridlines
    const gridSteps = 8;
    ctx.strokeStyle = 'rgba(32, 41, 58, 0.55)';
    ctx.lineWidth = 1;
    ctx.font = '10px Consolas, monospace';
    ctx.fillStyle = '#73829c';
    ctx.textAlign = 'left';

    for (let i = 0; i <= gridSteps; i++) {
      const y = (i / gridSteps) * plotH;
      const p = priceOfY(y);
      ctx.beginPath();
      ctx.moveTo(0, Math.round(y) + 0.5);
      ctx.lineTo(plotW, Math.round(y) + 0.5);
      ctx.stroke();

      ctx.fillText(p.toFixed(this.decimals), plotW + 6, Math.min(plotH - 3, Math.max(10, y + 3)));
    }

    // Draw heatmap liquidity columns
    const colWidth = Math.max(2, Math.ceil((1050 / displaySpan) * plotW) + 1);
    const bandHeight = Math.max(2, Math.ceil((activeStep / priceSpan) * plotH) + 1);
    const scaleRef = Math.max(this.wallUsdRef, maxLevelUsd * 0.85);

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, plotW, plotH);
    ctx.clip();

    for (const c of visibleCols) {
      const x = Math.floor(xOf(c.ts)) - colWidth;
      if (x + colWidth < 0 || x > plotW) continue;

      for (let i = 0; i < c.asks.length; i++) {
        const [p, usd] = c.asks[i];
        if (p < minPrice || p > maxPrice) continue;
        const norm = Math.min(1, Math.pow(usd / scaleRef, 0.52));
        const fill = this.palette === 'split' ? splitColor(norm, 'ask') : thermalColor(norm);
        if (!fill) continue;
        const y = Math.floor(yOf(p) - bandHeight / 2);
        ctx.fillStyle = fill;
        ctx.fillRect(x, y, colWidth, bandHeight);
      }

      for (let i = 0; i < c.bids.length; i++) {
        const [p, usd] = c.bids[i];
        if (p < minPrice || p > maxPrice) continue;
        const norm = Math.min(1, Math.pow(usd / scaleRef, 0.52));
        const fill = this.palette === 'split' ? splitColor(norm, 'bid') : thermalColor(norm);
        if (!fill) continue;
        const y = Math.floor(yOf(p) - bandHeight / 2);
        ctx.fillStyle = fill;
        ctx.fillRect(x, y, colWidth, bandHeight);
      }
    }

    // Draw Pinned reference lines
    if (this.pinnedPrices && this.pinnedPrices.length > 0) {
      ctx.save();
      ctx.setLineDash([5, 4]);
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.85)';
      ctx.lineWidth = 1.2;
      for (const pinPrice of this.pinnedPrices) {
        if (pinPrice < minPrice || pinPrice > maxPrice) continue;
        const py = Math.round(yOf(pinPrice)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(0, py);
        ctx.lineTo(plotW, py);
        ctx.stroke();
      }
      ctx.restore();
    }

    // Draw Live Mid-Price trajectory line
    ctx.beginPath();
    ctx.strokeStyle = '#fde047';
    ctx.lineWidth = 1.8;
    ctx.shadowColor = 'rgba(253, 224, 71, 0.45)';
    ctx.shadowBlur = 4;
    for (let i = 0; i < visibleCols.length; i++) {
      const c = visibleCols[i];
      const x = xOf(c.ts);
      const y = yOf(c.mid);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.stroke();
    ctx.shadowBlur = 0;

    // Draw SPOOF & ABSORBȚIE markers
    this._renderedMarkers = [];
    for (const m of this.markers) {
      if (m.ts < displayMinTs || m.price < minPrice || m.price > maxPrice) continue;
      const mx = xOf(m.ts);
      const my = yOf(m.price);
      this._renderedMarkers.push({ x: mx, y: my, marker: m });

      if (m.type === 'SPOOF') {
        ctx.save();
        ctx.translate(mx, my);
        ctx.rotate(Math.PI / 4);
        ctx.fillStyle = '#a78bfa';
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.3;
        ctx.fillRect(-4.5, -4.5, 9, 9);
        ctx.strokeRect(-4.5, -4.5, 9, 9);
        ctx.restore();
      } else {
        ctx.beginPath();
        ctx.arc(mx, my, 5.2, 0, Math.PI * 2);
        ctx.fillStyle = '#38bdf8';
        ctx.fill();
        ctx.strokeStyle = '#ffffff';
        ctx.lineWidth = 1.4;
        ctx.stroke();
      }
    }

    // Crosshair inside plot
    let hoveredMarker = null;
    if (this.mouse && this.mouse.x >= 0 && this.mouse.x <= plotW && this.mouse.y >= 0 && this.mouse.y <= plotH) {
      const mx = Math.round(this.mouse.x) + 0.5;
      const my = Math.round(this.mouse.y) + 0.5;
      ctx.save();
      ctx.setLineDash([3, 3]);
      ctx.strokeStyle = 'rgba(226, 232, 240, 0.45)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(mx, 0);
      ctx.lineTo(mx, plotH);
      ctx.moveTo(0, my);
      ctx.lineTo(plotW, my);
      ctx.stroke();
      ctx.restore();

      // Check marker proximity
      let bestDist = 14;
      for (const rm of this._renderedMarkers) {
        const d = Math.hypot(rm.x - this.mouse.x, rm.y - this.mouse.y);
        if (d < bestDist) {
          bestDist = d;
          hoveredMarker = rm.marker;
        }
      }
    }

    ctx.restore();

    // Axis separator lines
    ctx.strokeStyle = '#20293a';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(plotW + 0.5, 0);
    ctx.lineTo(plotW + 0.5, plotH);
    ctx.moveTo(0, plotH + 0.5);
    ctx.lineTo(w, plotH + 0.5);
    ctx.stroke();

    // Pinned price badges on right axis
    for (const pinPrice of this.pinnedPrices || []) {
      if (pinPrice < minPrice || pinPrice > maxPrice) continue;
      const py = yOf(pinPrice);
      ctx.fillStyle = '#0e3a52';
      ctx.fillRect(plotW + 2, py - 8, rightAxisW - 4, 15);
      ctx.fillStyle = '#38bdf8';
      ctx.font = 'bold 10px Consolas, monospace';
      ctx.textAlign = 'left';
      ctx.fillText(pinPrice.toFixed(this.decimals), plotW + 5, py + 3);
    }

    // Current mid-price tag on right axis
    const latestY = yOf(latestCol.mid);
    ctx.fillStyle = '#fbbf24';
    ctx.fillRect(plotW + 2, Math.max(0, Math.min(plotH - 16, latestY - 8)), rightAxisW - 4, 16);
    ctx.fillStyle = '#0b0e14';
    ctx.font = 'bold 10px Consolas, monospace';
    ctx.textAlign = 'left';
    ctx.fillText(latestCol.mid.toFixed(this.decimals), plotW + 5, Math.max(11, Math.min(plotH - 4, latestY + 3)));

    // Bottom time axis (Bucharest)
    const timeTicks = 6;
    ctx.fillStyle = '#73829c';
    ctx.font = '10px Consolas, monospace';
    ctx.textAlign = 'center';
    for (let i = 1; i < timeTicks; i++) {
      const tx = (i / timeTicks) * plotW;
      const tVal = tsOfX(tx);
      ctx.fillText(roTimeFmt.format(new Date(tVal)), tx, plotH + 14);
    }

    // Crosshair price & time pills + floating tooltip
    if (this.mouse && this.mouse.x >= 0 && this.mouse.x <= plotW && this.mouse.y >= 0 && this.mouse.y <= plotH) {
      const hoverPrice = priceOfY(this.mouse.y);
      const hoverTs = tsOfX(this.mouse.x);
      const hoverTimeStr = roTimeFmt.format(new Date(hoverTs));

      // Right axis hover price pill
      ctx.fillStyle = '#253147';
      ctx.fillRect(plotW + 2, Math.max(0, Math.min(plotH - 16, this.mouse.y - 8)), rightAxisW - 4, 16);
      ctx.fillStyle = '#ffffff';
      ctx.font = 'bold 10px Consolas, monospace';
      ctx.textAlign = 'left';
      ctx.fillText(hoverPrice.toFixed(this.decimals), plotW + 5, Math.max(11, Math.min(plotH - 4, this.mouse.y + 3)));

      // Find nearest column & level liquidity at hover price
      let nearestCol = visibleCols[0];
      let bestTd = Infinity;
      for (const c of visibleCols) {
        const td = Math.abs(c.ts - hoverTs);
        if (td < bestTd) {
          bestTd = td;
          nearestCol = c;
        }
      }

      let foundSide = null;
      let foundUsd = 0;
      let foundPrice = hoverPrice;
      let bestPd = activeStep * 1.4;
      for (const [p, usd] of nearestCol.asks) {
        const pd = Math.abs(p - hoverPrice);
        if (pd < bestPd) {
          bestPd = pd;
          foundSide = 'ASK';
          foundUsd = usd;
          foundPrice = p;
        }
      }
      for (const [p, usd] of nearestCol.bids) {
        const pd = Math.abs(p - hoverPrice);
        if (pd < bestPd) {
          bestPd = pd;
          foundSide = 'BID';
          foundUsd = usd;
          foundPrice = p;
        }
      }

      let html = `<div style="color:#94a3b8">${hoverTimeStr} RO · Preț <b style="color:#fde047">${hoverPrice.toFixed(this.decimals)}</b></div>`;
      html += `<div>Mid la acel moment: <b>${nearestCol.mid.toFixed(this.decimals)}</b></div>`;
      if (foundSide && foundUsd > 0) {
        const clr = foundSide === 'BID' ? '#00e5a0' : '#ff3b6b';
        html += `<div>Lichiditate <b style="color:${clr}">${foundSide}</b> @ ${foundPrice.toFixed(this.decimals)}: <b>${fmtUsdShort(foundUsd)}</b></div>`;
      } else {
        html += `<div style="color:#64748b">Fără zid semnificativ la acest nivel</div>`;
      }

      if (hoveredMarker) {
        const mClr = hoveredMarker.type === 'SPOOF' ? '#a78bfa' : '#38bdf8';
        html += `<div style="margin-top:5px;padding-top:5px;border-top:1px solid #2f3c55;">
          <b style="color:${mClr}">${hoveredMarker.type}</b> (${hoveredMarker.timeRO})<br/>
          ${hoveredMarker.detail}
        </div>`;
      }

      this.tooltipEl.innerHTML = html;
      this.tooltipEl.classList.remove('hidden');
      const tipX = Math.min(window.innerWidth - 295, this.mouse.clientX + 14);
      const tipY = Math.min(window.innerHeight - 120, this.mouse.clientY + 14);
      this.tooltipEl.style.left = `${tipX}px`;
      this.tooltipEl.style.top = `${tipY}px`;
    } else {
      this.tooltipEl.classList.add('hidden');
    }
  }
}

window.LiquidityHeatmap = LiquidityHeatmap;
