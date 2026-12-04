'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const { WebSocketServer, WebSocket } = require('ws');
const { PORT, HOST, SYMBOLS, formatBucharestDateTime } = require('./src/config');
const { StateStorage } = require('./src/storage');
const { OrderMapEngine } = require('./src/engine/aggregator');

const PUBLIC_DIR = path.join(__dirname, 'public');
const ROOT_DIR = __dirname;

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.wav': 'audio/wav'
};

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 1024) {
        reject(new Error('Body too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function serveStaticFile(res, filePath) {
  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
      'Cache-Control': ext === '.wav' ? 'public, max-age=86400' : 'no-cache'
    });
    res.end(data);
  });
}

function csvEscape(value) {
  const str = String(value == null ? '' : value);
  if (/[",\r\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function buildExportCsv(alerts, notes) {
  const rows = [['CATEGORIE', 'DATA_ORA_RO', 'SIMBOL', 'TIP', 'DIRECTIE', 'PRET', 'USD', 'BURSA', 'DETALII']];
  for (const a of alerts) {
    rows.push([
      'ALERTA',
      a.dateTimeRO || a.timeRO || '',
      a.symbol || '',
      a.type || '',
      a.side || '',
      a.formattedPrice || a.price || '',
      a.usd || '',
      a.exchange || '',
      a.detail || ''
    ]);
  }
  for (const n of notes) {
    rows.push(['NOTITA', n.time || '', n.symbol || '', 'NOTA', '', '', '', '', n.text || '']);
  }
  return '\uFEFF' + rows.map((r) => r.map(csvEscape).join(',')).join('\r\n');
}

async function main() {
  const storage = new StateStorage();
  storage.loadSync();

  const engine = new OrderMapEngine(storage);

  const server = http.createServer(async (req, res) => {
    const urlObj = new URL(req.url, `http://${HOST}:${PORT}`);
    const pathname = urlObj.pathname;

    // --- API Endpoints ---
    if (pathname === '/api/health' && req.method === 'GET') {
      return sendJson(res, 200, engine.getHealth());
    }

    if (pathname === '/api/state' && req.method === 'GET') {
      return sendJson(res, 200, {
        userState: storage.getState(),
        symbols: SYMBOLS
      });
    }

    if (pathname === '/api/state/ui' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const updated = storage.updateUI(body);
        if (body.symbol && SYMBOLS[body.symbol]) {
          engine.switchSymbol(body.symbol);
        }
        if (body.source) {
          engine.setSourceFilter(body.source);
        }
        broadcastAll({ type: 'user_state', userState: updated });
        return sendJson(res, 200, { ok: true, userState: updated });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (pathname === '/api/state/symbol' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const sym = body.symbol;
        if (!SYMBOLS[sym]) return sendJson(res, 400, { ok: false, error: 'Simbol invalid' });
        const patch = body.settings || {};
        const updated = storage.updateSymbolSettings(sym, patch);
        if (sym === engine.symbolId && patch.step) {
          engine.detector.resetForSymbol();
        }
        broadcastAll({ type: 'user_state', userState: updated });
        return sendJson(res, 200, { ok: true, userState: updated });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (pathname === '/api/notes' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const text = String(body.text || '').trim();
        if (!text) return sendJson(res, 400, { ok: false, error: 'Text gol' });
        const note = {
          id: `${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          symbol: body.symbol || engine.symbolId,
          time: formatBucharestDateTime(Date.now()),
          text
        };
        storage.addNote(note);
        broadcastAll({ type: 'user_state', userState: storage.getState() });
        return sendJson(res, 200, { ok: true, note, notes: storage.getState().notes });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (pathname.startsWith('/api/notes/') && req.method === 'DELETE') {
      const id = decodeURIComponent(pathname.slice('/api/notes/'.length));
      storage.deleteNote(id);
      broadcastAll({ type: 'user_state', userState: storage.getState() });
      return sendJson(res, 200, { ok: true, notes: storage.getState().notes });
    }

    if (pathname === '/api/notes' && req.method === 'DELETE') {
      storage.clearNotes();
      broadcastAll({ type: 'user_state', userState: storage.getState() });
      return sendJson(res, 200, { ok: true, notes: [] });
    }

    if (pathname === '/api/alerts/clear' && req.method === 'POST') {
      engine.detector.clearAlerts();
      broadcastAll({ type: 'alerts_cleared' });
      return sendJson(res, 200, { ok: true });
    }

    if (pathname === '/api/migrate-legacy' && req.method === 'POST') {
      try {
        const body = await readJsonBody(req);
        const result = storage.mergeLegacyMigration(body);
        broadcastAll({ type: 'user_state', userState: result.state });
        return sendJson(res, 200, { ok: true, importedNotes: result.importedNotes, userState: result.state });
      } catch (err) {
        return sendJson(res, 400, { ok: false, error: err.message });
      }
    }

    if (pathname === '/api/export' && req.method === 'GET') {
      const format = (urlObj.searchParams.get('format') || 'json').toLowerCase();
      const alerts = engine.detector.getAlerts();
      const notes = storage.getState().notes;
      const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-');

      if (format === 'csv') {
        const csv = buildExportCsv(alerts, notes);
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="ordermap-export-${stamp}.csv"`
        });
        return res.end(csv);
      }

      const payload = {
        exportedAtRO: formatBucharestDateTime(Date.now()),
        symbol: engine.symbolId,
        alerts,
        notes,
        symbolSettings: storage.getState().symbolSettings
      };
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': `attachment; filename="ordermap-export-${stamp}.json"`
      });
      return res.end(JSON.stringify(payload, null, 2));
    }

    if (pathname === '/api/shutdown' && req.method === 'POST') {
      sendJson(res, 200, { ok: true, message: 'OrderMap se oprește...' });
      setTimeout(() => shutdown('API'), 150);
      return;
    }

    // --- Static Files ---
    if (pathname === '/buy.wav' || pathname === '/sell.wav') {
      return serveStaticFile(res, path.join(ROOT_DIR, pathname.slice(1)));
    }

    const cleanPath = pathname === '/' ? '/index.html' : pathname;
    const safeFile = path.normalize(path.join(PUBLIC_DIR, cleanPath));
    if (!safeFile.startsWith(PUBLIC_DIR)) {
      res.writeHead(403);
      return res.end('Forbidden');
    }
    return serveStaticFile(res, safeFile);
  });

  // --- Single Unified Local WebSocket ---
  const wss = new WebSocketServer({ server, path: '/ws' });

  function broadcastAll(obj) {
    if (wss.clients.size === 0) return;
    const raw = JSON.stringify(obj);
    for (const client of wss.clients) {
      if (client.readyState === WebSocket.OPEN) {
        client.send(raw);
      }
    }
  }

  wss.on('connection', (ws) => {
    ws.send(JSON.stringify(engine.getInitialPayload()));

    ws.on('message', (raw) => {
      let msg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!msg || !msg.action) return;

      if (msg.action === 'switch_symbol' && SYMBOLS[msg.symbol]) {
        engine.switchSymbol(msg.symbol);
      } else if (msg.action === 'set_source') {
        engine.setSourceFilter(msg.source);
      } else if (msg.action === 'set_step') {
        engine.setStep(msg.step);
      } else if (msg.action === 'update_ui' && msg.patch) {
        const updated = storage.updateUI(msg.patch);
        broadcastAll({ type: 'user_state', userState: updated });
      }
    });
  });

  engine.on('snapshot', (snap) => broadcastAll(snap));
  engine.on('whale', (whale) => broadcastAll({ type: 'whale', whale }));
  engine.on('alert', (alert) => broadcastAll({ type: 'alert', alert }));
  engine.on('marker', (marker) => broadcastAll({ type: 'marker', marker }));
  engine.on('heatmap_col', (col) => broadcastAll({ type: 'heatmap_col', col }));
  engine.on('symbol_changed', (initPayload) => broadcastAll(initPayload));

  async function shutdown(signal) {
    console.log(`[OrderMap] Oprire curată (${signal})...`);
    engine.stop();
    try {
      await storage.flush();
    } catch {
      // ignore
    }
    wss.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1000).unref();
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  server.on('error', (err) => {
    if (err.code === 'EADDRINUSE') {
      console.error(`[OrderMap] Portul ${PORT} este deja ocupat! O instanță OrderMap rulează deja.`);
      process.exit(0);
    }
    console.error('[OrderMap] Eroare server HTTP:', err.message);
    process.exit(1);
  });

  await engine.start();

  server.listen(PORT, HOST, () => {
    console.log(`[OrderMap] Terminal pornit pe http://${HOST}:${PORT}`);
    console.log(`[OrderMap] Fluxuri active: Binance Futures (BN-F) + Binance Spot (BN-S) + OKX Swap (OKX)`);
    console.log(`[OrderMap] Simbol activ: ${engine.symbolId}`);
  });
}

main().catch((err) => {
  console.error('[OrderMap] Eroare fatală la pornire:', err);
  process.exit(1);
});
