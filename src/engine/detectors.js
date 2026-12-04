'use strict';

const EventEmitter = require('events');
const { formatBucharestTime, formatBucharestDateTime, formatPrice, roundToStep } = require('../config');

const MAX_ALERTS = 250;
const MAX_MARKERS = 250;
const WALL_HISTORY_MS = 12000;
const SPOOF_LOOKBACK_MS = 5000;
const SPOOF_COOLDOWN_MS = 15000;
const ABSORPTION_WINDOW_MS = 20000;
const ABSORPTION_COOLDOWN_MS = 20000;

function formatCompactUsd(val) {
  const abs = Math.abs(val);
  if (abs >= 1e6) return `$${(val / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `$${(val / 1e3).toFixed(1)}k`;
  return `$${Math.round(val)}`;
}

class MicrostructureDetector extends EventEmitter {
  constructor() {
    super();
    this.wallStates = new Map(); // key: `${side}:${price}`
    this.tradeBuckets = new Map(); // key: `${side}:${price}` -> { trades: [], anchor: null, lastAlertAt: 0 }
    this.alerts = [];
    this.markers = [];
    this._seq = 1;
    this._lastCleanup = 0;
  }

  resetForSymbol() {
    this.wallStates.clear();
    this.tradeBuckets.clear();
    this.markers = [];
  }

  clearAlerts() {
    this.alerts = [];
  }

  getAlerts() {
    return this.alerts;
  }

  getMarkers(sinceTs = 0) {
    if (!sinceTs) return this.markers;
    return this.markers.filter((m) => m.ts >= sinceTs);
  }

  recordTrade(trade, step) {
    if (!trade || !Number.isFinite(trade.price) || !Number.isFinite(trade.usd) || step <= 0) return;
    // Aggressive buy lifts asks; aggressive sell hits bids
    const bookSide = trade.side === 'buy' ? 'ask' : 'bid';
    const bucketPrice = roundToStep(trade.price, step, bookSide === 'ask' ? 'ceil' : 'floor');
    const key = `${bookSide}:${bucketPrice}`;
    const now = trade.ts || Date.now();

    let rec = this.tradeBuckets.get(key);
    if (!rec) {
      rec = {
        side: bookSide,
        price: bucketPrice,
        trades: [],
        anchor: null,
        lastAlertAt: 0
      };
      this.tradeBuckets.set(key, rec);
    }

    rec.trades.push({ ts: now, usd: trade.usd, exchange: trade.exchange });

    // Anchor resting liquidity when aggressive hitting begins
    if (!rec.anchor || now - rec.anchor.lastTradeTs > 12000) {
      const wallState = this.wallStates.get(key);
      const visibleUsd = wallState ? Math.max(wallState.currentUsd, wallState.peak5sUsd) : 0;
      rec.anchor = {
        startTs: now,
        lastTradeTs: now,
        initialRestingUsd: visibleUsd
      };
    } else {
      rec.anchor.lastTradeTs = now;
    }
  }

  recordWhaleAlert(whale, symbolCfg) {
    const now = whale.ts || Date.now();
    const alert = {
      id: `wh_${now}_${this._seq++}`,
      type: 'WHALE',
      symbol: symbolCfg.id,
      side: whale.side,
      price: whale.price,
      formattedPrice: formatPrice(whale.price, symbolCfg.decimals),
      exchange: whale.exchange,
      usd: Math.round(whale.usd),
      tier: whale.tier,
      detail: `${whale.side === 'buy' ? 'Cumpărare' : 'Vânzare'} agresivă ${formatCompactUsd(whale.usd)} (${whale.count} exec.)`,
      ts: now,
      timeRO: formatBucharestTime(now, true),
      dateTimeRO: formatBucharestDateTime(now)
    };
    this._pushAlert(alert);
    return alert;
  }

  _sumRecentTradedUsd(side, bucketPrice, step, now, windowMs) {
    const cutoff = now - windowMs;
    const candidates = [
      roundToStep(bucketPrice - step, step, side === 'ask' ? 'ceil' : 'floor'),
      bucketPrice,
      roundToStep(bucketPrice + step, step, side === 'ask' ? 'ceil' : 'floor')
    ];
    let total = 0;
    const seen = new Set();
    for (const p of candidates) {
      const key = `${side}:${p}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const rec = this.tradeBuckets.get(key);
      if (!rec) continue;
      for (let i = rec.trades.length - 1; i >= 0; i--) {
        if (rec.trades[i].ts < cutoff) break;
        total += rec.trades[i].usd;
      }
    }
    return total;
  }

  evaluateLadder({ asks, bids, midPrice, step, symbolCfg, settings, now = Date.now() }) {
    if (!Number.isFinite(midPrice) || midPrice <= 0) return;

    const wallUsdThreshold = Number(settings.wallUsd) || symbolCfg.defaultWallUsd;
    const wallMultiplier = Number(settings.wallMultiplier) || 3.5;
    const spoofDistancePct = Number(settings.spoofDistancePct) || 0.15;
    const spoofDropPct = Number(settings.spoofDropPct) || 70;
    const spoofMaxTradedPct = Number(settings.spoofMaxTradedPct) || 25;
    const absorptionMultiplier = Number(settings.absorptionMultiplier) || 2.5;
    const minAbsorptionUsd = Number(settings.minAbsorptionUsd) || symbolCfg.minAbsorptionUsd;
    const visibilityFloor = Math.max(250, wallUsdThreshold * 0.02);

    const avgAsk20 = this._computeNearestAvg(asks, 20);
    const avgBid20 = this._computeNearestAvg(bids, 20);

    const activeKeys = new Set();

    const processSide = (levels, side, avg20) => {
      for (const lvl of levels) {
        const key = `${side}:${lvl.price}`;
        activeKeys.add(key);
        const st = this._updateWallState(key, side, lvl.price, lvl.usd, visibilityFloor, now);

        const isMajor =
          lvl.usd >= wallUsdThreshold ||
          (avg20 > 0 && lvl.usd >= avg20 * wallMultiplier && lvl.usd >= wallUsdThreshold * 0.25);

        lvl.isMajorWall = isMajor;
        lvl.ageSec = st.firstSeen > 0 ? Math.max(0, Math.floor((now - st.firstSeen) / 1000)) : 0;
        lvl.deltaUsd = Math.round(st.deltaUsd);

        this._checkSpoof(st, lvl.usd, avg20, midPrice, step, symbolCfg, {
          wallUsdThreshold,
          wallMultiplier,
          spoofDistancePct,
          spoofDropPct,
          spoofMaxTradedPct
        }, now);
      }
    };

    processSide(asks, 'ask', avgAsk20);
    processSide(bids, 'bid', avgBid20);

    // Also check previously tracked walls that completely vanished (dropped to 0)
    for (const [key, st] of this.wallStates.entries()) {
      if (activeKeys.has(key)) continue;
      const avg20 = st.side === 'ask' ? avgAsk20 : avgBid20;
      this._checkSpoof(st, 0, avg20, midPrice, step, symbolCfg, {
        wallUsdThreshold,
        wallMultiplier,
        spoofDistancePct,
        spoofDropPct,
        spoofMaxTradedPct
      }, now);
      this._updateWallState(key, st.side, st.price, 0, visibilityFloor, now);
    }

    // Check Absorption / Iceberg across active trade buckets
    this._checkAbsorption(midPrice, step, symbolCfg, {
      absorptionMultiplier,
      minAbsorptionUsd,
      wallUsdThreshold
    }, now);

    // Periodic pruning to maintain constant RAM 24/7
    if (now - this._lastCleanup > 5000) {
      this._cleanup(now);
      this._lastCleanup = now;
    }
  }

  _computeNearestAvg(levels, count) {
    if (!levels || levels.length === 0) return 0;
    const n = Math.min(count, levels.length);
    let sum = 0;
    for (let i = 0; i < n; i++) {
      sum += levels[i].usd;
    }
    return sum / n;
  }

  _updateWallState(key, side, price, currentUsd, visibilityFloor, now) {
    let st = this.wallStates.get(key);
    if (!st) {
      st = {
        side,
        price,
        firstSeen: currentUsd >= visibilityFloor ? now : 0,
        zeroSince: currentUsd >= visibilityFloor ? 0 : now,
        currentUsd,
        peak5sUsd: currentUsd,
        deltaUsd: 0,
        samples: [{ ts: now, usd: currentUsd }],
        lastSpoofAlertAt: 0,
        lastSeenAt: now
      };
      this.wallStates.set(key, st);
      return st;
    }

    st.lastSeenAt = now;
    st.currentUsd = currentUsd;

    if (currentUsd >= visibilityFloor) {
      if (st.firstSeen === 0 || (st.zeroSince > 0 && now - st.zeroSince > 2500)) {
        st.firstSeen = now;
      }
      st.zeroSince = 0;
    } else if (st.zeroSince === 0) {
      st.zeroSince = now;
    }

    st.samples.push({ ts: now, usd: currentUsd });
    const historyCutoff = now - WALL_HISTORY_MS;
    while (st.samples.length > 1 && st.samples[0].ts < historyCutoff) {
      st.samples.shift();
    }

    const oldest = st.samples[0];
    st.deltaUsd = oldest ? currentUsd - oldest.usd : 0;

    // Peak in last 5s
    const spoofCutoff = now - SPOOF_LOOKBACK_MS;
    let peak = currentUsd;
    for (let i = st.samples.length - 1; i >= 0; i--) {
      if (st.samples[i].ts < spoofCutoff) break;
      if (st.samples[i].usd > peak) peak = st.samples[i].usd;
    }
    st.peak5sUsd = peak;

    return st;
  }

  _checkSpoof(st, currentUsd, avg20, midPrice, step, symbolCfg, params, now) {
    if (now - st.lastSpoofAlertAt < SPOOF_COOLDOWN_MS) return;
    const peak = st.peak5sUsd;
    if (peak <= 0) return;

    const wasMajor =
      peak >= params.wallUsdThreshold ||
      (avg20 > 0 && peak >= avg20 * params.wallMultiplier && peak >= params.wallUsdThreshold * 0.25);
    if (!wasMajor) return;

    const distPct = (Math.abs(st.price - midPrice) / midPrice) * 100;
    if (distPct > params.spoofDistancePct) return;

    const pulledUsd = peak - currentUsd;
    const dropPct = (pulledUsd / peak) * 100;
    if (dropPct < params.spoofDropPct) return;

    const tradedUsd = this._sumRecentTradedUsd(st.side, st.price, step, now, 6000);
    const tradedPct = pulledUsd > 0 ? (tradedUsd / pulledUsd) * 100 : 100;

    if (tradedPct <= params.spoofMaxTradedPct) {
      st.lastSpoofAlertAt = now;
      st.peak5sUsd = currentUsd;
      st.samples = [{ ts: now, usd: currentUsd }];

      const sideLabel = st.side === 'ask' ? 'Ask' : 'Bid';
      const alert = {
        id: `sp_${now}_${this._seq++}`,
        type: 'SPOOF',
        symbol: symbolCfg.id,
        side: st.side,
        price: st.price,
        formattedPrice: formatPrice(st.price, symbolCfg.decimals),
        exchange: 'AGREGAT',
        usd: Math.round(pulledUsd),
        detail: `Zid ${sideLabel} retras ${Math.round(dropPct)}% (${formatCompactUsd(peak)} → ${formatCompactUsd(currentUsd)}), executat doar ${formatCompactUsd(tradedUsd)} (${tradedPct.toFixed(0)}%)`,
        ts: now,
        timeRO: formatBucharestTime(now, true),
        dateTimeRO: formatBucharestDateTime(now)
      };

      this._pushAlert(alert);
      this._pushMarker(alert);
    }
  }

  _checkAbsorption(midPrice, step, symbolCfg, params, now) {
    const cutoff = now - ABSORPTION_WINDOW_MS;

    for (const rec of this.tradeBuckets.values()) {
      while (rec.trades.length > 0 && rec.trades[0].ts < cutoff) {
        rec.trades.shift();
      }
      if (rec.trades.length === 0 || !rec.anchor) continue;
      if (now - rec.lastAlertAt < ABSORPTION_COOLDOWN_MS) continue;

      let aggUsd = 0;
      for (const t of rec.trades) aggUsd += t.usd;

      if (aggUsd < params.minAbsorptionUsd) continue;

      // Ensure resting baseline is realistic (either visible book when hit started or floor)
      const baselineUsd = Math.max(
        rec.anchor.initialRestingUsd || 0,
        params.minAbsorptionUsd * 0.25
      );
      const ratio = aggUsd / baselineUsd;
      if (ratio < params.absorptionMultiplier) continue;

      // Price must NOT have broken through this level
      const heldLevel =
        rec.side === 'ask'
          ? midPrice <= rec.price + step * 0.35
          : midPrice >= rec.price - step * 0.35;

      if (!heldLevel) continue;

      rec.lastAlertAt = now;
      rec.trades = [];
      rec.anchor = null;

      const defender = rec.side === 'ask' ? 'Vânzători (Ask Iceberg)' : 'Cumpărători (Bid Iceberg)';
      const alert = {
        id: `ab_${now}_${this._seq++}`,
        type: 'ABSORBȚIE',
        symbol: symbolCfg.id,
        side: rec.side,
        price: rec.price,
        formattedPrice: formatPrice(rec.price, symbolCfg.decimals),
        exchange: 'AGREGAT',
        usd: Math.round(aggUsd),
        ratio: Number(ratio.toFixed(1)),
        detail: `${defender}: absorbit ${formatCompactUsd(aggUsd)} (${ratio.toFixed(1)}x vs. ${formatCompactUsd(baselineUsd)} vizibil)`,
        ts: now,
        timeRO: formatBucharestTime(now, true),
        dateTimeRO: formatBucharestDateTime(now)
      };

      this._pushAlert(alert);
      this._pushMarker(alert);
    }
  }

  _pushAlert(alert) {
    this.alerts.unshift(alert);
    if (this.alerts.length > MAX_ALERTS) {
      this.alerts.length = MAX_ALERTS;
    }
    this.emit('alert', alert);
  }

  _pushMarker(alert) {
    const marker = {
      id: alert.id,
      type: alert.type,
      side: alert.side,
      price: alert.price,
      formattedPrice: alert.formattedPrice,
      usd: alert.usd,
      detail: alert.detail,
      ts: alert.ts,
      timeRO: alert.timeRO
    };
    this.markers.push(marker);
    if (this.markers.length > MAX_MARKERS) {
      this.markers.shift();
    }
    this.emit('marker', marker);
  }

  _cleanup(now) {
    for (const [key, st] of this.wallStates.entries()) {
      if (st.currentUsd === 0 && st.zeroSince > 0 && now - st.zeroSince > 20000) {
        this.wallStates.delete(key);
      }
    }
    for (const [key, rec] of this.tradeBuckets.entries()) {
      if (rec.trades.length === 0 && (!rec.anchor || now - rec.anchor.lastTradeTs > 30000)) {
        this.tradeBuckets.delete(key);
      }
    }
    const markerCutoff = now - 35 * 60 * 1000;
    while (this.markers.length > 0 && this.markers[0].ts < markerCutoff) {
      this.markers.shift();
    }
  }
}

module.exports = { MicrostructureDetector };
