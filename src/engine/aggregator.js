'use strict';

const EventEmitter = require('events');
const { SYMBOLS, formatBucharestTime, roundToStep } = require('../config');
const { BinanceConnector } = require('../exchanges/binance');
const { OkxConnector } = require('../exchanges/okx');
const { MicrostructureDetector } = require('./detectors');

const BROADCAST_INTERVAL_MS = 150;
const TAPE_WINDOW_MS = 200;
const HEATMAP_INTERVAL_MS = 1000;
const MAX_HEATMAP_COLS = 1800; // 30 min @ 1Hz
const MAX_CVD_SECONDS = 920; // > 15 min @ 1Hz
const MAX_RECENT_WHALES = 120;

class OrderMapEngine extends EventEmitter {
  constructor(storage) {
    super();
    this.storage = storage;
    const state = this.storage.getState();

    this.symbolId = state.ui.symbol || 'BTC';
    this.sourceFilter = state.ui.source || 'ALL';

    this.connectors = {
      'BN-F': new BinanceConnector('futures'),
      'BN-S': new BinanceConnector('spot'),
      OKX: new OkxConnector()
    };

    this.detector = new MicrostructureDetector();

    // Tape aggregation window (200ms)
    this._tapePending = new Map(); // key: `${exchange}:${side}`
    this._tapeSeq = 1;
    this.recentWhales = [];

    // CVD ring buffer (per second buckets)
    this._cvdBuckets = new Map(); // secTimestamp -> { spotBuy, spotSell, futBuy, futSell }

    // Heatmap ring buffer (1 col / sec, max 30 min)
    this.heatmapCols = [];

    // Exchange stats (Funding & OI)
    this.exchangeStats = {
      'BN-F': null,
      OKX: null
    };
    this._lastTotalOiUsd = null;
    this._oiDirection = 'flat';
    this._oiDeltaUsd = 0;

    // Last computed snapshot for immediate send to newly connected WS clients
    this.lastSnapshot = null;

    this._broadcastTimer = null;
    this._tapeTimer = null;
    this._heatmapTimer = null;

    this._wireEvents();
  }

  _wireEvents() {
    for (const conn of Object.values(this.connectors)) {
      conn.on('trade', (trade) => this._onRawTrade(trade));
      conn.on('stats', (stats) => this._onExchangeStats(stats));
    }

    this.detector.on('alert', (alert) => {
      this.emit('alert', alert);
    });
    this.detector.on('marker', (marker) => {
      this.emit('marker', marker);
    });
  }

  async start() {
    await this.connectors.OKX.loadInstruments();
    this.connectors['BN-F'].start(this.symbolId);
    this.connectors['BN-S'].start(this.symbolId);
    this.connectors.OKX.switchSymbol(this.symbolId);

    this._tapeTimer = setInterval(() => this._flushTape(), TAPE_WINDOW_MS);
    this._broadcastTimer = setInterval(() => this._tickBroadcast(), BROADCAST_INTERVAL_MS);
    this._heatmapTimer = setInterval(() => this._captureHeatmapColumn(), HEATMAP_INTERVAL_MS);
  }

  stop() {
    if (this._tapeTimer) clearInterval(this._tapeTimer);
    if (this._broadcastTimer) clearInterval(this._broadcastTimer);
    if (this._heatmapTimer) clearInterval(this._heatmapTimer);
    for (const conn of Object.values(this.connectors)) {
      conn.stop();
    }
  }

  switchSymbol(symbolId) {
    if (!SYMBOLS[symbolId] || symbolId === this.symbolId) return;
    this.symbolId = symbolId;
    this.storage.updateUI({ symbol: symbolId });

    this._tapePending.clear();
    this.recentWhales = [];
    this._cvdBuckets.clear();
    this.heatmapCols = [];
    this.exchangeStats = { 'BN-F': null, OKX: null };
    this._lastTotalOiUsd = null;
    this._oiDirection = 'flat';
    this._oiDeltaUsd = 0;
    this.lastSnapshot = null;
    this.detector.resetForSymbol();

    for (const conn of Object.values(this.connectors)) {
      conn.switchSymbol(symbolId);
    }

    this.emit('symbol_changed', this.getInitialPayload());
  }

  setSourceFilter(source) {
    if (!['ALL', 'BN-F', 'BN-S', 'OKX'].includes(source)) return;
    this.sourceFilter = source;
    this.storage.updateUI({ source });
    this._tickBroadcast();
  }

  setStep(step) {
    const symCfg = SYMBOLS[this.symbolId];
    const numStep = Number(step);
    if (!Number.isFinite(numStep) || numStep <= 0) return;
    this.storage.updateSymbolSettings(this.symbolId, { step: numStep });
    this.detector.resetForSymbol();
    this._tickBroadcast();
  }

  getActiveStep() {
    const state = this.storage.getState();
    const symSettings = state.symbolSettings[this.symbolId];
    return (symSettings && symSettings.step) || SYMBOLS[this.symbolId].defaultStep;
  }

  getActiveSettings() {
    return this.storage.getState().symbolSettings[this.symbolId];
  }

  getHealth() {
    const bnfBest = this.connectors['BN-F'].getBestBidAsk();
    const bnsBest = this.connectors['BN-S'].getBestBidAsk();
    const okxBest = this.connectors.OKX.getBestBidAsk();

    return {
      ok: true,
      pid: process.pid,
      uptimeSec: Math.floor(process.uptime()),
      symbol: this.symbolId,
      source: this.sourceFilter,
      exchanges: {
        'BN-F': { ...this.connectors['BN-F'].getHealth(), mid: bnfBest ? bnfBest.mid : null },
        'BN-S': { ...this.connectors['BN-S'].getHealth(), mid: bnsBest ? bnsBest.mid : null },
        OKX: { ...this.connectors.OKX.getHealth(), mid: okxBest ? okxBest.mid : null }
      },
      heatmapCols: this.heatmapCols.length,
      alertsCount: this.detector.getAlerts().length
    };
  }

  getInitialPayload() {
    return {
      type: 'init',
      symbol: this.symbolId,
      source: this.sourceFilter,
      symbols: SYMBOLS,
      userState: this.storage.getState(),
      snapshot: this.lastSnapshot,
      whales: this.recentWhales,
      alerts: this.detector.getAlerts(),
      heatmap: {
        cols: this.heatmapCols,
        markers: this.detector.getMarkers()
      }
    };
  }

  _onRawTrade(trade) {
    const now = trade.ts || Date.now();
    const sec = Math.floor(now / 1000);

    // 1. Update CVD buckets (Spot vs Futures)
    let bucket = this._cvdBuckets.get(sec);
    if (!bucket) {
      bucket = { spotBuy: 0, spotSell: 0, futBuy: 0, futSell: 0 };
      this._cvdBuckets.set(sec, bucket);
    }
    if (trade.marketType === 'spot') {
      if (trade.side === 'buy') bucket.spotBuy += trade.usd;
      else bucket.spotSell += trade.usd;
    } else {
      if (trade.side === 'buy') bucket.futBuy += trade.usd;
      else bucket.futSell += trade.usd;
    }

    // 2. Feed microstructure detector
    this.detector.recordTrade(trade, this.getActiveStep());

    // 3. Aggregate into 200ms tape window (same exchange + same direction)
    const key = `${trade.exchange}:${trade.side}`;
    let pending = this._tapePending.get(key);
    if (!pending) {
      pending = {
        exchange: trade.exchange,
        marketType: trade.marketType,
        side: trade.side,
        sumQty: 0,
        sumUsd: 0,
        count: 0,
        lastTs: now
      };
      this._tapePending.set(key, pending);
    }
    pending.sumQty += trade.qty;
    pending.sumUsd += trade.usd;
    pending.count += 1;
    pending.lastTs = now;
  }

  _flushTape() {
    if (this._tapePending.size === 0) return;

    const settings = this.getActiveSettings();
    const tiers = settings.whaleTiersUsd || SYMBOLS[this.symbolId].whaleTiersUsd;
    const symCfg = SYMBOLS[this.symbolId];

    for (const agg of this._tapePending.values()) {
      const usd = agg.sumUsd;
      let tier = 0;
      if (usd >= tiers[3]) tier = 4;
      else if (usd >= tiers[2]) tier = 3;
      else if (usd >= tiers[1]) tier = 2;
      else if (usd >= tiers[0]) tier = 1;

      if (tier >= 1) {
        const vwap = agg.sumQty > 0 ? agg.sumUsd / agg.sumQty : 0;
        const ts = agg.lastTs || Date.now();
        const whale = {
          id: `t_${ts}_${this._tapeSeq++}`,
          symbol: this.symbolId,
          exchange: agg.exchange,
          marketType: agg.marketType,
          side: agg.side,
          price: Number(vwap.toFixed(10)),
          qty: agg.sumQty,
          usd: Math.round(usd),
          count: agg.count,
          tier,
          ts,
          timeRO: formatBucharestTime(ts, true)
        };

        this.recentWhales.unshift(whale);
        if (this.recentWhales.length > MAX_RECENT_WHALES) {
          this.recentWhales.length = MAX_RECENT_WHALES;
        }

        this.emit('whale', whale);

        // Log tier 3 & 4 whales into the alerts journal
        if (tier >= 3) {
          this.detector.recordWhaleAlert(whale, symCfg);
        }
      }
    }

    this._tapePending.clear();
  }

  _onExchangeStats(stats) {
    this.exchangeStats[stats.exchange] = stats;

    const bnfOi = this.exchangeStats['BN-F'] ? this.exchangeStats['BN-F'].openInterestUsd || 0 : 0;
    const okxOi = this.exchangeStats.OKX ? this.exchangeStats.OKX.openInterestUsd || 0 : 0;
    const totalOi = bnfOi + okxOi;

    if (totalOi > 0) {
      if (this._lastTotalOiUsd !== null) {
        const diff = totalOi - this._lastTotalOiUsd;
        this._oiDeltaUsd = diff;
        if (diff > totalOi * 0.00005) this._oiDirection = 'up';
        else if (diff < -totalOi * 0.00005) this._oiDirection = 'down';
      }
      this._lastTotalOiUsd = totalOi;
    }
  }

  _getSelectedExchanges(overrideSource) {
    const src = overrideSource || this.sourceFilter;
    if (src === 'ALL') return ['BN-F', 'BN-S', 'OKX'];
    return [src];
  }

  _computeMidAndSpread(exchangeIds) {
    let bestBid = 0;
    let bestAsk = Infinity;
    let midSum = 0;
    let spreadSum = 0;
    let midCount = 0;

    for (const id of exchangeIds) {
      const conn = this.connectors[id];
      if (!conn || !conn.synced) continue;
      const ba = conn.getBestBidAsk();
      if (!ba) continue;
      if (ba.bestBid > bestBid) bestBid = ba.bestBid;
      if (ba.bestAsk < bestAsk) bestAsk = ba.bestAsk;
      midSum += ba.mid;
      spreadSum += Math.max(0, ba.bestAsk - ba.bestBid);
      midCount += 1;
    }

    if (midCount === 0) return null;
    const mid = midSum / midCount;
    const spreadUsd = spreadSum / midCount;
    const spreadBps = mid > 0 ? (spreadUsd / mid) * 10000 : 0;
    return { bestBid, bestAsk, mid, spreadUsd, spreadBps };
  }

  _buildGroupedBook(exchangeIds, midPrice, step, maxLevels) {
    const rangePct = 0.04; // ±4% around mid
    const minPrice = Math.max(0, midPrice * (1 - rangePct));
    const maxPrice = midPrice * (1 + rangePct);

    const askMap = new Map();
    const bidMap = new Map();

    // OBI accumulators
    let bid05 = 0;
    let ask05 = 0;
    let bid10 = 0;
    let ask10 = 0;
    const pLow05 = midPrice * 0.995;
    const pHigh05 = midPrice * 1.005;
    const pLow10 = midPrice * 0.99;
    const pHigh10 = midPrice * 1.01;

    for (const exId of exchangeIds) {
      const conn = this.connectors[exId];
      if (!conn || !conn.synced) continue;

      for (const [price, qty] of conn.asks.entries()) {
        if (price < midPrice * 0.998 || price > maxPrice) continue;
        const usd = price * qty;
        if (price <= pHigh05) ask05 += usd;
        if (price <= pHigh10) ask10 += usd;

        const bucket = roundToStep(price, step, 'ceil');
        let row = askMap.get(bucket);
        if (!row) {
          row = { price: bucket, qty: 0, usd: 0, byEx: { 'BN-F': 0, 'BN-S': 0, OKX: 0 } };
          askMap.set(bucket, row);
        }
        row.qty += qty;
        row.usd += usd;
        row.byEx[exId] += usd;
      }

      for (const [price, qty] of conn.bids.entries()) {
        if (price > midPrice * 1.002 || price < minPrice) continue;
        const usd = price * qty;
        if (price >= pLow05) bid05 += usd;
        if (price >= pLow10) bid10 += usd;

        const bucket = roundToStep(price, step, 'floor');
        let row = bidMap.get(bucket);
        if (!row) {
          row = { price: bucket, qty: 0, usd: 0, byEx: { 'BN-F': 0, 'BN-S': 0, OKX: 0 } };
          bidMap.set(bucket, row);
        }
        row.qty += qty;
        row.usd += usd;
        row.byEx[exId] += usd;
      }
    }

    // Nearest first: asks ascending, bids descending
    const asks = Array.from(askMap.values())
      .filter((r) => r.price >= roundToStep(midPrice, step, 'floor'))
      .sort((a, b) => a.price - b.price)
      .slice(0, maxLevels);

    const bids = Array.from(bidMap.values())
      .filter((r) => r.price <= roundToStep(midPrice, step, 'ceil'))
      .sort((a, b) => b.price - a.price)
      .slice(0, maxLevels);

    // Add cumulative USD & distance %
    let cumAsk = 0;
    for (const r of asks) {
      cumAsk += r.usd;
      r.cumUsd = Math.round(cumAsk);
      r.usd = Math.round(r.usd);
      r.distPct = Number((((r.price - midPrice) / midPrice) * 100).toFixed(2));
      r.byEx['BN-F'] = Math.round(r.byEx['BN-F']);
      r.byEx['BN-S'] = Math.round(r.byEx['BN-S']);
      r.byEx.OKX = Math.round(r.byEx.OKX);
    }

    let cumBid = 0;
    for (const r of bids) {
      cumBid += r.usd;
      r.cumUsd = Math.round(cumBid);
      r.usd = Math.round(r.usd);
      r.distPct = Number((((r.price - midPrice) / midPrice) * 100).toFixed(2));
      r.byEx['BN-F'] = Math.round(r.byEx['BN-F']);
      r.byEx['BN-S'] = Math.round(r.byEx['BN-S']);
      r.byEx.OKX = Math.round(r.byEx.OKX);
    }

    const obi05 = bid05 + ask05 > 0 ? ((bid05 - ask05) / (bid05 + ask05)) * 100 : 0;
    const obi10 = bid10 + ask10 > 0 ? ((bid10 - ask10) / (bid10 + ask10)) * 100 : 0;

    return {
      asks,
      bids,
      obi: {
        pct05: Number(obi05.toFixed(1)),
        pct10: Number(obi10.toFixed(1)),
        bid05Usd: Math.round(bid05),
        ask05Usd: Math.round(ask05),
        bid10Usd: Math.round(bid10),
        ask10Usd: Math.round(ask10)
      }
    };
  }

  _computeCvd(now) {
    const nowSec = Math.floor(now / 1000);
    const pruneBefore = nowSec - MAX_CVD_SECONDS;

    for (const sec of this._cvdBuckets.keys()) {
      if (sec < pruneBefore) this._cvdBuckets.delete(sec);
    }

    const calcWindow = (seconds) => {
      const cutoff = nowSec - seconds;
      let spot = 0;
      let futures = 0;
      for (const [sec, b] of this._cvdBuckets.entries()) {
        if (sec > cutoff) {
          spot += b.spotBuy - b.spotSell;
          futures += b.futBuy - b.futSell;
        }
      }
      return { spot: Math.round(spot), futures: Math.round(futures) };
    };

    // Build 45-point cumulative sparkline over last 15 min (20s buckets)
    const sparkPoints = 45;
    const bucketSpan = 20;
    const startSec = nowSec - sparkPoints * bucketSpan;
    const sparkSpot = [];
    const sparkFut = [];
    let runSpot = 0;
    let runFut = 0;

    for (let i = 0; i < sparkPoints; i++) {
      const s0 = startSec + i * bucketSpan;
      const s1 = s0 + bucketSpan;
      for (let s = s0; s < s1; s++) {
        const b = this._cvdBuckets.get(s);
        if (b) {
          runSpot += b.spotBuy - b.spotSell;
          runFut += b.futBuy - b.futSell;
        }
      }
      sparkSpot.push(Math.round(runSpot));
      sparkFut.push(Math.round(runFut));
    }

    return {
      m1: calcWindow(60),
      m5: calcWindow(300),
      m15: calcWindow(900),
      sparkSpot,
      sparkFut
    };
  }

  _computeBasis() {
    const bnf = this.connectors['BN-F'].getBestBidAsk();
    const bns = this.connectors['BN-S'].getBestBidAsk();
    if (!bnf || !bns || bns.mid <= 0) return null;
    const diffUsd = bnf.mid - bns.mid;
    const diffPct = (diffUsd / bns.mid) * 100;
    return {
      futuresMid: bnf.mid,
      spotMid: bns.mid,
      diffUsd,
      diffPct: Number(diffPct.toFixed(4))
    };
  }

  _tickBroadcast() {
    const now = Date.now();
    const symCfg = SYMBOLS[this.symbolId];
    const step = this.getActiveStep();
    const settings = this.getActiveSettings();

    // Always evaluate detectors on aggregated book (ALL) for accurate cross-exchange Spoof/Absorption
    const allMidInfo = this._computeMidAndSpread(['BN-F', 'BN-S', 'OKX']);
    let allBook = null;
    if (allMidInfo) {
      allBook = this._buildGroupedBook(['BN-F', 'BN-S', 'OKX'], allMidInfo.mid, step, symCfg.ladderLevels);
      this.detector.evaluateLadder({
        asks: allBook.asks,
        bids: allBook.bids,
        midPrice: allMidInfo.mid,
        step,
        symbolCfg: symCfg,
        settings,
        now
      });
    }

    // Build view book according to selected source
    let viewMidInfo = allMidInfo;
    let viewBook = allBook;
    if (this.sourceFilter !== 'ALL') {
      viewMidInfo = this._computeMidAndSpread([this.sourceFilter]);
      if (viewMidInfo) {
        viewBook = this._buildGroupedBook([this.sourceFilter], viewMidInfo.mid, step, symCfg.ladderLevels);
        // Copy wall age / delta / major flags from aggregated detector where matching
        const avgA = viewBook.asks.length
          ? viewBook.asks.reduce((s, r) => s + r.usd, 0) / viewBook.asks.length
          : 0;
        const avgB = viewBook.bids.length
          ? viewBook.bids.reduce((s, r) => s + r.usd, 0) / viewBook.bids.length
          : 0;
        const wallThr = settings.wallUsd || symCfg.defaultWallUsd;
        const mult = settings.wallMultiplier || 3.5;

        for (const r of viewBook.asks) {
          const st = this.detector.wallStates.get(`ask:${r.price}`);
          r.ageSec = st && st.firstSeen ? Math.max(0, Math.floor((now - st.firstSeen) / 1000)) : 0;
          r.deltaUsd = st ? Math.round(st.deltaUsd) : 0;
          r.isMajorWall = r.usd >= wallThr || (avgA > 0 && r.usd >= avgA * mult && r.usd >= wallThr * 0.25);
        }
        for (const r of viewBook.bids) {
          const st = this.detector.wallStates.get(`bid:${r.price}`);
          r.ageSec = st && st.firstSeen ? Math.max(0, Math.floor((now - st.firstSeen) / 1000)) : 0;
          r.deltaUsd = st ? Math.round(st.deltaUsd) : 0;
          r.isMajorWall = r.usd >= wallThr || (avgB > 0 && r.usd >= avgB * mult && r.usd >= wallThr * 0.25);
        }
      }
    }

    const bnfStats = this.exchangeStats['BN-F'];
    const okxStats = this.exchangeStats.OKX;
    const totalOiUsd =
      (bnfStats ? bnfStats.openInterestUsd || 0 : 0) + (okxStats ? okxStats.openInterestUsd || 0 : 0);

    const snapshot = {
      type: 'snapshot',
      ts: now,
      timeRO: formatBucharestTime(now),
      symbol: this.symbolId,
      source: this.sourceFilter,
      step,
      price: viewMidInfo
        ? {
            mid: viewMidInfo.mid,
            bestBid: viewMidInfo.bestBid,
            bestAsk: viewMidInfo.bestAsk,
            spreadUsd: viewMidInfo.spreadUsd,
            spreadBps: Number(viewMidInfo.spreadBps.toFixed(2))
          }
        : null,
      basis: this._computeBasis(),
      exchanges: {
        'BN-F': this.connectors['BN-F'].getHealth(),
        'BN-S': this.connectors['BN-S'].getHealth(),
        OKX: this.connectors.OKX.getHealth()
      },
      ladder: viewBook ? { asks: viewBook.asks, bids: viewBook.bids } : { asks: [], bids: [] },
      obi: viewBook ? viewBook.obi : null,
      cvd: this._computeCvd(now),
      derivatives: {
        bnfFunding: bnfStats ? bnfStats.fundingRate : null,
        okxFunding: okxStats ? okxStats.fundingRate : null,
        nextFundingTime: (bnfStats && bnfStats.nextFundingTime) || (okxStats && okxStats.nextFundingTime) || null,
        bnfOiUsd: bnfStats ? Math.round(bnfStats.openInterestUsd || 0) : 0,
        okxOiUsd: okxStats ? Math.round(okxStats.openInterestUsd || 0) : 0,
        totalOiUsd: Math.round(totalOiUsd),
        oiDirection: this._oiDirection,
        oiDeltaUsd: Math.round(this._oiDeltaUsd)
      }
    };

    this.lastSnapshot = snapshot;
    this.emit('snapshot', snapshot);
  }

  _captureHeatmapColumn() {
    const midInfo = this._computeMidAndSpread(this._getSelectedExchanges());
    if (!midInfo) return;

    const step = this.getActiveStep();
    const book = this._buildGroupedBook(this._getSelectedExchanges(), midInfo.mid, step, 36);

    const col = {
      ts: Date.now(),
      mid: midInfo.mid,
      step,
      asks: book.asks.map((r) => [r.price, r.usd]),
      bids: book.bids.map((r) => [r.price, r.usd])
    };

    this.heatmapCols.push(col);
    if (this.heatmapCols.length > MAX_HEATMAP_COLS) {
      this.heatmapCols.shift();
    }

    this.emit('heatmap_col', col);
  }
}

module.exports = { OrderMapEngine };
