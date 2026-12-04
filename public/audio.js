'use strict';

class HybridAudioEngine {
  constructor() {
    this.ctx = null;
    this.muted = false;
    this.mode = 'synth'; // 'synth' | 'wav'
    this.volume = 0.65;
    this._lastPlayAt = 0;
    this._cooldownMs = 150;

    this.buyWav = new Audio('/buy.wav');
    this.sellWav = new Audio('/sell.wav');
    this.buyWav.preload = 'auto';
    this.sellWav.preload = 'auto';
  }

  configure({ muted, mode, volume }) {
    if (typeof muted === 'boolean') this.muted = muted;
    if (mode === 'synth' || mode === 'wav') this.mode = mode;
    if (Number.isFinite(Number(volume))) {
      this.volume = Math.max(0.05, Math.min(1, Number(volume)));
    }
  }

  _ensureCtx() {
    if (!this.ctx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (AC) this.ctx = new AC();
    }
    if (this.ctx && this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    return this.ctx;
  }

  _canPlay(force = false) {
    if (this.muted && !force) return false;
    const now = performance.now();
    if (!force && now - this._lastPlayAt < this._cooldownMs) return false;
    this._lastPlayAt = now;
    return true;
  }

  _tone(freq, durationSec, type = 'sine', gainScale = 1, delaySec = 0) {
    const ctx = this._ensureCtx();
    if (!ctx) return;
    const t0 = ctx.currentTime + delaySec;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.setValueAtTime(freq, t0);

    const peak = Math.max(0.01, this.volume * 0.22 * gainScale);
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(peak, t0 + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + durationSec);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + durationSec + 0.02);
  }

  playWhale(side, tier = 1, force = false) {
    if (!this._canPlay(force)) return;

    if (this.mode === 'wav') {
      try {
        const base = side === 'buy' ? this.buyWav : this.sellWav;
        const clone = base.cloneNode();
        const rates = { 1: 1.05, 2: 0.96, 3: 0.88, 4: 0.78 };
        const vols = { 1: 0.6, 2: 0.78, 3: 0.92, 4: 1.0 };
        clone.playbackRate = rates[tier] || 1.0;
        clone.volume = Math.min(1, this.volume * (vols[tier] || 0.8));
        clone.play().catch(() => {});
      } catch {
        // fallback ignored
      }
      return;
    }

    // Web Audio API: high crisp tone for aggressive buy, deep warm tone for aggressive sell
    if (side === 'buy') {
      const freqs = { 1: 780, 2: 920, 3: 1080, 4: 1240 };
      const f = freqs[tier] || 840;
      this._tone(f, 0.09 + tier * 0.02, 'triangle', 0.75 + tier * 0.12, 0);
      if (tier >= 3) {
        this._tone(f * 1.25, 0.11, 'sine', 0.85, 0.07);
      }
    } else {
      const freqs = { 1: 240, 2: 205, 3: 175, 4: 145 };
      const f = freqs[tier] || 210;
      this._tone(f, 0.11 + tier * 0.025, 'sawtooth', 0.65 + tier * 0.12, 0);
      if (tier >= 3) {
        this._tone(f * 0.8, 0.13, 'triangle', 0.8, 0.08);
      }
    }
  }

  playSpoof(force = false) {
    if (!this._canPlay(force)) return;
    // Distinctive descending double chirp for Spoofing
    this._tone(1120, 0.07, 'square', 0.55, 0);
    this._tone(660, 0.11, 'square', 0.55, 0.09);
  }

  playAbsorption(force = false) {
    if (!this._canPlay(force)) return;
    // Deep resonant double pulse for Absorption / Iceberg
    this._tone(340, 0.09, 'sine', 0.85, 0);
    this._tone(510, 0.14, 'sine', 0.85, 0.09);
  }
}

window.HybridAudioEngine = HybridAudioEngine;
