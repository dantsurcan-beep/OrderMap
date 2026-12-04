'use strict';

const PORT = Number(process.env.ORDERMAP_PORT) || 3840;
const HOST = '127.0.0.1';
const TIMEZONE = 'Europe/Bucharest';

const SYMBOLS = {
  BTC: {
    id: 'BTC',
    label: 'BTC/USDT',
    decimals: 2,
    qtyDecimals: 3,
    defaultStep: 25,
    steps: [5, 10, 25, 50, 100, 250],
    ladderLevels: 22,
    defaultWallUsd: 500000,
    minAbsorptionUsd: 150000,
    whaleTiersUsd: [25000, 75000, 200000, 500000],
    exchanges: {
      'BN-F': { symbol: 'BTCUSDT', stream: 'btcusdt', priceDivisor: 1, qtyMultiplier: 1 },
      'BN-S': { symbol: 'BTCUSDT', stream: 'btcusdt', priceDivisor: 1, qtyMultiplier: 1 },
      OKX: { instId: 'BTC-USDT-SWAP', fallbackCtVal: 0.01 }
    }
  },
  ETH: {
    id: 'ETH',
    label: 'ETH/USDT',
    decimals: 2,
    qtyDecimals: 2,
    defaultStep: 2.5,
    steps: [0.5, 1, 2.5, 5, 10, 25],
    ladderLevels: 22,
    defaultWallUsd: 250000,
    minAbsorptionUsd: 75000,
    whaleTiersUsd: [15000, 50000, 125000, 300000],
    exchanges: {
      'BN-F': { symbol: 'ETHUSDT', stream: 'ethusdt', priceDivisor: 1, qtyMultiplier: 1 },
      'BN-S': { symbol: 'ETHUSDT', stream: 'ethusdt', priceDivisor: 1, qtyMultiplier: 1 },
      OKX: { instId: 'ETH-USDT-SWAP', fallbackCtVal: 0.1 }
    }
  },
  SOL: {
    id: 'SOL',
    label: 'SOL/USDT',
    decimals: 2,
    qtyDecimals: 1,
    defaultStep: 0.25,
    steps: [0.05, 0.1, 0.25, 0.5, 1, 2.5],
    ladderLevels: 22,
    defaultWallUsd: 100000,
    minAbsorptionUsd: 35000,
    whaleTiersUsd: [10000, 30000, 80000, 200000],
    exchanges: {
      'BN-F': { symbol: 'SOLUSDT', stream: 'solusdt', priceDivisor: 1, qtyMultiplier: 1 },
      'BN-S': { symbol: 'SOLUSDT', stream: 'solusdt', priceDivisor: 1, qtyMultiplier: 1 },
      OKX: { instId: 'SOL-USDT-SWAP', fallbackCtVal: 1 }
    }
  },
  UNI: {
    id: 'UNI',
    label: 'UNI/USDT',
    decimals: 4,
    qtyDecimals: 0,
    defaultStep: 0.01,
    steps: [0.002, 0.005, 0.01, 0.025, 0.05, 0.1],
    ladderLevels: 22,
    defaultWallUsd: 40000,
    minAbsorptionUsd: 15000,
    whaleTiersUsd: [5000, 15000, 40000, 100000],
    exchanges: {
      'BN-F': { symbol: 'UNIUSDT', stream: 'uniusdt', priceDivisor: 1, qtyMultiplier: 1 },
      'BN-S': { symbol: 'UNIUSDT', stream: 'uniusdt', priceDivisor: 1, qtyMultiplier: 1 },
      OKX: { instId: 'UNI-USDT-SWAP', fallbackCtVal: 1 }
    }
  },
  PEPE: {
    id: 'PEPE',
    label: 'PEPE/USDT',
    decimals: 8,
    qtyDecimals: 0,
    defaultStep: 0.00000001,
    steps: [0.00000001, 0.00000002, 0.00000005, 0.0000001, 0.00000025, 0.0000005],
    ladderLevels: 22,
    defaultWallUsd: 50000,
    minAbsorptionUsd: 20000,
    whaleTiersUsd: [5000, 15000, 45000, 120000],
    exchanges: {
      'BN-F': { symbol: '1000PEPEUSDT', stream: '1000pepeusdt', priceDivisor: 1000, qtyMultiplier: 1000 },
      'BN-S': { symbol: 'PEPEUSDT', stream: 'pepeusdt', priceDivisor: 1, qtyMultiplier: 1 },
      OKX: { instId: 'PEPE-USDT-SWAP', fallbackCtVal: 10000000 }
    }
  }
};

const EXCHANGE_META = {
  'BN-F': { id: 'BN-F', name: 'Binance Futures', type: 'futures', short: 'BN-F' },
  'BN-S': { id: 'BN-S', name: 'Binance Spot', type: 'spot', short: 'BN-S' },
  OKX: { id: 'OKX', name: 'OKX Swap', type: 'futures', short: 'OKX' }
};

function createDefaultUserState() {
  const symbolSettings = {};
  for (const [id, cfg] of Object.entries(SYMBOLS)) {
    symbolSettings[id] = {
      step: cfg.defaultStep,
      wallUsd: cfg.defaultWallUsd,
      wallMultiplier: 3.5,
      whaleTiersUsd: [...cfg.whaleTiersUsd],
      spoofDistancePct: 0.15,
      spoofDropPct: 70,
      spoofMaxTradedPct: 25,
      absorptionMultiplier: 2.5,
      minAbsorptionUsd: cfg.minAbsorptionUsd
    };
  }
  return {
    version: 2,
    ui: {
      symbol: 'BTC',
      source: 'ALL',
      muted: false,
      audioMode: 'synth', // 'synth' | 'wav'
      audioVolume: 0.65,
      heatmapPalette: 'thermal', // 'thermal' | 'split'
      heatmapMinutes: 20,
      ladderMode: 'level', // 'level' | 'cumulative'
      pinnedPrices: {} // { BTC: [95000, ...] }
    },
    symbolSettings,
    notes: [],
    migratedLegacy: false
  };
}

const bucharestTimeFmt = new Intl.DateTimeFormat('ro-RO', {
  timeZone: TIMEZONE,
  hour12: false,
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit'
});

const bucharestDateTimeFmt = new Intl.DateTimeFormat('ro-RO', {
  timeZone: TIMEZONE,
  hour12: false,
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  second: '2-digit'
});

function formatBucharestTime(ts = Date.now(), withMs = false) {
  const d = new Date(ts);
  const base = bucharestTimeFmt.format(d);
  if (!withMs) return base;
  return `${base}.${String(d.getMilliseconds()).padStart(3, '0')}`;
}

function formatBucharestDateTime(ts = Date.now()) {
  return bucharestDateTimeFmt.format(new Date(ts));
}

function formatPrice(price, decimals) {
  if (!Number.isFinite(price)) return '--';
  return price.toFixed(decimals);
}

function roundToStep(price, step, mode = 'nearest') {
  if (!Number.isFinite(price) || !Number.isFinite(step) || step <= 0) return price;
  const inv = 1 / step;
  const scaled = price * inv;
  let bucket;
  if (mode === 'ceil') {
    bucket = Math.ceil(scaled - 1e-9) / inv;
  } else if (mode === 'floor') {
    bucket = Math.floor(scaled + 1e-9) / inv;
  } else {
    bucket = Math.round(scaled) / inv;
  }
  return Number(bucket.toFixed(10));
}

module.exports = {
  PORT,
  HOST,
  TIMEZONE,
  SYMBOLS,
  EXCHANGE_META,
  createDefaultUserState,
  formatBucharestTime,
  formatBucharestDateTime,
  formatPrice,
  roundToStep
};
