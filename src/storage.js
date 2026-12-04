'use strict';

const fs = require('fs');
const path = require('path');
const { SYMBOLS, createDefaultUserState } = require('./config');

const DATA_DIR = path.join(__dirname, '..', 'data');
const STATE_FILE = path.join(DATA_DIR, 'user_state.json');
const BACKUP_FILE = path.join(DATA_DIR, 'user_state.bak.json');

const RETRY_DELAYS_MS = [80, 180, 350];
const RETRYABLE_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function mergeStateWithDefaults(raw) {
  const defaults = createDefaultUserState();
  if (!raw || typeof raw !== 'object') return defaults;

  const merged = {
    ...defaults,
    version: 2,
    migratedLegacy: Boolean(raw.migratedLegacy),
    ui: {
      ...defaults.ui,
      ...(raw.ui && typeof raw.ui === 'object' ? raw.ui : {})
    },
    symbolSettings: {},
    notes: Array.isArray(raw.notes) ? raw.notes.slice(0, 500) : []
  };

  if (!SYMBOLS[merged.ui.symbol]) merged.ui.symbol = 'BTC';
  if (!['ALL', 'BN-F', 'BN-S', 'OKX'].includes(merged.ui.source)) merged.ui.source = 'ALL';
  if (!['synth', 'wav'].includes(merged.ui.audioMode)) merged.ui.audioMode = 'synth';
  if (!['thermal', 'split'].includes(merged.ui.heatmapPalette)) merged.ui.heatmapPalette = 'thermal';
  if (!['level', 'cumulative'].includes(merged.ui.ladderMode)) merged.ui.ladderMode = 'level';
  if (!merged.ui.pinnedPrices || typeof merged.ui.pinnedPrices !== 'object') {
    merged.ui.pinnedPrices = {};
  }

  for (const sym of Object.keys(SYMBOLS)) {
    const defSym = defaults.symbolSettings[sym];
    const userSym = raw.symbolSettings && raw.symbolSettings[sym] ? raw.symbolSettings[sym] : {};
    const mergedSym = { ...defSym, ...userSym };
    if (!Array.isArray(mergedSym.whaleTiersUsd) || mergedSym.whaleTiersUsd.length !== 4) {
      mergedSym.whaleTiersUsd = [...defSym.whaleTiersUsd];
    } else {
      mergedSym.whaleTiersUsd = mergedSym.whaleTiersUsd.map((v, i) => {
        const n = Number(v);
        return Number.isFinite(n) && n > 0 ? n : defSym.whaleTiersUsd[i];
      });
    }
    merged.symbolSettings[sym] = mergedSym;
  }

  return merged;
}

class StateStorage {
  constructor() {
    this.state = createDefaultUserState();
    this._saveTimer = null;
    this._writing = false;
    this._pendingWrite = false;
  }

  loadSync() {
    try {
      if (!fs.existsSync(DATA_DIR)) {
        fs.mkdirSync(DATA_DIR, { recursive: true });
      }
      if (fs.existsSync(STATE_FILE)) {
        const text = fs.readFileSync(STATE_FILE, 'utf8');
        this.state = mergeStateWithDefaults(JSON.parse(text));
        return this.state;
      }
      if (fs.existsSync(BACKUP_FILE)) {
        const text = fs.readFileSync(BACKUP_FILE, 'utf8');
        this.state = mergeStateWithDefaults(JSON.parse(text));
        return this.state;
      }
    } catch (err) {
      console.error('[Storage] Eroare la citirea user_state.json, încerc backup:', err.message);
      try {
        if (fs.existsSync(BACKUP_FILE)) {
          const text = fs.readFileSync(BACKUP_FILE, 'utf8');
          this.state = mergeStateWithDefaults(JSON.parse(text));
          return this.state;
        }
      } catch (bakErr) {
        console.error('[Storage] Backup corupt, folosesc valorile implicite:', bakErr.message);
      }
    }
    this.state = createDefaultUserState();
    this.scheduleSave(50);
    return this.state;
  }

  getState() {
    return this.state;
  }

  updateUI(patch) {
    if (!patch || typeof patch !== 'object') return this.state;
    this.state = mergeStateWithDefaults({
      ...this.state,
      ui: { ...this.state.ui, ...patch }
    });
    this.scheduleSave();
    return this.state;
  }

  updateSymbolSettings(symbol, patch) {
    if (!SYMBOLS[symbol] || !patch || typeof patch !== 'object') return this.state;
    this.state = mergeStateWithDefaults({
      ...this.state,
      symbolSettings: {
        ...this.state.symbolSettings,
        [symbol]: {
          ...this.state.symbolSettings[symbol],
          ...patch
        }
      }
    });
    this.scheduleSave();
    return this.state;
  }

  setNotes(notes) {
    this.state.notes = Array.isArray(notes) ? notes.slice(0, 500) : [];
    this.scheduleSave();
    return this.state.notes;
  }

  addNote(note) {
    this.state.notes.unshift(note);
    if (this.state.notes.length > 500) {
      this.state.notes.length = 500;
    }
    this.scheduleSave();
    return note;
  }

  deleteNote(id) {
    const target = String(id);
    this.state.notes = this.state.notes.filter((n) => String(n.id) !== target);
    this.scheduleSave();
    return this.state.notes;
  }

  clearNotes() {
    this.state.notes = [];
    this.scheduleSave();
    return this.state.notes;
  }

  mergeLegacyMigration(payload) {
    if (!payload || typeof payload !== 'object') return { importedNotes: 0, state: this.state };
    let importedNotes = 0;
    if (Array.isArray(payload.notes) && payload.notes.length > 0) {
      const existingIds = new Set(this.state.notes.map((n) => String(n.id)));
      for (const note of payload.notes) {
        if (!note || !note.text) continue;
        const id = String(note.id || `${Date.now()}_${Math.random().toString(36).slice(2, 7)}`);
        if (existingIds.has(id)) continue;
        existingIds.add(id);
        this.state.notes.push({
          id,
          symbol: note.symbol || 'BTC',
          time: note.time || '',
          text: String(note.text)
        });
        importedNotes++;
      }
      this.state.notes = this.state.notes.slice(0, 500);
    }
    if (payload.btcStep && SYMBOLS.BTC.steps.includes(Number(payload.btcStep))) {
      this.state.symbolSettings.BTC.step = Number(payload.btcStep);
    }
    this.state.migratedLegacy = true;
    this.scheduleSave(100);
    return { importedNotes, state: this.state };
  }

  scheduleSave(delayMs = 500) {
    if (this._saveTimer) clearTimeout(this._saveTimer);
    this._saveTimer = setTimeout(() => {
      this._saveTimer = null;
      this.flush().catch((err) => {
        console.error('[Storage] Eroare la salvare atomică:', err.message);
      });
    }, delayMs);
  }

  async _renameWithRetry(src, dest) {
    let lastErr = null;
    for (let attempt = 0; attempt <= RETRY_DELAYS_MS.length; attempt++) {
      try {
        await fs.promises.rename(src, dest);
        return;
      } catch (err) {
        lastErr = err;
        if (!RETRYABLE_CODES.has(err.code) || attempt === RETRY_DELAYS_MS.length) {
          throw err;
        }
        await sleep(RETRY_DELAYS_MS[attempt]);
      }
    }
    throw lastErr;
  }

  async _copyBackupSafe() {
    try {
      if (fs.existsSync(STATE_FILE)) {
        await fs.promises.copyFile(STATE_FILE, BACKUP_FILE);
      }
    } catch {
      // Backup copy failure is non-fatal (e.g. momentary Google Drive lock)
    }
  }

  async flush() {
    if (this._writing) {
      this._pendingWrite = true;
      return;
    }
    this._writing = true;
    const tmpFile = path.join(DATA_DIR, `user_state.${process.pid}.${Date.now()}.tmp`);
    try {
      await fs.promises.mkdir(DATA_DIR, { recursive: true });
      const payload = JSON.stringify(this.state, null, 2);
      await fs.promises.writeFile(tmpFile, payload, 'utf8');
      await this._copyBackupSafe();
      await this._renameWithRetry(tmpFile, STATE_FILE);
    } catch (err) {
      try {
        if (fs.existsSync(tmpFile)) await fs.promises.unlink(tmpFile);
      } catch {
        // ignore cleanup error
      }
      throw err;
    } finally {
      this._writing = false;
      if (this._pendingWrite) {
        this._pendingWrite = false;
        this.scheduleSave(250);
      }
    }
  }
}

module.exports = { StateStorage, STATE_FILE, DATA_DIR };
