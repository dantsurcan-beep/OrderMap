'use strict';

const EventEmitter = require('events');
const WebSocket = require('ws');
const { SYMBOLS } = require('../config');

const OKX_REST = 'https://www.okx.com';
const OKX_WS = 'wss://ws.okx.com:8443/ws/v5/public';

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

class OkxConnector extends EventEmitter {
  constructor() {
    super();
    this.exchangeId = 'OKX';
    this.symbolId = 'BTC';
    this.cfg = SYMBOLS.BTC.exchanges.OKX;

    this.instrumentsMap = new Map(); // instId -> { ctVal, ctValCcy, tickSz, lotSz }
    this.instrumentsLoaded = false;
    this.ctVal = this.cfg.fallbackCtVal;

    this.bids = new Map();
    this.asks = new Map();

    this.ws = null;
    this._gen = 0;
    this.synced = false;
    this._lastSeqId = -1;

    this.status = 'disconnected';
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

  async loadInstruments() {
    try {
      const json = await fetchJson(`${OKX_REST}/api/v5/public/instruments?instType=SWAP`, 10000);
      if (json && json.code === '0' && Array.isArray(json.data)) {
        for (const item of json.data) {
          const ctVal = parseFloat(item.ctVal);
          if (item.instId && Number.isFinite(ctVal) && ctVal > 0) {
            this.instrumentsMap.set(item.instId, {
              ctVal,
              ctValCcy: item.ctValCcy || '',
              tickSz: parseFloat(item.tickSz) || 0,
              lotSz: parseFloat(item.lotSz) || 0
            });
          }
        }
        this.instrumentsLoaded = true;
        this._refreshActiveCtVal();
      }
    } catch (err) {
      this.lastError = `OKX instruments: ${err.message}`;
    }
  }

  _refreshActiveCtVal() {
    const info = this.instrumentsMap.get(this.cfg.instId);
    this.ctVal = info ? info.ctVal : this.cfg.fallbackCtVal;
  }

  async start(symbolId) {
    this._stopped = false;
    await this.loadInstruments();
    this.switchSymbol(symbolId);
  }

  switchSymbol(symbolId) {
    if (!SYMBOLS[symbolId]) return;
    this._gen += 1;
    this.symbolId = symbolId;
    this.cfg = SYMBOLS[symbolId].exchanges.OKX;
    this._refreshActiveCtVal();
    if (!this.instrumentsLoaded) {
      this.loadInstruments().catch(() => {});
    }
    this._attempt = 0;
    this._cleanupTimers();
    this._closeSocket();
    this._resetBook();
    this._setStatus('connecting');
    this._connect(this._gen);
    this._startStatsPolling(this._gen);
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
      ctVal: this.ctVal,
      instrumentsLoaded: this.instrumentsLoaded,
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
    this.synced = false;
    this._lastSeqId = -1;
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

  _connect(gen) {
    if (this._stopped || gen !== this._gen) return;
    this._setStatus('connecting');
    const ws = new WebSocket(OKX_WS, { handshakeTimeout: 10000 });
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
      this._subscribeAll();
      this._startHeartbeat(gen);
    });

    ws.on('message', (raw) => {
      if (gen !== this._gen) return;
      this._lastMessageAt = Date.now();
      const str = raw.toString();
      if (str === 'pong') {
        if (this._pingSentAt > 0) {
          this.latencyMs = Math.max(1, Date.now() - this._pingSentAt);
          this._pingSentAt = 0;
        }
        return;
      }

      let msg;
      try {
        msg = JSON.parse(str);
      } catch {
        return;
      }

      if (msg.event === 'error') {
        this.lastError = msg.msg || 'OKX WS error';
        return;
      }
      if (!msg.arg || !Array.isArray(msg.data)) return;

      const channel = msg.arg.channel;
      if (channel === 'books') {
        this._onBookMessage(msg, gen);
      } else if (channel === 'trades') {
        this._onTradesMessage(msg.data);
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

  _subscribeAll() {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    const instId = this.cfg.instId;
    this.ws.send(
      JSON.stringify({
        op: 'subscribe',
        args: [
          { channel: 'books', instId },
          { channel: 'trades', instId }
        ]
      })
    );
  }

  _resyncBook(gen) {
    if (this._stopped || gen !== this._gen) return;
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    this.resyncCount += 1;
    this._resetBook();
    this._setStatus('syncing');
    const instId = this.cfg.instId;
    try {
      this.ws.send(
        JSON.stringify({
          op: 'unsubscribe',
          args: [{ channel: 'books', instId }]
        })
      );
      setTimeout(() => {
        if (gen !== this._gen || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
        this.ws.send(
          JSON.stringify({
            op: 'subscribe',
            args: [{ channel: 'books', instId }]
          })
        );
      }, 250);
    } catch {
      // ignore
    }
  }

  _startHeartbeat(gen) {
    this._cleanupHeartbeat();
    setTimeout(() => {
      if (gen !== this._gen || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      this._pingSentAt = Date.now();
      try {
        this.ws.send('ping');
      } catch {
        // ignore
      }
    }, 600);

    this._pingTimer = setInterval(() => {
      if (gen !== this._gen || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      this._pingSentAt = Date.now();
      try {
        this.ws.send('ping');
      } catch {
        // ignore
      }
    }, 18000);

    this._staleTimer = setInterval(() => {
      if (gen !== this._gen || !this.ws) return;
      if (Date.now() - this._lastMessageAt > 30000) {
        this.lastError = 'OKX conexiune inactivă (timeout 30s)';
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

  _onBookMessage(msg, gen) {
    const action = msg.action;
    const item = msg.data[0];
    if (!item) return;

    const seqId = Number(item.seqId);
    const prevSeqId = Number(item.prevSeqId);

    if (action === 'snapshot') {
      this.bids.clear();
      this.asks.clear();
      this._applyLevels(this.bids, item.bids);
      this._applyLevels(this.asks, item.asks);
      this._lastSeqId = seqId;
      this.synced = true;
      this._setStatus('connected');
      this.emit('book', this.exchangeId);
      return;
    }

    if (action === 'update') {
      if (!this.synced) return;

      // OKX heartbeat update (no book change)
      if (prevSeqId === seqId && seqId === this._lastSeqId) {
        return;
      }

      if (seqId <= this._lastSeqId) {
        return;
      }

      if (prevSeqId !== this._lastSeqId) {
        // Sequence gap -> resync book channel cleanly
        this._resyncBook(gen);
        return;
      }

      this._applyLevels(this.bids, item.bids);
      this._applyLevels(this.asks, item.asks);
      this._lastSeqId = seqId;
      this.emit('book', this.exchangeId);
    }
  }

  _applyLevels(map, levels) {
    if (!Array.isArray(levels)) return;
    for (const lvl of levels) {
      const price = Number(parseFloat(lvl[0]).toFixed(10));
      const contracts = parseFloat(lvl[1]);
      if (!Number.isFinite(price) || price <= 0) continue;
      if (!Number.isFinite(contracts) || contracts <= 0) {
        map.delete(price);
      } else {
        map.set(price, contracts * this.ctVal);
      }
    }
  }

  _onTradesMessage(trades) {
    for (const t of trades) {
      const price = Number(parseFloat(t.px).toFixed(10));
      const contracts = parseFloat(t.sz);
      if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(contracts) || contracts <= 0) {
        continue;
      }
      const qty = contracts * this.ctVal;
      const side = t.side === 'buy' ? 'buy' : 'sell';
      this.emit('trade', {
        exchange: this.exchangeId,
        marketType: 'futures',
        price,
        qty,
        usd: price * qty,
        side,
        ts: Number(t.ts) || Date.now()
      });
    }
  }

  _startStatsPolling(gen) {
    if (this._statsTimer) clearInterval(this._statsTimer);
    const poll = async () => {
      if (this._stopped || gen !== this._gen) return;
      try {
        const instId = this.cfg.instId;
        const [frJson, oiJson] = await Promise.all([
          fetchJson(`${OKX_REST}/api/v5/public/funding-rate?instId=${instId}`, 8000),
          fetchJson(`${OKX_REST}/api/v5/public/open-interest?instType=SWAP&instId=${instId}`, 8000)
        ]);
        if (this._stopped || gen !== this._gen) return;

        const frData = frJson && frJson.code === '0' && frJson.data ? frJson.data[0] : null;
        const oiData = oiJson && oiJson.code === '0' && oiJson.data ? oiJson.data[0] : null;

        const fundingRate = frData ? parseFloat(frData.fundingRate) : null;
        const nextFundingRate = frData ? parseFloat(frData.nextFundingRate) : null;
        const nextFundingTime = frData ? Number(frData.nextFundingTime) || null : null;

        let oiCoins = 0;
        let oiUsd = 0;
        if (oiData) {
          const parsedCcy = parseFloat(oiData.oiCcy);
          const parsedContracts = parseFloat(oiData.oi);
          oiCoins = Number.isFinite(parsedCcy) && parsedCcy > 0 ? parsedCcy : (parsedContracts || 0) * this.ctVal;
          const parsedUsd = parseFloat(oiData.oiUsd);
          if (Number.isFinite(parsedUsd) && parsedUsd > 0) {
            oiUsd = parsedUsd;
          } else {
            const refPrice = this.getBestBidAsk()?.mid ?? 0;
            oiUsd = refPrice > 0 ? oiCoins * refPrice : 0;
          }
        }

        this.emit('stats', {
          exchange: this.exchangeId,
          fundingRate: Number.isFinite(fundingRate) ? fundingRate : null,
          nextFundingRate: Number.isFinite(nextFundingRate) ? nextFundingRate : null,
          nextFundingTime,
          openInterestCoins: oiCoins,
          openInterestUsd: oiUsd,
          ts: Date.now()
        });
      } catch (err) {
        this.lastError = `OKX stats poll: ${err.message}`;
      }
    };

    poll();
    this._statsTimer = setInterval(poll, 20000);
  }
}

module.exports = { OkxConnector };
