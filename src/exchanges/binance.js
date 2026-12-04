'use strict';

const EventEmitter = require('events');
const WebSocket = require('ws');
const { SYMBOLS } = require('../config');

async function fetchJson(url, timeoutMs = 8000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'OrderMap/2.0' }
    });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} for ${url}`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

class BinanceConnector extends EventEmitter {
  /**
   * @param {'futures' | 'spot'} mode
   */
  constructor(mode) {
    super();
    this.mode = mode;
    this.exchangeId = mode === 'futures' ? 'BN-F' : 'BN-S';
    this.restBase = mode === 'futures' ? 'https://fapi.binance.com' : 'https://api.binance.com';
    this.wsBase = mode === 'futures' ? 'wss://fstream.binance.com' : 'wss://stream.binance.com:9443';

    this.symbolId = 'BTC';
    this.cfg = SYMBOLS.BTC.exchanges[this.exchangeId];

    this.bids = new Map();
    this.asks = new Map();

    this.ws = null;
    this._gen = 0;
    this._buffer = [];
    this.synced = false;
    this._resyncing = false;
    this._lastUpdateId = 0;
    this._prevU = 0;
    this._firstDiffApplied = false;

    this.status = 'disconnected'; // 'disconnected' | 'connecting' | 'syncing' | 'connected'
    this.latencyMs = null;
    this.resyncCount = 0;
    this.lastError = null;

    this._attempt = 0;
    this._reconnectTimer = null;
    this._pingTimer = null;
    this._staleTimer = null;
    this._statsTimer = null;
    this._pingSentAt = 0;
    this._lastMessageAt = 0;
    this._stopped = false;
  }

  start(symbolId) {
    this._stopped = false;
    this.switchSymbol(symbolId);
  }

  switchSymbol(symbolId) {
    if (!SYMBOLS[symbolId]) return;
    this._gen += 1;
    this.symbolId = symbolId;
    this.cfg = SYMBOLS[symbolId].exchanges[this.exchangeId];
    this._attempt = 0;
    this._cleanupTimers();
    this._closeSocket();
    this._resetBook();
    this._setStatus('connecting');
    this._connect(this._gen);
    if (this.mode === 'futures') {
      this._startStatsPolling(this._gen);
    }
  }

  stop() {
    this._stopped = true;
    this._gen += 1;
    this._cleanupTimers();
    this._closeSocket();
    this._resetBook();
    this._setStatus('disconnected');
  }

  getHealth() {
    return {
      exchange: this.exchangeId,
      status: this.status,
      synced: this.synced,
      latencyMs: this.latencyMs,
      bidLevels: this.bids.size,
      askLevels: this.asks.size,
      resyncCount: this.resyncCount,
      lastError: this.lastError
    };
  }

  getBestBidAsk() {
    let bestBid = 0;
    let bestAsk = Infinity;
    for (const p of this.bids.keys()) {
      if (p > bestBid) bestBid = p;
    }
    for (const p of this.asks.keys()) {
      if (p < bestAsk) bestAsk = p;
    }
    if (bestBid <= 0 || !Number.isFinite(bestAsk)) return null;
    return { bestBid, bestAsk, mid: (bestBid + bestAsk) / 2 };
  }

  _resetBook() {
    this.bids.clear();
    this.asks.clear();
    this._buffer = [];
    this.synced = false;
    this._resyncing = false;
    this._lastUpdateId = 0;
    this._prevU = 0;
    this._firstDiffApplied = false;
  }

  _setStatus(status) {
    if (this.status !== status) {
      this.status = status;
      this.emit('status', this.getHealth());
    }
  }

  _cleanupTimers() {
    if (this._reconnectTimer) {
      clearTimeout(this._reconnectTimer);
      this._reconnectTimer = null;
    }
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
    if (this._staleTimer) {
      clearInterval(this._staleTimer);
      this._staleTimer = null;
    }
    if (this._statsTimer) {
      clearInterval(this._statsTimer);
      this._statsTimer = null;
    }
  }

  _closeSocket() {
    if (this.ws) {
      try {
        this.ws.removeAllListeners();
        this.ws.terminate();
      } catch {
        // ignore
      }
      this.ws = null;
    }
  }

  _normPrice(rawStr) {
    const raw = parseFloat(rawStr);
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return Number((raw / this.cfg.priceDivisor).toFixed(10));
  }

  _normQty(rawStr) {
    const raw = parseFloat(rawStr);
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return raw * this.cfg.qtyMultiplier;
  }

  _connect(gen) {
    if (this._stopped || gen !== this._gen) return;
    const stream = this.cfg.stream;
    const url = `${this.wsBase}/stream?streams=${stream}@depth@100ms/${stream}@aggTrade`;

    this._setStatus('connecting');
    const ws = new WebSocket(url, { handshakeTimeout: 10000 });
    this.ws = ws;

    ws.on('open', () => {
      if (gen !== this._gen) {
        ws.terminate();
        return;
      }
      this._attempt = 0;
      this.lastError = null;
      this._lastMessageAt = Date.now();
      this._setStatus('syncing');
      this._startHeartbeat(gen);
      this._fetchSnapshotAndSync(gen);
    });

    ws.on('pong', () => {
      if (gen !== this._gen) return;
      this._lastMessageAt = Date.now();
      if (this._pingSentAt > 0) {
        this.latencyMs = Math.max(1, Date.now() - this._pingSentAt);
        this._pingSentAt = 0;
      }
    });

    ws.on('ping', (data) => {
      if (gen !== this._gen) return;
      this._lastMessageAt = Date.now();
      try {
        ws.pong(data);
      } catch {
        // ignore
      }
    });

    ws.on('message', (raw) => {
      if (gen !== this._gen) return;
      this._lastMessageAt = Date.now();
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      const data = msg.data || msg;
      if (!data || !data.e) return;

      if (data.e === 'depthUpdate') {
        this._onDepthEvent(data, gen);
      } else if (data.e === 'aggTrade') {
        this._onTradeEvent(data);
      }
    });

    ws.on('error', (err) => {
      if (gen !== this._gen) return;
      this.lastError = err.message;
    });

    ws.on('close', () => {
      if (gen !== this._gen || this._stopped) return;
      this._cleanupHeartbeat();
      this.synced = false;
      this._setStatus('disconnected');
      this._scheduleReconnect(gen);
    });
  }

  _cleanupHeartbeat() {
    if (this._pingTimer) {
      clearInterval(this._pingTimer);
      this._pingTimer = null;
    }
    if (this._staleTimer) {
      clearInterval(this._staleTimer);
      this._staleTimer = null;
    }
  }

  _startHeartbeat(gen) {
    this._cleanupHeartbeat();
    // Immediate ping to measure latency right away
    setTimeout(() => {
      if (gen !== this._gen || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      this._pingSentAt = Date.now();
      try {
        this.ws.ping();
      } catch {
        // ignore
      }
    }, 600);

    this._pingTimer = setInterval(() => {
      if (gen !== this._gen || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      this._pingSentAt = Date.now();
      try {
        this.ws.ping();
      } catch {
        // ignore
      }
    }, 15000);

    this._staleTimer = setInterval(() => {
      if (gen !== this._gen || !this.ws) return;
      if (Date.now() - this._lastMessageAt > 25000) {
        this.lastError = 'Conexiune inactivă (timeout 25s)';
        try {
          this.ws.terminate();
        } catch {
          // ignore
        }
      }
    }, 5000);
  }

  _scheduleReconnect(gen) {
    if (this._stopped || gen !== this._gen) return;
    if (this._reconnectTimer) clearTimeout(this._reconnectTimer);
    const baseDelay = Math.min(30000, 1000 * Math.pow(2, this._attempt));
    const jitter = Math.floor(Math.random() * 400);
    this._attempt += 1;
    this._reconnectTimer = setTimeout(() => {
      this._reconnectTimer = null;
      this._connect(gen);
    }, baseDelay + jitter);
  }

  async _fetchSnapshotAndSync(gen) {
    if (this._stopped || gen !== this._gen || this._resyncing) return;
    this._resyncing = true;
    this.synced = false;
    this._firstDiffApplied = false;
    this._buffer = [];
    this._setStatus('syncing');

    const endpoint =
      this.mode === 'futures'
        ? `${this.restBase}/fapi/v1/depth?symbol=${this.cfg.symbol}&limit=1000`
        : `${this.restBase}/api/v3/depth?symbol=${this.cfg.symbol}&limit=1000`;

    try {
      // Wait briefly so WS starts buffering diffs before snapshot
      await new Promise((r) => setTimeout(r, 250));
      if (gen !== this._gen || this._stopped) return;

      const t0 = Date.now();
      const snapshot = await fetchJson(endpoint, 10000);
      if (gen !== this._gen || this._stopped) return;

      if (this.latencyMs === null) {
        this.latencyMs = Math.max(1, Date.now() - t0);
      }

      if (!snapshot || !snapshot.lastUpdateId || !Array.isArray(snapshot.bids) || !Array.isArray(snapshot.asks)) {
        throw new Error('Snapshot REST invalid');
      }

      this.bids.clear();
      this.asks.clear();
      for (const [pStr, qStr] of snapshot.bids) {
        const p = this._normPrice(pStr);
        const q = this._normQty(qStr);
        if (p > 0 && q > 0) this.bids.set(p, q);
      }
      for (const [pStr, qStr] of snapshot.asks) {
        const p = this._normPrice(pStr);
        const q = this._normQty(qStr);
        if (p > 0 && q > 0) this.asks.set(p, q);
      }

      this._lastUpdateId = Number(snapshot.lastUpdateId);
      this._prevU = this._lastUpdateId;

      // Replay buffered diffs
      const buffered = this._buffer;
      this._buffer = [];
      let staleSnapshot = false;

      for (const ev of buffered) {
        if (this.mode === 'futures') {
          if (ev.u < this._lastUpdateId) continue;
          if (!this._firstDiffApplied) {
            if (ev.U <= this._lastUpdateId && ev.u >= this._lastUpdateId) {
              this._applyDiff(ev);
              this._prevU = ev.u;
              this._firstDiffApplied = true;
            } else if (ev.U > this._lastUpdateId) {
              staleSnapshot = true;
              break;
            }
          } else {
            if (ev.pu === this._prevU) {
              this._applyDiff(ev);
              this._prevU = ev.u;
            } else if (ev.u > this._prevU) {
              staleSnapshot = true;
              break;
            }
          }
        } else {
          // Spot sequence rules
          if (ev.u <= this._lastUpdateId) continue;
          if (!this._firstDiffApplied) {
            if (ev.U <= this._lastUpdateId + 1 && ev.u >= this._lastUpdateId + 1) {
              this._applyDiff(ev);
              this._prevU = ev.u;
              this._firstDiffApplied = true;
            } else if (ev.U > this._lastUpdateId + 1) {
              staleSnapshot = true;
              break;
            }
          } else {
            if (ev.U === this._prevU + 1 || (ev.U <= this._prevU + 1 && ev.u > this._prevU)) {
              this._applyDiff(ev);
              this._prevU = ev.u;
            } else if (ev.U > this._prevU + 1) {
              staleSnapshot = true;
              break;
            }
          }
        }
      }

      if (staleSnapshot) {
        this._resyncing = false;
        this.resyncCount += 1;
        setTimeout(() => this._fetchSnapshotAndSync(gen), 500);
        return;
      }

      this.synced = true;
      this._resyncing = false;
      this._setStatus('connected');
      this.emit('book', this.exchangeId);
    } catch (err) {
      if (gen !== this._gen || this._stopped) return;
      this._resyncing = false;
      this.lastError = err.message;
      this.resyncCount += 1;
      setTimeout(() => this._fetchSnapshotAndSync(gen), 2000);
    }
  }

  _onDepthEvent(ev, gen) {
    if (!this.synced) {
      if (this._buffer.length < 500) {
        this._buffer.push(ev);
      }
      return;
    }

    if (this.mode === 'futures') {
      if (ev.u < this._lastUpdateId) return;
      if (!this._firstDiffApplied) {
        if (ev.U <= this._lastUpdateId && ev.u >= this._lastUpdateId) {
          this._applyDiff(ev);
          this._prevU = ev.u;
          this._firstDiffApplied = true;
          this.emit('book', this.exchangeId);
          return;
        }
        if (ev.pu === this._lastUpdateId) {
          this._applyDiff(ev);
          this._prevU = ev.u;
          this._firstDiffApplied = true;
          this.emit('book', this.exchangeId);
          return;
        }
        // Missed bridge event -> resync
        this.resyncCount += 1;
        this._fetchSnapshotAndSync(gen);
        return;
      }

      if (ev.pu !== this._prevU) {
        if (ev.u <= this._prevU) return;
        this.resyncCount += 1;
        this._fetchSnapshotAndSync(gen);
        return;
      }

      this._applyDiff(ev);
      this._prevU = ev.u;
      this._pruneBookIfNeeded();
      this.emit('book', this.exchangeId);
    } else {
      // Binance Spot
      if (ev.u <= this._lastUpdateId) return;
      if (!this._firstDiffApplied) {
        if (ev.U <= this._lastUpdateId + 1 && ev.u >= this._lastUpdateId + 1) {
          this._applyDiff(ev);
          this._prevU = ev.u;
          this._firstDiffApplied = true;
          this.emit('book', this.exchangeId);
          return;
        }
        this.resyncCount += 1;
        this._fetchSnapshotAndSync(gen);
        return;
      }

      if (ev.u <= this._prevU) return;
      if (ev.U > this._prevU + 1) {
        this.resyncCount += 1;
        this._fetchSnapshotAndSync(gen);
        return;
      }

      this._applyDiff(ev);
      this._prevU = ev.u;
      this._pruneBookIfNeeded();
      this.emit('book', this.exchangeId);
    }
  }

  _applyDiff(ev) {
    if (Array.isArray(ev.b)) {
      for (const [pStr, qStr] of ev.b) {
        const p = this._normPrice(pStr);
        const q = this._normQty(qStr);
        if (p <= 0) continue;
        if (q === 0) this.bids.delete(p);
        else this.bids.set(p, q);
      }
    }
    if (Array.isArray(ev.a)) {
      for (const [pStr, qStr] of ev.a) {
        const p = this._normPrice(pStr);
        const q = this._normQty(qStr);
        if (p <= 0) continue;
        if (q === 0) this.asks.delete(p);
        else this.asks.set(p, q);
      }
    }
  }

  _pruneBookIfNeeded() {
    if (this.bids.size > 2000) {
      const sorted = Array.from(this.bids.keys()).sort((a, b) => b - a);
      for (let i = 1400; i < sorted.length; i++) {
        this.bids.delete(sorted[i]);
      }
    }
    if (this.asks.size > 2000) {
      const sorted = Array.from(this.asks.keys()).sort((a, b) => a - b);
      for (let i = 1400; i < sorted.length; i++) {
        this.asks.delete(sorted[i]);
      }
    }
  }

  _onTradeEvent(ev) {
    const price = this._normPrice(ev.p);
    const qty = this._normQty(ev.q);
    if (price <= 0 || qty <= 0) return;
    // m === true => buyer is maker => aggressive sell
    const side = ev.m ? 'sell' : 'buy';
    this.emit('trade', {
      exchange: this.exchangeId,
      marketType: this.mode,
      price,
      qty,
      usd: price * qty,
      side,
      ts: Number(ev.T || ev.E || Date.now())
    });
  }

  _startStatsPolling(gen) {
    if (this._statsTimer) clearInterval(this._statsTimer);
    const poll = async () => {
      if (this._stopped || gen !== this._gen) return;
      try {
        const sym = this.cfg.symbol;
        const [prem, oi] = await Promise.all([
          fetchJson(`${this.restBase}/fapi/v1/premiumIndex?symbol=${sym}`, 8000),
          fetchJson(`${this.restBase}/fapi/v1/openInterest?symbol=${sym}`, 8000)
        ]);
        if (this._stopped || gen !== this._gen) return;
        const markPrice = this._normPrice(prem.markPrice);
        const indexPrice = this._normPrice(prem.indexPrice);
        const fundingRate = parseFloat(prem.lastFundingRate);
        const nextFundingTime = Number(prem.nextFundingTime) || null;
        const oiCoins = this._normQty(oi.openInterest);
        const refPrice = markPrice || indexPrice || (this.getBestBidAsk()?.mid ?? 0);
        const oiUsd = refPrice > 0 ? oiCoins * refPrice : 0;

        this.emit('stats', {
          exchange: this.exchangeId,
          fundingRate: Number.isFinite(fundingRate) ? fundingRate : null,
          nextFundingTime,
          markPrice: markPrice || null,
          indexPrice: indexPrice || null,
          openInterestCoins: oiCoins || 0,
          openInterestUsd: oiUsd || 0,
          ts: Date.now()
        });
      } catch (err) {
        // Non-fatal transient polling error
        this.lastError = `Stats poll: ${err.message}`;
      }
    };

    poll();
    this._statsTimer = setInterval(poll, 20000);
  }
}

module.exports = { BinanceConnector };
