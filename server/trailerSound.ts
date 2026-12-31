import fs from 'fs';

// Sound of a documentary trailer, made here from nothing (no samples): the cinema effects (booms, impacts,
// risers, whooshes, braams, sub drops) and a provisional score (drone, pulse, pad, drums) on the trailer's
// beat grid. Everything is laid on the trailer's own timeline: one stereo WAV for the effects and one for the
// score, which the exporter mixes under the voice.

export const TRAILER_SR = 48000;

export type TrailerSfxKind = 'boom' | 'hit' | 'riser' | 'whoosh' | 'braam' | 'subdrop' | 'tick' | 'toll' | 'pulse';

export interface TrailerSfxEvent {
  kind: TrailerSfxKind;
  /** Second of the trailer where it starts (a riser ENDS at t + dur) */
  t: number;
  dur?: number;
  gain?: number;
  /** -1 left … 1 right (a whoosh travels from -pan to pan) */
  pan?: number;
  /** Impacts only: ring of struck steel on top of the drum */
  metal?: boolean;
  /** Clock ticks only: the "tock", a little lower and softer than the tick */
  tock?: boolean;
  /**
   * Kept whole under the voice (12/10/2026): written to the accents stem, which does not give way when the voice
   * speaks. For a hit meant to land ON a word (the boom on the question's first word after the climax).
   */
  accent?: boolean;
}

/**
 * How much of the score plays in a stretch: 0 silence · 1 drone and heartbeat · 2 + low pulse · 3 + chords and
 * drums on 1 and 3 · 4 + fast high strings, a drum on every beat · 5 + snare roll that grows to the end.
 */
export interface TrailerScoreSection {
  startSec: number;
  endSec: number;
  level: number;
}

type Stereo = [Float32Array, Float32Array];

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
  };
}

/** RBJ biquad; the coefficients can be set again at any sample (sweeps). */
class Biquad {
  private b0 = 1;
  private b1 = 0;
  private b2 = 0;
  private a1 = 0;
  private a2 = 0;
  private z1 = 0;
  private z2 = 0;
  set(type: 'lp' | 'hp' | 'bp', fc: number, q: number) {
    const f = Math.max(12, Math.min(TRAILER_SR * 0.45, fc));
    const w = (2 * Math.PI * f) / TRAILER_SR;
    const cs = Math.cos(w);
    const al = Math.sin(w) / (2 * Math.max(0.1, q));
    const a0 = 1 + al;
    if (type === 'lp') {
      this.b0 = (1 - cs) / 2 / a0;
      this.b1 = (1 - cs) / a0;
      this.b2 = this.b0;
    } else if (type === 'hp') {
      this.b0 = (1 + cs) / 2 / a0;
      this.b1 = -(1 + cs) / a0;
      this.b2 = this.b0;
    } else {
      // Band-pass with 0 dB at the centre
      this.b0 = al / a0;
      this.b1 = 0;
      this.b2 = -al / a0;
    }
    this.a1 = (-2 * cs) / a0;
    this.a2 = (1 - al) / a0;
    return this;
  }
  run(x: number): number {
    const y = this.b0 * x + this.z1;
    this.z1 = this.b1 * x - this.a1 * y + this.z2;
    this.z2 = this.b2 * x - this.a2 * y;
    return y;
  }
}

/** White noise in [-1, 1] has an RMS of 0.577; through a filter `bw` Hz wide it keeps about this share. */
const noiseMakeup = (bw: number) => 1 / (0.577 * Math.sqrt(Math.max(20, bw) / (TRAILER_SR / 2)));

const panGains = (pan: number): [number, number] => {
  const p = (Math.max(-1, Math.min(1, pan)) + 1) * 0.25 * Math.PI;
  return [Math.cos(p) * Math.SQRT2, Math.sin(p) * Math.SQRT2];
};

const saw = (phase: number) => 2 * (phase - Math.floor(phase)) - 1;
const smooth01 = (x: number, a: number, b: number) => {
  const p = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return p * p * (3 - 2 * p);
};

// ---------------------------------------------------------------------------------------------------
// Effects
// ---------------------------------------------------------------------------------------------------

/** Deep cinema boom: a sub that drops, the thump of the air and a long dark tail. */
function addBoom(out: Stereo, t: number, gain: number, rnd: () => number) {
  const start = Math.round(t * TRAILER_SR);
  const len = Math.round(4.2 * TRAILER_SR);
  const thumpLp = new Biquad().set('lp', 170, 0.7);
  const airBp = new Biquad().set('bp', 2400, 0.8);
  const tailL = [new Biquad().set('lp', 420, 0.6), new Biquad().set('lp', 420, 0.6)];
  const tailR = [new Biquad().set('lp', 420, 0.6), new Biquad().set('lp', 420, 0.6)];
  const thumpMk = noiseMakeup(170);
  const airMk = noiseMakeup(2400 / 0.8);
  const tailMk = noiseMakeup(420);
  let phase = 0;
  let knockPhase = 0;
  for (let n = 0; n < len; n++) {
    const i = start + n;
    if (i < 0) continue;
    if (i >= out[0].length) break;
    const tt = n / TRAILER_SR;
    const f = 29 + 60 * Math.exp(-tt / 0.065);
    phase += f / TRAILER_SR;
    const sub = Math.sin(2 * Math.PI * phase) * (1 - Math.exp(-tt / 0.003)) * Math.exp(-tt / 1.05);
    // The knock (75–185 Hz) is the part of a boom a phone speaker can play
    knockPhase += (75 + 110 * Math.exp(-tt / 0.02)) / TRAILER_SR;
    const knock = Math.sin(2 * Math.PI * knockPhase) * (1 - Math.exp(-tt / 0.002)) * Math.exp(-tt / 0.17) * 0.5;
    const thump = thumpLp.run(rnd()) * thumpMk * 0.55 * Math.exp(-tt / 0.11);
    const air = airBp.run(rnd()) * airMk * 0.16 * Math.exp(-tt / 0.03);
    const mono = Math.tanh(1.6 * (0.9 * sub + knock + thump + air)) * 0.74;
    const tEnv = Math.exp(-tt / 1.25) * (1 - Math.exp(-tt / 0.02)) * 0.2 * tailMk;
    const tl = tailL[1].run(tailL[0].run(rnd())) * tEnv;
    const tr = tailR[1].run(tailR[0].run(rnd())) * tEnv;
    out[0][i] += gain * (mono + tl);
    out[1][i] += gain * (mono + tr);
  }
}

/** Impact: a big drum, optionally with the ring of struck steel. */
function addHit(out: Stereo, t: number, gain: number, pan: number, metal: boolean, rnd: () => number) {
  const start = Math.round(t * TRAILER_SR);
  const len = Math.round(1.5 * TRAILER_SR);
  const skin = new Biquad().set('bp', 620, 0.8);
  const click = new Biquad().set('hp', 3600, 0.7);
  const skinMk = noiseMakeup(620 / 0.8);
  const partials = [311, 547, 1113, 1780, 2637, 3729].map((f, k) => ({
    f: f * (1 + rnd() * 0.012),
    d: [0.62, 0.46, 0.3, 0.22, 0.15, 0.1][k],
    a: [0.085, 0.07, 0.055, 0.04, 0.03, 0.022][k],
    ph: rnd() * Math.PI,
  }));
  const [gl, gr] = panGains(pan);
  let phase = 0;
  for (let n = 0; n < len; n++) {
    const i = start + n;
    if (i < 0) continue;
    if (i >= out[0].length) break;
    const tt = n / TRAILER_SR;
    const f = 50 + 96 * Math.exp(-tt / 0.03);
    phase += f / TRAILER_SR;
    const body = Math.sin(2 * Math.PI * phase) * (1 - Math.exp(-tt / 0.002)) * Math.exp(-tt / 0.3);
    const sk = skin.run(rnd()) * skinMk * 0.32 * Math.exp(-tt / 0.05);
    const ck = click.run(rnd()) * 0.22 * Math.exp(-tt / 0.006);
    let v = Math.tanh(1.25 * (body + sk + ck)) * 0.7;
    if (metal) {
      for (const p of partials) v += p.a * Math.sin(2 * Math.PI * p.f * tt + p.ph) * Math.exp(-tt / p.d);
    }
    out[0][i] += gain * gl * v;
    out[1][i] += gain * gr * v;
  }
}

/** Riser: air and a climbing tone that grow until they stop dead at `t + dur`. */
function addRiser(out: Stereo, t: number, dur: number, gain: number, rnd: () => number) {
  const start = Math.round(t * TRAILER_SR);
  const len = Math.round(dur * TRAILER_SR);
  const bpL = new Biquad();
  const bpR = new Biquad();
  const toneLp = new Biquad().set('lp', 3800, 0.7);
  const detune = [0.994, 1, 1.007];
  const phases = [rnd() * 0.5 + 0.5, rnd() * 0.5 + 0.5, rnd() * 0.5 + 0.5];
  let tremPhase = 0;
  let mk = 1;
  const fade = Math.round(0.008 * TRAILER_SR);
  for (let n = 0; n < len; n++) {
    const i = start + n;
    if (i >= out[0].length) break;
    const p = n / len;
    if (n % 32 === 0) {
      const fc = 300 * Math.pow(9000 / 300, Math.pow(p, 1.4));
      bpL.set('bp', fc, 1.4);
      bpR.set('bp', fc * 1.03, 1.4);
      mk = noiseMakeup(fc / 1.4);
    }
    const amp = Math.pow(p, 2.4) * (n > len - fade ? (len - n) / fade : 1);
    const f0 = 73.42 * Math.pow(2, 2 * p);
    let tone = 0;
    for (let k = 0; k < 3; k++) {
      phases[k] += (f0 * detune[k]) / TRAILER_SR;
      tone += saw(phases[k]);
    }
    tremPhase += (5 + 13 * p) / TRAILER_SR;
    const trem = 0.62 + 0.38 * Math.sin(2 * Math.PI * tremPhase);
    const tn = toneLp.run(tone / 3) * 0.2 * trem;
    if (i < 0) continue;
    out[0][i] += gain * amp * (bpL.run(rnd()) * mk * 0.17 + tn);
    out[1][i] += gain * amp * (bpR.run(rnd()) * mk * 0.17 + tn);
  }
}

/** Whoosh: a breath of air that crosses the picture on a cut. */
function addWhoosh(out: Stereo, t: number, gain: number, pan: number, rnd: () => number) {
  const dur = 0.5;
  // Its loudest point (the middle) falls on the cut
  const start = Math.round((t - dur * 0.5) * TRAILER_SR);
  const len = Math.round(dur * TRAILER_SR);
  const bp = new Biquad();
  let mk = 1;
  for (let n = 0; n < len; n++) {
    const i = start + n;
    if (i >= out[0].length) break;
    const p = n / len;
    if (n % 32 === 0) {
      const fc = 500 + 3800 * Math.pow(Math.sin(Math.PI * p), 2);
      bp.set('bp', fc, 0.9);
      mk = noiseMakeup(fc / 0.9);
    }
    const v = bp.run(rnd()) * mk * 0.16 * Math.pow(Math.sin(Math.PI * p), 1.6);
    if (i < 0) continue;
    const [gl, gr] = panGains(pan * (2 * p - 1) * 0.85);
    out[0][i] += gain * gl * v;
    out[1][i] += gain * gr * v;
  }
}

/** Braam: the low brass blast of a trailer (stacked, driven saws that open and close). */
function addBraam(out: Stereo, t: number, dur: number, gain: number, rnd: () => number) {
  const start = Math.round(t * TRAILER_SR);
  const len = Math.round((dur + 0.4) * TRAILER_SR);
  const notes = [36.71, 73.42, 110.0, 146.83];
  const weights = [1, 0.8, 0.6, 0.35];
  const det = [
    [0.994, 1.0, 1.005],
    [0.996, 1.002, 1.007],
  ];
  const ph = [0, 1].map(() => notes.map(() => [rnd() * 0.5 + 0.5, rnd() * 0.5 + 0.5, rnd() * 0.5 + 0.5]));
  const lp1 = [new Biquad(), new Biquad()];
  const lp2 = [new Biquad().set('lp', 2600, 0.7), new Biquad().set('lp', 2600, 0.7)];
  let subPhase = 0;
  for (let n = 0; n < len; n++) {
    const i = start + n;
    if (i >= out[0].length) break;
    const tt = n / TRAILER_SR;
    if (n % 32 === 0) {
      const fc = 180 + 1500 * (1 - Math.exp(-tt / 0.05)) * Math.exp(-tt / (dur * 0.45));
      lp1[0].set('lp', fc, 1.1);
      lp1[1].set('lp', fc, 1.1);
    }
    const hold = dur * 0.35;
    const amp = (1 - Math.exp(-tt / 0.035)) * (tt < hold ? 1 : Math.exp(-(tt - hold) / (dur * 0.28)));
    subPhase += 36.71 / TRAILER_SR;
    const sub = Math.sin(2 * Math.PI * subPhase) * 0.3;
    for (let ch = 0; ch < 2; ch++) {
      let sum = 0;
      for (let k = 0; k < notes.length; k++) {
        for (let d = 0; d < 3; d++) {
          ph[ch][k][d] += (notes[k] * det[ch][d]) / TRAILER_SR;
          sum += saw(ph[ch][k][d]) * weights[k];
        }
      }
      const y = lp2[ch].run(Math.tanh(3.2 * lp1[ch].run(sum * 0.11))) * 0.42;
      if (i >= 0) out[ch][i] += gain * amp * (y + sub);
    }
  }
}

/**
 * The clock's sounds to choose from (12/12/2026: neither the first one, «muy metálico», nor the wooden wall
 * clock convinced the user's ear, who asked for more options). All are made here, a dry blow with no note
 * ringing on, and one single contact (no second click a moment later: it read as an off-beat):
 *  - pared: a wall clock; the escapement's click on a wooden case.
 *  - pendulo: a tall pendulum clock; a deep, round «toc» with hardly any click.
 *  - seco: almost only the click, short and dull, as a clock sounds in a film.
 *  - metronomo: a metronome's hollow knock of wood.
 *  - cronometro: a fine, fast «tk», high but too short to ring.
 *  - mecanico: made like a real wall clock ticks, as measured on one (12/12/2026): not a note at all but a
 *    dry burst of wide noise (0.6 to 6 kHz), the escapement's blow and three smaller contacts within 17 ms, a
 *    short hold and a fall of some 35 ms. Nothing of any recording is in it: only its shape was measured.
 * Each has its «tic» and its «tac» (a little lower), equally loud. All are made by this program: no recording
 * is used (the user's rule, 12/12/2026: «usemos solo creadas por el sistema»).
 */
export type TrailerTickVoice = 'pared' | 'pendulo' | 'seco' | 'metronomo' | 'cronometro' | 'mecanico';
export const TRAILER_TICK_VOICES: TrailerTickVoice[] = ['pared', 'pendulo', 'seco', 'metronomo', 'cronometro', 'mecanico'];
/** The one the trailers use: the metronome, chosen by the user among the six (12/12/2026: «usemos la opción 4 metrónomo») */
export const TRAILER_TICK_VOICE_DEFAULT: TrailerTickVoice = 'metronomo';
interface TickRecipe {
  /** The click: its band (Hz), how wide it is, its level and how long it lasts (s) */
  click: { tic: number; tac: number; q: number; level: number; sec: number };
  /** What rings after it, for the «tic» and the «tac»: frequency (Hz), level and how long (s) */
  tic: number[][];
  tac: number[][];
  /** A low thud under it (Hz for tic and tac, level, seconds) */
  weight?: { tic: number; tac: number; level: number; sec: number };
}
const TICK_RECIPES: Record<'pared' | 'pendulo' | 'seco' | 'metronomo' | 'cronometro', TickRecipe> = {
  pared: {
    click: { tic: 2700, tac: 2300, q: 0.8, level: 0.3, sec: 0.0022 },
    tic: [[560, 0.3, 0.022], [930, 0.31, 0.015], [1480, 0.16, 0.007]],
    tac: [[440, 0.33, 0.026], [760, 0.31, 0.016], [1220, 0.15, 0.008]],
    weight: { tic: 205, tac: 170, level: 0.1, sec: 0.018 },
  },
  pendulo: {
    click: { tic: 1900, tac: 1700, q: 0.7, level: 0.14, sec: 0.003 },
    tic: [[330, 0.38, 0.045], [610, 0.26, 0.028], [980, 0.12, 0.012]],
    tac: [[265, 0.4, 0.05], [520, 0.26, 0.03], [860, 0.12, 0.012]],
    weight: { tic: 150, tac: 130, level: 0.14, sec: 0.03 },
  },
  seco: {
    click: { tic: 2300, tac: 2000, q: 0.6, level: 0.44, sec: 0.006 },
    tic: [[720, 0.14, 0.008], [1300, 0.09, 0.005]],
    tac: [[610, 0.14, 0.009], [1120, 0.09, 0.005]],
  },
  metronomo: {
    click: { tic: 3000, tac: 2700, q: 0.8, level: 0.12, sec: 0.0015 },
    tic: [[1250, 0.62, 0.012], [2050, 0.2, 0.006]],
    tac: [[1040, 0.62, 0.014], [1750, 0.2, 0.006]],
  },
  cronometro: {
    click: { tic: 4300, tac: 3800, q: 1.2, level: 0.52, sec: 0.0035 },
    tic: [[2600, 0.07, 0.004]],
    tac: [[2300, 0.07, 0.004]],
  },
};
/** Level of the mechanical clock's noise (set by measure, so it is as loud as the others) */
const MECHANICAL_TICK_LEVEL = 0.36;
/** The whole clock in the mix, whatever its sound: 6 dB lower (12/12/2026, the user: «bajarle un poquito el volumen a los tictacs», and later «bájale 3 dB más al tictac») */
const TRAILER_CLOCK_LEVEL = 0.5;
function addTick(out: Stereo, t: number, gain: number, tock: boolean, rnd: () => number, voice: TrailerTickVoice = TRAILER_TICK_VOICE_DEFAULT) {
  const start = Math.round(t * TRAILER_SR);
  // The mechanical clock is made of noise, not of notes (see TICK_RECIPES' note)
  if (voice === 'mecanico') {
    const hp = new Biquad().set('hp', tock ? 420 : 650, 0.7);
    const lp = new Biquad().set('lp', tock ? 5200 : 6200, 0.7);
    // The escapement's contacts: the blow and three smaller ones within 17 ms (in the «tac» the third is strong)
    const hits = [0, 0.004 + rnd() * 0.002, 0.01 + rnd() * 0.002, 0.015 + rnd() * 0.002];
    const hitLevel = tock ? [1, 0.55, 0.85, 0.5] : [1, 0.5, 0.55, 0.45];
    const len = Math.round(0.2 * TRAILER_SR);
    for (let n = 0; n < len; n++) {
      const i = start + n;
      if (i < 0) continue;
      if (i >= out[0].length) break;
      const tt = n / TRAILER_SR;
      let env = 0.55 * (tt < 0.018 ? 1 : Math.exp(-(tt - 0.018) / 0.035));
      for (let k = 0; k < hits.length; k++) if (tt >= hits[k]) env += hitLevel[k] * Math.exp(-(tt - hits[k]) / 0.003);
      const v = lp.run(hp.run(rnd() * 2 - 1)) * env * MECHANICAL_TICK_LEVEL;
      out[0][i] += gain * v;
      out[1][i] += gain * v;
    }
    return;
  }
  const r = TICK_RECIPES[voice] || TICK_RECIPES[TRAILER_TICK_VOICE_DEFAULT as keyof typeof TICK_RECIPES];
  const len = Math.round(0.2 * TRAILER_SR);
  const fc = tock ? r.click.tac : r.click.tic;
  const bp = new Biquad().set('bp', fc, r.click.q);
  const mk = noiseMakeup(fc / r.click.q);
  // Each one is tuned a hair differently, so it never sounds like a tone played by a machine
  const detune = 1 + (rnd() - 0.5) * 0.03;
  const modes = (tock ? r.tac : r.tic).map(([f, a, d]) => ({ w: 2 * Math.PI * f * detune, a, d, ph: rnd() * 0.6 }));
  const wf = r.weight ? (tock ? r.weight.tac : r.weight.tic) : 0;
  for (let n = 0; n < len; n++) {
    const i = start + n;
    if (i < 0) continue;
    if (i >= out[0].length) break;
    const tt = n / TRAILER_SR;
    const click = bp.run(rnd()) * mk * r.click.level * Math.exp(-tt / r.click.sec);
    let body = 0;
    for (const m of modes) body += Math.sin(m.w * tt + m.ph) * m.a * Math.exp(-tt / m.d);
    if (r.weight) body += Math.sin(2 * Math.PI * wf * tt) * r.weight.level * Math.exp(-tt / r.weight.sec);
    const v = click + body * (1 - Math.exp(-tt / 0.0005));
    out[0][i] += gain * v;
    out[1][i] += gain * v;
  }
}

/**
 * Low note on a change of year: a deep struck tone (a sub, a few low partials and the felt of the hammer). Its
 * root is low enough that its pitch hardly fights the song's key; the upper partials are what a phone plays.
 */
function addToll(out: Stereo, t: number, gain: number, rnd: () => number) {
  const start = Math.round(t * TRAILER_SR);
  const len = Math.round(3.4 * TRAILER_SR);
  const f0 = 49;
  const partials = [
    { m: 1, a: 0.42, d: 1.7 },
    { m: 2, a: 0.32, d: 1.2 },
    { m: 3.01, a: 0.24, d: 0.8 },
    { m: 4.03, a: 0.16, d: 0.55 },
    { m: 5.08, a: 0.1, d: 0.38 },
    { m: 6.2, a: 0.06, d: 0.26 },
  ];
  const ph = partials.map(() => rnd() * Math.PI);
  const felt = new Biquad().set('lp', 900, 0.7);
  const feltMk = noiseMakeup(900);
  for (let n = 0; n < len; n++) {
    const i = start + n;
    if (i < 0) continue;
    if (i >= out[0].length) break;
    const tt = n / TRAILER_SR;
    let v = 0;
    for (let k = 0; k < partials.length; k++) v += partials[k].a * Math.sin(2 * Math.PI * f0 * partials[k].m * tt + ph[k]) * Math.exp(-tt / partials[k].d);
    v *= 1 - Math.exp(-tt / 0.004);
    v += felt.run(rnd()) * feltMk * 0.07 * Math.exp(-tt / 0.03);
    const y = Math.tanh(1.3 * v) * 0.8;
    out[0][i] += gain * y;
    out[1][i] += gain * y;
  }
}

/**
 * Heartbeat («El misterio», 12/18/2026): the «lub-dub» of a heart, two soft low thumps a quarter of a second apart.
 * The low sine is felt; its knock (80–140 Hz) is what a phone speaker plays.
 */
function addPulse(out: Stereo, t: number, gain: number) {
  const beats = [
    { at: 0, a: 1 },
    { at: 0.26, a: 0.78 },
  ];
  for (const b of beats) {
    const start = Math.round((t + b.at) * TRAILER_SR);
    const len = Math.round(0.46 * TRAILER_SR);
    let phase = 0;
    let bodyPhase = 0;
    let knockPhase = 0;
    for (let n = 0; n < len; n++) {
      const i = start + n;
      if (i < 0) continue;
      if (i >= out[0].length) break;
      const tt = n / TRAILER_SR;
      phase += (52 + 28 * Math.exp(-tt / 0.035)) / TRAILER_SR;
      bodyPhase += (105 + 55 * Math.exp(-tt / 0.025)) / TRAILER_SR;
      knockPhase += (175 + 95 * Math.exp(-tt / 0.012)) / TRAILER_SR;
      const env = (1 - Math.exp(-tt / 0.004)) * Math.exp(-tt / 0.115);
      const sig =
        0.72 * Math.sin(2 * Math.PI * phase) +
        0.85 * Math.sin(2 * Math.PI * bodyPhase) * Math.exp(-tt / 0.09) +
        0.45 * Math.sin(2 * Math.PI * knockPhase) * Math.exp(-tt / 0.035);
      const v = Math.tanh(2.1 * sig * env) * 0.9;
      out[0][i] += gain * b.a * v;
      out[1][i] += gain * b.a * v;
    }
  }
}

/** Sub drop: the floor falls away. */
function addSubDrop(out: Stereo, t: number, dur: number, gain: number) {
  const start = Math.round(t * TRAILER_SR);
  const len = Math.round(dur * TRAILER_SR);
  let phase = 0;
  for (let n = 0; n < len; n++) {
    const i = start + n;
    if (i < 0) continue;
    if (i >= out[0].length) break;
    const tt = n / TRAILER_SR;
    const f = 24 + 70 * Math.exp(-tt / (dur * 0.32));
    phase += f / TRAILER_SR;
    const env = (1 - Math.exp(-tt / 0.012)) * Math.exp(-tt / (dur * 0.42)) * Math.min(1, (len - n) / (0.05 * TRAILER_SR));
    const v = Math.tanh(2.2 * Math.sin(2 * Math.PI * phase) * env) * 0.6;
    out[0][i] += gain * v;
    out[1][i] += gain * v;
  }
}

// ---------------------------------------------------------------------------------------------------
// Score
// ---------------------------------------------------------------------------------------------------

// One chord per bar, D minor: i · i · VI · VII. Roots in their lowest octave, thirds as ratios.
const SCORE_BARS = [
  { root: 36.71, third: 1.1892 },
  { root: 36.71, third: 1.1892 },
  { root: 29.14, third: 1.2599 },
  { root: 32.7, third: 1.2599 },
];
const FIFTH = 1.4983;

function renderScore(out: Stereo, durationSec: number, bpm: number, sections: TrailerScoreSection[], rnd: () => number) {
  const total = out[0].length;
  const beat = 60 / bpm;
  const bar = beat * 4;
  const levelAt = (t: number) => {
    for (const s of sections) if (t >= s.startSec - 1e-6 && t < s.endSec - 1e-6) return s.level;
    return 0;
  };
  const sectionOf = (t: number) => sections.find((s) => t >= s.startSec - 1e-6 && t < s.endSec - 1e-6) || null;
  const barOf = (t: number) => SCORE_BARS[((Math.floor((t + 1e-6) / bar) % 4) + 4) % 4];

  // --- Drone and pad: continuous voices that follow the level smoothly ---
  const dronePh = [0, 0, 0];
  const droneSawPh = [0.3, 0.7];
  const droneLp = new Biquad().set('lp', 380, 0.7);
  const padVoices = [0, 1].map(() => [0, 1, 2].map(() => [rnd() * 0.5 + 0.5, rnd() * 0.5 + 0.5]));
  const padLp = [new Biquad().set('lp', 1150, 0.7), new Biquad().set('lp', 1150, 0.7)];
  const padDet = [
    [0.9965, 1.003],
    [0.998, 1.0045],
  ];
  let droneG = 0;
  let padG = 0;
  const kSmooth = 1 - Math.exp(-1 / (0.18 * TRAILER_SR));
  let lfo = 0;
  let padF = [146.83, 174.61, 220];
  for (let i = 0; i < total; i++) {
    const t = i / TRAILER_SR;
    if (i % 64 === 0) {
      const b = barOf(t);
      padF = [b.root * 4, b.root * 4 * b.third, b.root * 4 * FIFTH];
    }
    const lv = levelAt(t);
    droneG += (Math.min(1, lv) - droneG) * kSmooth;
    padG += (smooth01(lv, 2.4, 3.2) - padG) * kSmooth;
    lfo += 0.09 / TRAILER_SR;
    const breath = 0.8 + 0.2 * Math.sin(2 * Math.PI * lfo);
    dronePh[0] += 36.71 / TRAILER_SR;
    dronePh[1] += 73.42 / TRAILER_SR;
    dronePh[2] += 110.2 / TRAILER_SR;
    // The sines are felt on big speakers; the filtered saws (their harmonics up to ~400 Hz) are what a phone plays
    droneSawPh[0] += 73.42 / TRAILER_SR;
    droneSawPh[1] += 110.0 / TRAILER_SR;
    const drone =
      (Math.sin(2 * Math.PI * dronePh[0]) * 0.17 +
        Math.sin(2 * Math.PI * dronePh[1]) * 0.09 +
        Math.sin(2 * Math.PI * dronePh[2]) * 0.035 +
        droneLp.run(saw(droneSawPh[0]) * 0.6 + saw(droneSawPh[1]) * 0.4) * 0.085) *
      breath *
      droneG;
    for (let ch = 0; ch < 2; ch++) {
      let pad = 0;
      if (padG > 0.0005) {
        for (let k = 0; k < 3; k++) {
          for (let d = 0; d < 2; d++) {
            padVoices[ch][k][d] += (padF[k] * padDet[ch][d]) / TRAILER_SR;
            pad += saw(padVoices[ch][k][d]);
          }
        }
        pad = padLp[ch].run(pad / 6) * 0.17 * padG * (0.85 + 0.15 * Math.sin(2 * Math.PI * lfo * 3 + ch));
      }
      out[ch][i] += drone + pad;
    }
  }

  // --- Notes on the sixteenth-note grid ---
  const step = beat / 4;
  const steps = Math.ceil(durationSec / step);
  const pluck = (t: number, freq: number, cutoff: number, decay: number, gain: number, pan: number) => {
    const start = Math.round(t * TRAILER_SR);
    const len = Math.round(Math.min(0.5, decay * 5) * TRAILER_SR);
    const lp = new Biquad().set('lp', cutoff, 0.9);
    const [gl, gr] = panGains(pan);
    let p1 = rnd() * 0.5 + 0.5;
    let p2 = rnd() * 0.5 + 0.5;
    for (let n = 0; n < len; n++) {
      const i = start + n;
      if (i >= total) break;
      const tt = n / TRAILER_SR;
      p1 += (freq * 0.997) / TRAILER_SR;
      p2 += (freq * 1.004) / TRAILER_SR;
      const v = lp.run((saw(p1) + saw(p2)) * 0.5) * (1 - Math.exp(-tt / 0.003)) * Math.exp(-tt / decay) * gain;
      out[0][i] += gl * v;
      out[1][i] += gr * v;
    }
  };
  const drum = (t: number, gain: number, low: boolean) => {
    const start = Math.round(t * TRAILER_SR);
    const len = Math.round(0.9 * TRAILER_SR);
    const lp = new Biquad().set('lp', low ? 300 : 480, 0.7);
    const mk = noiseMakeup(low ? 300 : 480);
    let phase = 0;
    for (let n = 0; n < len; n++) {
      const i = start + n;
      if (i >= total) break;
      const tt = n / TRAILER_SR;
      const f = (low ? 46 : 68) + (low ? 14 : 52) * Math.exp(-tt / 0.022);
      phase += f / TRAILER_SR;
      const v =
        Math.tanh(
          1.2 * (Math.sin(2 * Math.PI * phase) * (1 - Math.exp(-tt / 0.002)) * Math.exp(-tt / (low ? 0.13 : 0.22)) +
            lp.run(rnd()) * mk * 0.22 * Math.exp(-tt / 0.04))
        ) *
        0.5 *
        gain;
      out[0][i] += v;
      out[1][i] += v;
    }
  };
  const snare = (t: number, gain: number, pan: number) => {
    const start = Math.round(t * TRAILER_SR);
    const len = Math.round(0.2 * TRAILER_SR);
    const bp = new Biquad().set('bp', 1850, 0.7);
    const mk = noiseMakeup(1850 / 0.7);
    const [gl, gr] = panGains(pan);
    for (let n = 0; n < len; n++) {
      const i = start + n;
      if (i >= total) break;
      const tt = n / TRAILER_SR;
      const v = bp.run(rnd()) * mk * 0.1 * Math.exp(-tt / 0.042) * gain;
      out[0][i] += gl * v;
      out[1][i] += gr * v;
    }
  };
  const arp = [0, 2, 1, 2];
  for (let s = 0; s < steps; s++) {
    const t = s * step;
    const lv = levelAt(t);
    if (lv <= 0) continue;
    const b = barOf(t);
    const inBeat = s % 4;
    const beatInBar = Math.floor(s / 4) % 4;
    // Heartbeat while the score is almost bare
    if (lv < 2.5 && beatInBar === 0 && inBeat === 0) {
      drum(t, 0.62, true);
      drum(t + 0.27, 0.42, true);
    }
    // Low pulse on eighth notes (sixteenths at the top)
    if (lv >= 2 && (inBeat % 2 === 0 || lv >= 4.5)) {
      const accent = inBeat === 0 ? 1 : inBeat === 2 ? 0.62 : 0.4;
      const g = (lv >= 3 ? 0.3 : 0.2) * accent;
      pluck(t, b.root * 2, lv >= 3 ? 1350 : 850, 0.085, g, 0);
      if (lv >= 3 && inBeat === 0) pluck(t, b.root * 4, 1500, 0.07, g * 0.5, 0);
    }
    // Drums
    if (lv >= 3 && inBeat === 0 && (lv >= 4 || beatInBar % 2 === 0)) drum(t, beatInBar === 0 ? 0.95 : 0.72, false);
    if (lv >= 5 && inBeat === 2) drum(t, 0.5, false);
    // Fast high strings
    if (lv >= 4) {
      const tones = [b.root * 8, b.root * 8 * b.third, b.root * 8 * FIFTH];
      pluck(t, tones[arp[inBeat]], 2900, 0.055, 0.105 * (inBeat === 0 ? 1.25 : 1), s % 2 === 0 ? -0.35 : 0.35);
    }
    // Snare roll that grows to the end of its stretch
    if (lv >= 5) {
      const sec = sectionOf(t);
      const p = sec ? (t - sec.startSec) / Math.max(0.1, sec.endSec - sec.startSec) : 1;
      snare(t, 0.35 + 1.25 * p, s % 2 === 0 ? -0.2 : 0.2);
    }
  }
}

// ---------------------------------------------------------------------------------------------------
// Room (Freeverb-style) and file output
// ---------------------------------------------------------------------------------------------------

function addReverb(buf: Stereo, wet: number, room = 0.84, damp = 0.22) {
  const scale = TRAILER_SR / 44100;
  const combLens = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617];
  const apLens = [556, 441, 341, 225];
  for (let ch = 0; ch < 2; ch++) {
    const spread = ch === 0 ? 0 : 23;
    const combs = combLens.map((l) => ({ buf: new Float32Array(Math.round((l + spread) * scale)), idx: 0, store: 0 }));
    const aps = apLens.map((l) => ({ buf: new Float32Array(Math.round((l + spread) * scale)), idx: 0 }));
    const src = buf[ch];
    const outCh = new Float32Array(src.length);
    for (let i = 0; i < src.length; i++) {
      const x = src[i] * 0.015;
      let acc = 0;
      for (const c of combs) {
        const y = c.buf[c.idx];
        c.store = y * (1 - damp) + c.store * damp;
        c.buf[c.idx] = x + c.store * room;
        c.idx = c.idx + 1 === c.buf.length ? 0 : c.idx + 1;
        acc += y;
      }
      for (const a of aps) {
        const bufOut = a.buf[a.idx];
        const y = -acc + bufOut;
        a.buf[a.idx] = acc + bufOut * 0.5;
        a.idx = a.idx + 1 === a.buf.length ? 0 : a.idx + 1;
        acc = y;
      }
      outCh[i] = acc;
    }
    for (let i = 0; i < src.length; i++) src[i] += outCh[i] * wet;
  }
}

function peakOf(buf: Stereo): number {
  let p = 0;
  for (const ch of buf) for (let i = 0; i < ch.length; i++) if (Math.abs(ch[i]) > p) p = Math.abs(ch[i]);
  return p;
}

export function writeStereoWav(file: string, buf: Stereo) {
  const n = buf[0].length;
  const data = Buffer.alloc(44 + n * 4);
  data.write('RIFF', 0);
  data.writeUInt32LE(36 + n * 4, 4);
  data.write('WAVEfmt ', 8);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(2, 22);
  data.writeUInt32LE(TRAILER_SR, 24);
  data.writeUInt32LE(TRAILER_SR * 4, 28);
  data.writeUInt16LE(4, 32);
  data.writeUInt16LE(16, 34);
  data.write('data', 36);
  data.writeUInt32LE(n * 4, 40);
  for (let i = 0; i < n; i++) {
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, buf[0][i])) * 32767), 44 + i * 4);
    data.writeInt16LE(Math.round(Math.max(-1, Math.min(1, buf[1][i])) * 32767), 46 + i * 4);
  }
  fs.writeFileSync(file, data);
}

export interface TrailerSoundResult {
  sfxPeak: number;
  scorePeak: number;
  /** The accents stem was written (some event had `accent` and `accentFile` was given) */
  accentWritten?: boolean;
}

/** How loud the score plays at each level, so the music grows towards the burst instead of starting full */
const SCORE_LEVEL_GAIN = [1, 0.7, 0.76, 0.85, 0.94, 1];

/** Applies the level's gain to the finished score, gliding from one section to the next (about half a second). */
function shapeScoreArc(buf: Stereo, sections: TrailerScoreSection[]) {
  const total = buf[0].length;
  const k = 1 - Math.exp(-1 / (0.16 * TRAILER_SR));
  const sorted = [...sections].sort((a, b) => a.startSec - b.startSec);
  let si = 0;
  let g = SCORE_LEVEL_GAIN[Math.max(0, Math.min(5, sorted[0]?.level ?? 1))] ?? 1;
  let target = g;
  for (let i = 0; i < total; i++) {
    if (i % 256 === 0) {
      const t = i / TRAILER_SR;
      while (si < sorted.length - 1 && t >= sorted[si].endSec - 1e-6) si++;
      const s = sorted[si];
      // Silence keeps the gain of what came before it: only its reverb tail is left there
      if (s && s.level > 0 && t >= s.startSec - 1e-6) target = SCORE_LEVEL_GAIN[Math.max(0, Math.min(5, s.level))] ?? 1;
    }
    g += (target - g) * k;
    buf[0][i] *= g;
    buf[1][i] *= g;
  }
}

/** Total silence over the given stretches: a quick fade into each one; what starts at its end is left whole. */
function applySilences(buf: Stereo, silences?: Array<{ startSec: number; endSec: number }>) {
  if (!silences?.length) return;
  const total = buf[0].length;
  const fade = Math.round(0.015 * TRAILER_SR);
  for (const s of silences) {
    const a = Math.max(0, Math.round(s.startSec * TRAILER_SR));
    const b = Math.min(total, Math.round(s.endSec * TRAILER_SR));
    if (b <= a) continue;
    for (let i = Math.max(0, a - fade); i < a; i++) {
      const g = (a - i) / fade;
      buf[0][i] *= g;
      buf[1][i] *= g;
    }
    buf[0].fill(0, a, b);
    buf[1].fill(0, a, b);
  }
}

/**
 * Writes the two stems of a trailer's sound. Both are as long as the trailer; anything still ringing at the
 * end is faded over the last 60 ms.
 */
export function renderTrailerSound(opts: {
  durationSec: number;
  bpm: number;
  events: TrailerSfxEvent[];
  sections: TrailerScoreSection[];
  sfxFile: string;
  /** Left out (no score stem is written) when the trailer has a real music track */
  scoreFile?: string;
  seed?: number;
  /** Stretches of total silence: not even the room's tail of what came before rings there */
  silences?: Array<{ startSec: number; endSec: number }>;
  /**
   * Where the accents (events with `accent`) and the clock's ticks go: the stem that does not give way to the
   * voice. Left out, they go with the other effects
   */
  accentFile?: string;
  /** The clock's sound (absent: TRAILER_TICK_VOICE_DEFAULT) */
  tickVoice?: TrailerTickVoice;
}): TrailerSoundResult {
  const total = Math.ceil(opts.durationSec * TRAILER_SR);
  const rnd = mulberry32(opts.seed ?? 31);
  const sfxMain: Stereo = [new Float32Array(total), new Float32Array(total)];
  const sfx = sfxMain;
  const acc: Stereo = [new Float32Array(total), new Float32Array(total)];
  let hasAccent = false;
  // The clock's ticks (12/12/2026): kept whole under the voice like the accents, and apart from them and from
  // the other effects, so a strong boom that brings a stem down to its ceiling does not take the clock with it
  const clock: Stereo = [new Float32Array(total), new Float32Array(total)];
  let hasClock = false;
  // Accent heartbeats (12/20/2026): own buffer so the question's boom never pulls them down to fit the ceiling
  const pulse: Stereo = [new Float32Array(total), new Float32Array(total)];
  let hasPulse = false;
  for (const e of [...opts.events].sort((a, b) => a.t - b.t)) {
    const g = e.gain ?? 1;
    const toAccents = Boolean(e.accent && opts.accentFile && e.kind !== 'pulse' && e.kind !== 'tick');
    if (toAccents) hasAccent = true;
    const sfx = toAccents ? acc : sfxMain;
    // Nothing strikes on the file's very first samples: the AAC encoder overshoots there (measured
    // +3.4 dB over the limiter's ceiling); 50 ms of air in front is enough and cannot be seen
    const t = Math.max(0.05, e.t);
    if (e.kind === 'boom') addBoom(sfx, t, g, rnd);
    else if (e.kind === 'hit') addHit(sfx, t, g, e.pan ?? 0, Boolean(e.metal), rnd);
    else if (e.kind === 'riser') addRiser(sfx, t, Math.max(0.3, e.dur ?? 1.8), g, rnd);
    else if (e.kind === 'whoosh') addWhoosh(sfx, t, g, e.pan ?? 1, rnd);
    else if (e.kind === 'braam') addBraam(sfx, t, Math.max(0.8, e.dur ?? 2.8), g, rnd);
    else if (e.kind === 'subdrop') addSubDrop(sfx, t, Math.max(0.5, e.dur ?? 1.6), g);
    else if (e.kind === 'tick') {
      if (opts.accentFile) hasClock = true;
      addTick(opts.accentFile ? clock : sfx, t, g, Boolean(e.tock), rnd, opts.tickVoice);
    }
    else if (e.kind === 'toll') addToll(sfx, t, g, rnd);
    else if (e.kind === 'pulse') {
      if (e.accent && opts.accentFile) {
        hasPulse = true;
        addPulse(pulse, t, g);
      } else {
        addPulse(sfxMain, t, g);
      }
    }
  }
  addReverb(sfx, 0.5);
  applySilences(sfx, opts.silences);
  let accentWritten = false;
  if ((hasAccent || hasClock || hasPulse) && opts.accentFile) {
    if (hasAccent) {
      addReverb(acc, 0.5);
      applySilences(acc, opts.silences);
    }
    // Never louder than the effects stem's ceiling, and the same short fade at the end
    const peak = hasAccent ? peakOf(acc) : 0;
    const k = peak > 0.92 ? 0.92 / peak : 1;
    if (hasClock) {
      // A little room only: a clock is a dry sound
      addReverb(clock, 0.16);
      applySilences(clock, opts.silences);
    }
    let kPulse = 1;
    if (hasPulse) {
      // Tight dark room so the heartbeat stays punchy and never gets ducked by the question's boom
      addReverb(pulse, 0.22);
      applySilences(pulse, opts.silences);
      const pulsePeak = peakOf(pulse);
      kPulse = pulsePeak > 0.88 ? 0.88 / pulsePeak : 1;
    }
    const fade = Math.round(0.06 * TRAILER_SR);
    acc.forEach((ch, c) => {
      for (let i = 0; i < ch.length; i++) {
        const v =
          (hasAccent ? ch[i] * k : 0) +
          (hasClock ? clock[c][i] * TRAILER_CLOCK_LEVEL : 0) +
          (hasPulse ? pulse[c][i] * kPulse : 0);
        ch[i] = Math.max(-0.98, Math.min(0.98, v)) * (i > ch.length - fade ? (ch.length - i) / fade : 1);
      }
    });
    writeStereoWav(opts.accentFile, acc);
    accentWritten = true;
  }
  const finish = (buf: Stereo, ceiling: number) => {
    const peak = peakOf(buf);
    const k = peak > ceiling ? ceiling / peak : 1;
    const fade = Math.round(0.06 * TRAILER_SR);
    for (const ch of buf) {
      for (let i = 0; i < ch.length; i++) ch[i] *= k * (i > ch.length - fade ? (ch.length - i) / fade : 1);
    }
    return peak;
  };
  const sfxPeak = finish(sfx, 0.92);
  writeStereoWav(opts.sfxFile, sfx);
  let scorePeak = 0;
  if (opts.scoreFile) {
    const score: Stereo = [new Float32Array(total), new Float32Array(total)];
    renderScore(score, opts.durationSec, opts.bpm, opts.sections, rnd);
    addReverb(score, 0.4);
    shapeScoreArc(score, opts.sections);
    applySilences(score, opts.silences);
    scorePeak = finish(score, 0.85);
    writeStereoWav(opts.scoreFile, score);
  }
  return { sfxPeak, scorePeak, accentWritten };
}

// ---------------------------------------------------------------------------------------------------
// A real music track under the trailer (the song made for it): its beat, and its place in the mix
// ---------------------------------------------------------------------------------------------------

export interface TrailerMusicAnalysis {
  /** Tempo, folded into 75–150 BPM */
  bpm: number;
  /** Time of a beat near the start of the track */
  phaseSec: number;
  /** Start of the track's loudest eight seconds */
  climaxSec: number;
  durationSec: number;
  /** How much stronger the track is on the beat than off it (1 = no beat found) */
  beatStrength: number;
}

/**
 * Finds a track's tempo, where its beats fall and where it is loudest. `x` is the track in mono.
 * The tempo comes from how the low and high energy rise (10 ms steps): a first guess by
 * autocorrelation, then the period and the phase that put the most rises on a steady grid over the
 * whole track — fine enough (0.01%) for cuts to stay on the beat for minutes.
 */
export function analyzeTrailerMusic(x: Float32Array, sr: number): TrailerMusicAnalysis {
  const hop = Math.max(1, Math.round(sr * 0.01));
  const hopSec = hop / sr;
  const n = Math.floor(x.length / hop);
  const durationSec = x.length / sr;
  const lp = new Biquad().set('lp', 160, 0.7);
  const eLow = new Float64Array(n);
  const eHigh = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let a = 0;
    let b = 0;
    for (let j = i * hop; j < (i + 1) * hop; j++) {
      const low = lp.run(x[j]);
      const high = x[j] - low;
      a += low * low;
      b += high * high;
    }
    eLow[i] = Math.log(1e-7 + a / hop);
    eHigh[i] = Math.log(1e-7 + b / hop);
  }
  const rise = new Float64Array(n);
  for (let i = 1; i < n; i++) rise[i] = Math.max(0, eLow[i] - eLow[i - 1]) + 0.6 * Math.max(0, eHigh[i] - eHigh[i - 1]);
  // Only what stands out of its own second counts, and a rise spills a little on its neighbours
  const env = new Float64Array(n);
  {
    const half = Math.round(0.5 / hopSec);
    let sum = 0;
    for (let i = 0; i < Math.min(n, half); i++) sum += rise[i];
    for (let i = 0; i < n; i++) {
      if (i + half < n) sum += rise[i + half];
      if (i - half - 1 >= 0) sum -= rise[i - half - 1];
      const mean = sum / (Math.min(n - 1, i + half) - Math.max(0, i - half) + 1);
      env[i] = Math.max(0, rise[i] - mean);
    }
    const copy = Float64Array.from(env);
    for (let i = 1; i < n - 1; i++) env[i] = 0.25 * copy[i - 1] + 0.5 * copy[i] + 0.25 * copy[i + 1];
  }
  let envMean = 0;
  for (let i = 0; i < n; i++) envMean += env[i];
  envMean = envMean / Math.max(1, n) || 1e-9;

  // First guess: autocorrelation between 60 and 180 BPM, leaning towards the middle of that range
  const acf = (lag: number) => {
    let s = 0;
    for (let i = 0; i + lag < n; i++) s += env[i] * env[i + lag];
    return s / Math.max(1, n - lag);
  };
  let bestLag = Math.round(0.6 / hopSec);
  let bestScore = -1;
  for (let lag = Math.round(60 / 180 / hopSec); lag <= Math.round(1 / hopSec); lag++) {
    const bpm = 60 / (lag * hopSec);
    const prior = Math.exp(-0.5 * Math.pow(Math.log2(bpm / 105) / 0.7, 2));
    const score = (acf(lag) + 0.5 * acf(lag * 2) + 0.25 * acf(lag * 4)) * prior;
    if (score > bestScore) {
      bestScore = score;
      bestLag = lag;
    }
  }
  // Then the exact period and phase: the steady grid that collects the most rises
  const at = (tSec: number) => {
    const p = tSec / hopSec;
    const i = Math.floor(p);
    if (i < 0 || i + 1 >= n) return 0;
    const f = p - i;
    return env[i] * (1 - f) + env[i + 1] * f;
  };
  const grid = (period: number, phase: number) => {
    let s = 0;
    let c = 0;
    for (let t = phase; t < durationSec; t += period) {
      s += at(t);
      c++;
    }
    return c ? s / c : 0;
  };
  const p0 = bestLag * hopSec;
  let period = p0;
  let phase = 0;
  let best = -1;
  for (let k = -150; k <= 150; k++) {
    const p = p0 * (1 + k * 0.0001);
    for (let ph = 0; ph < p; ph += 0.005) {
      const s = grid(p, ph);
      if (s > best) {
        best = s;
        period = p;
        phase = ph;
      }
    }
  }
  // A finer pass around the winner
  for (let k = -20; k <= 20; k++) {
    const p = period * (1 + k * 0.00001);
    for (let ph = Math.max(0, phase - 0.01); ph <= phase + 0.01; ph += 0.001) {
      const s = grid(p, ph);
      if (s > best) {
        best = s;
        period = p;
        phase = ph;
      }
    }
  }
  let bpm = 60 / period;
  while (bpm >= 150) bpm /= 2;
  while (bpm < 75) bpm *= 2;

  // Loudest eight seconds
  const step = Math.round(0.5 * sr);
  const blocks = Math.floor(x.length / step);
  const pow = new Float64Array(blocks);
  for (let i = 0; i < blocks; i++) {
    let s = 0;
    for (let j = i * step; j < (i + 1) * step; j++) s += x[j] * x[j];
    pow[i] = s / step;
  }
  let climaxSec = 0;
  let climaxPow = -1;
  for (let i = 0; i + 16 <= blocks; i++) {
    let s = 0;
    for (let j = i; j < i + 16; j++) s += pow[j];
    if (s > climaxPow) {
      climaxPow = s;
      climaxSec = i * 0.5;
    }
  }
  return {
    bpm: Number(bpm.toFixed(3)),
    phaseSec: Number((phase % (60 / bpm)).toFixed(4)),
    climaxSec,
    durationSec: Number(durationSec.toFixed(3)),
    beatStrength: Number((best / envMean).toFixed(2)),
  };
}

export interface TrailerMusicHit {
  /** Second of the track where the hit lands (its attack, read to 10 ms) */
  sec: number;
  /** How hard it lands: its jump over the moment before (dB / 10), more when it is among the song's loudest */
  strength: number;
}

/**
 * The song's own big hits (booms, war drums, orchestral stabs): where the low end jumps hard over the 300 ms
 * before it, among the loudest moments of the song. Suno songs do not keep a strict beat (the Video 30 song
 * drifted between 97 and 116 BPM after its first 24 s), so the hits are found one by one instead of from a
 * grid. At least 250 ms apart, in time order.
 */
export function findTrailerMusicHits(x: Float32Array, sr: number): TrailerMusicHit[] {
  const hop = Math.max(1, Math.round(sr * 0.01));
  const n = Math.floor(x.length / hop);
  if (n < 100) return [];
  // Low end under ~150 Hz, two one-pole stages (at the track's own rate)
  const k = Math.exp((-2 * Math.PI * 150) / sr);
  let l1 = 0;
  let l2 = 0;
  const eL = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let a = 0;
    for (let j = i * hop; j < (i + 1) * hop; j++) {
      l1 = (1 - k) * x[j] + k * l1;
      l2 = (1 - k) * l1 + k * l2;
      a += l2 * l2;
    }
    eL[i] = 10 * Math.log10(1e-12 + a / hop);
  }
  const sorted = Float64Array.from(eL).sort();
  const ref = sorted[Math.floor(sorted.length * 0.99)];
  const raw: TrailerMusicHit[] = [];
  for (let i = 30; i < n - 4; i++) {
    let prev = 0;
    for (let j = i - 30; j < i - 2; j++) prev += Math.pow(10, eL[j] / 10);
    const before = 10 * Math.log10(prev / 28 + 1e-12);
    let now = -300;
    for (let j = i; j < i + 4; j++) now = Math.max(now, eL[j]);
    const jump = now - before;
    if (jump < 9 || now < ref - 6) continue;
    raw.push({ sec: i * 0.01, strength: Number(((jump / 10) * (1 + (now - ref) / 20)).toFixed(2)) });
  }
  const kept: TrailerMusicHit[] = [];
  for (const h of raw.sort((a, b) => b.strength - a.strength)) if (!kept.some((q) => Math.abs(q.sec - h.sec) < 0.25)) kept.push(h);
  return kept.sort((a, b) => a.sec - b.sec).map((h) => ({ sec: Number(h.sec.toFixed(2)), strength: h.strength }));
}

export interface TrailerMusicDrop {
  /** Second of the track where the impact hits */
  sec: number;
  /** How much louder the track is after it than before it (dB, low end counted half again) */
  strength: number;
}

/**
 * The impacts a song builds up to (its "drops"): where it jumps from a quieter stretch into a loud one that
 * lasts. `x` is the track in mono. Up to `max` of them, at least 4 s apart, strongest first; `sec` is the
 * attack of the hit itself (the steepest rise, read to 5 ms).
 */
export function findTrailerMusicDrops(x: Float32Array, sr: number, max = 6): TrailerMusicDrop[] {
  const hop = Math.max(1, Math.round(sr * 0.05));
  const hopSec = hop / sr;
  const n = Math.floor(x.length / hop);
  if (n < 200) return [];
  const lp = new Biquad().set('lp', 220, 0.7);
  const db = new Float64Array(n);
  const dbLow = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    let a = 0;
    let b = 0;
    for (let j = i * hop; j < (i + 1) * hop; j++) {
      const v = x[j];
      const l = lp.run(v);
      a += v * v;
      b += l * l;
    }
    db[i] = 10 * Math.log10(1e-10 + a / hop);
    dbLow[i] = 10 * Math.log10(1e-10 + b / hop);
  }
  // Running sums, so the mean of any stretch is one subtraction
  const sum = new Float64Array(n + 1);
  const sumLow = new Float64Array(n + 1);
  for (let i = 0; i < n; i++) {
    sum[i + 1] = sum[i] + db[i];
    sumLow[i + 1] = sumLow[i] + dbLow[i];
  }
  const mean = (s: Float64Array, a: number, b: number) => {
    const lo = Math.max(0, a);
    const hi = Math.min(n, b);
    return hi > lo ? (s[hi] - s[lo]) / (hi - lo) : -100;
  };
  // What "loud" means in this song: its 90th percentile
  const sorted = Array.from(db).sort((p, q) => p - q);
  const loud = sorted[Math.floor(sorted.length * 0.9)];
  const after = Math.round(3 / hopSec);
  const before = Math.round(4 / hopSec);
  const gap = Math.round(0.25 / hopSec);
  const score = new Float64Array(n);
  for (let i = before; i + after < n; i++) {
    const a = mean(sum, i, i + after);
    // The impact leads into one of the song's loud stretches
    if (a < loud - 6) continue;
    // What counts is the jump that lasts (a drum hit inside a loud passage is not an impact): the attack
    // right at the hit only helps choose between two equal jumps
    const jump = a - mean(sum, i - before, i - gap);
    if (jump < 2) continue;
    const lowJump = mean(sumLow, i, i + after) - mean(sumLow, i - before, i - gap);
    const attack = db[Math.min(n - 1, i + 1)] - db[Math.max(0, i - 2)];
    score[i] = jump + 0.5 * Math.max(0, lowJump) + 0.15 * Math.max(0, Math.min(15, attack));
  }
  const candidates = Array.from(score.keys())
    .filter((i) => score[i] > 2.5)
    .sort((p, q) => score[q] - score[p]);
  const picked: Array<{ i: number; sec: number; strength: number }> = [];
  const sep = Math.round(4 / hopSec);
  const reach = Math.round(0.4 / hopSec);
  for (const i of candidates) {
    if (picked.some((p) => Math.abs(p.i - i) < sep)) continue;
    // The hit itself: the steepest rise within 0.4 s…
    let best = i;
    let bestRise = -Infinity;
    for (let k = Math.max(1, i - reach); k <= Math.min(n - 1, i + reach); k++) {
      const r = db[k] - db[k - 1];
      if (r > bestRise) {
        bestRise = r;
        best = k;
      }
    }
    // …and then to 5 ms inside that step
    const fine = Math.max(1, Math.round(sr * 0.005));
    const from = Math.max(0, (best - 1) * hop);
    const to = Math.min(x.length - fine, (best + 1) * hop);
    let prev = -100;
    let hitSample = best * hop;
    let hitRise = -Infinity;
    for (let s = from; s < to; s += fine) {
      let e = 0;
      for (let j = s; j < s + fine; j++) e += x[j] * x[j];
      const d = 10 * Math.log10(1e-10 + e / fine);
      if (s > from && d - prev > hitRise) {
        hitRise = d - prev;
        hitSample = s;
      }
      prev = d;
    }
    picked.push({ i, sec: hitSample / sr, strength: score[i] });
    if (picked.length >= max) break;
  }
  return picked.map((p) => ({ sec: Number(p.sec.toFixed(3)), strength: Number(p.strength.toFixed(2)) }));
}

/**
 * How loud the trailer's music plays at each level (RMS of the section, in dBFS, before the mix): silent in
 * the black after the burst, full in the burst. A song has dynamics of its own — a quiet opening, a loud
 * ending — that rarely match the trailer's; each section is brought to its level's loudness, so the voice
 * keeps the same margin over any song.
 */
const MUSIC_LEVEL_DB = [-120, -21, -19.5, -17.5, -16, -13.5];

/**
 * Makes the stretch of a music track that plays under a trailer follow the trailer: its loudest eight
 * seconds are brought to `targetRmsDb`, then each section is turned up or down to its level's loudness
 * (down to silence in a few hundredths of a second, back up in a fifth), and the stem is written at
 * 48 kHz stereo.
 * `left` and `right` are the stretch already cut and at 48 kHz. Returns the stem's peak.
 */
/**
 * Extends a stereo music track to cover `totalSamples` without trailing silence (Raydel 12/31/2026:
 * "la música de todos los verticales debe llegar hasta el final, con fundido en el último segundo").
 *
 * When the usable active music (above -45 dBFS) is shorter than `totalSamples`, trims any trailing
 * silence/natural fade-out and loops a body segment with an equal-power cosine/sine crossfade (up to 3.0 s)
 * until `totalSamples` is completely covered.
 */
export function extendMusicToDuration(
  left: Float32Array,
  right: Float32Array,
  totalSamples: number,
  sr = TRAILER_SR
): Stereo {
  const total = Math.max(0, Math.ceil(totalSamples));
  const outL = new Float32Array(total);
  const outR = new Float32Array(total);
  const srcLen = Math.min(left.length, right.length);
  if (total === 0 || srcLen === 0) return [outL, outR];

  // Detect first AND last active musical sample (0.25 s windows with stereo RMS >= -45 dBFS ~= 0.00562)
  // Skeptic R1 #3: finding `activeStart` prevents a silent intro from ever being chosen as `loopStart`!
  const win = Math.max(1, Math.round(0.25 * sr));
  const activeThresh = Math.pow(10, -45 / 20);
  let activeStart = -1;
  for (let start = 0; start < srcLen; start += win) {
    const end = Math.min(srcLen, start + win);
    let sumSq = 0;
    for (let j = start; j < end; j++) {
      const m = 0.5 * (left[j] + right[j]);
      sumSq += m * m;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, end - start));
    if (rms >= activeThresh) {
      activeStart = start;
      break;
    }
  }
  if (activeStart < 0) return [outL, outR];

  let activeEnd = 0;
  for (let end = srcLen; end > activeStart; end -= win) {
    const start = Math.max(activeStart, end - win);
    let sumSq = 0;
    for (let j = start; j < end; j++) {
      const m = 0.5 * (left[j] + right[j]);
      sumSq += m * m;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, end - start));
    if (rms >= activeThresh) {
      activeEnd = end;
      break;
    }
  }

  // Completely silent input: return zeros safely without looping
  if (activeEnd <= activeStart) return [outL, outR];

  // If active music already reaches or exceeds `total`, copy directly without looping
  if (activeEnd >= total) {
    outL.set(left.subarray(0, total));
    outR.set(right.subarray(0, total));
    return [outL, outR];
  }

  // If the song faded out before `srcLen`, back off slightly (up to 0.6 s) to trim the fade tail before looping
  let usableEnd = activeEnd;
  const hadNaturalFade = srcLen - activeEnd >= Math.round(0.5 * sr);
  if (hadNaturalFade) {
    const trimBack = Math.round(0.6 * sr);
    const activeSpan0 = activeEnd - activeStart;
    const minKeep = activeStart + Math.min(activeSpan0, Math.max(Math.round(4 * sr), Math.floor(activeSpan0 * 0.6)));
    usableEnd = Math.max(minKeep, activeEnd - trimBack);
  }

  // Copy initial full pass [0 .. usableEnd)
  const firstCopy = Math.min(total, usableEnd);
  outL.set(left.subarray(0, firstCopy));
  outR.set(right.subarray(0, firstCopy));
  let written = firstCopy;

  // Skeptic R2 #2: pick the longest CONTINUOUS active musical segment (every 0.25s window >= -45 dBFS)
  // inside [activeStart .. usableEnd) so a mid-song pause (e.g. silent gap at 3..8s) is NEVER repeated into the tail!
  let bestRunStart = activeStart;
  let bestRunEnd = usableEnd;
  let bestRunLen = 0;
  let curRunStart = -1;
  for (let s = activeStart; s < usableEnd; s += win) {
    const e = Math.min(usableEnd, s + win);
    let sumSq = 0;
    for (let j = s; j < e; j++) {
      const m = 0.5 * (left[j] + right[j]);
      sumSq += m * m;
    }
    const rms = Math.sqrt(sumSq / Math.max(1, e - s));
    if (rms >= activeThresh) {
      if (curRunStart < 0) curRunStart = s;
      const runLen = e - curRunStart;
      if (runLen > bestRunLen) {
        bestRunLen = runLen;
        bestRunStart = curRunStart;
        bestRunEnd = e;
      }
    } else {
      curRunStart = -1;
    }
  }
  const loopStart = bestRunLen >= win ? bestRunStart : activeStart;
  const loopEnd = bestRunLen >= win ? bestRunEnd : usableEnd;
  const bodyLen = Math.max(1, loopEnd - loopStart);
  const xfade = Math.min(Math.round(3.0 * sr), Math.floor(bodyLen * 0.25), Math.floor(written * 0.5));
  const stepAdvance = Math.max(1, bodyLen - xfade);

  while (written < total) {
    // Equal-power crossfade at the splice boundary [written - xfade .. written)
    if (xfade > 0) {
      const spliceStart = written - xfade;
      for (let i = 0; i < xfade; i++) {
        const t = (i + 0.5) / xfade;
        const fadeOutG = Math.cos(0.5 * Math.PI * t);
        const fadeInG = Math.sin(0.5 * Math.PI * t);
        const dst = spliceStart + i;
        const src = loopStart + i;
        outL[dst] = outL[dst] * fadeOutG + left[src] * fadeInG;
        outR[dst] = outR[dst] * fadeOutG + right[src] * fadeInG;
      }
    }
    // Copy remaining body samples [loopStart + xfade .. usableEnd)
    const copyLen = Math.min(stepAdvance, total - written);
    const srcOffset = loopStart + xfade;
    outL.set(left.subarray(srcOffset, srcOffset + copyLen), written);
    outR.set(right.subarray(srcOffset, srcOffset + copyLen), written);
    written += copyLen;
  }

  return [outL, outR];
}

export function writeTrailerMusicStem(opts: {
  left: Float32Array;
  right: Float32Array;
  durationSec: number;
  sections: TrailerScoreSection[];
  file: string;
  targetRmsDb?: number;
  /** Final fade-out duration in seconds (default 1.0 s per Raydel's vertical music rule). */
  fadeOutSec?: number;
}): number {
  const total = Math.ceil(opts.durationSec * TRAILER_SR);
  const buf: Stereo = extendMusicToDuration(opts.left, opts.right, total, TRAILER_SR);
  // Level: the loudest eight seconds decide
  const win = 8 * TRAILER_SR;
  const step = TRAILER_SR / 2;
  let loud = 0;
  for (let i = 0; i + step <= total; i += step) {
    let s = 0;
    let c = 0;
    for (let j = i; j < Math.min(total, i + win); j++) {
      const m = 0.5 * (buf[0][j] + buf[1][j]);
      s += m * m;
      c++;
    }
    if (c >= step) loud = Math.max(loud, Math.sqrt(s / c));
  }
  let k = loud > 1e-5 ? Math.pow(10, (opts.targetRmsDb ?? -14) / 20) / loud : 1;
  const peak0 = peakOf(buf);
  if (peak0 * k > 0.9) k = 0.9 / peak0;
  // The trailer's arc: one gain per section, from how loud the song is there and how loud it should be
  const sorted = [...opts.sections].sort((a, b) => a.startSec - b.startSec);
  const gainOf = sorted.map((sec) => {
    const level = Math.max(0, Math.min(5, sec.level));
    if (level === 0) return 0;
    const a = Math.max(0, Math.floor(sec.startSec * TRAILER_SR));
    const b = Math.min(total, Math.ceil(sec.endSec * TRAILER_SR));
    let sum = 0;
    for (let j = a; j < b; j++) {
      const m = 0.5 * (buf[0][j] + buf[1][j]) * k;
      sum += m * m;
    }
    const rms = b > a ? Math.sqrt(sum / (b - a)) : 0;
    if (rms < 1e-4) return 1;
    // Never more than 5 dB up (a bare passage stays bare) nor more than 12 dB down
    return Math.max(0.25, Math.min(1.8, Math.pow(10, MUSIC_LEVEL_DB[level] / 20) / rms));
  });
  const up = 1 - Math.exp(-1 / (0.07 * TRAILER_SR));
  const down = 1 - Math.exp(-1 / (0.012 * TRAILER_SR));
  let si = 0;
  let target = gainOf[0] ?? 1;
  let g = target;
  const fadeIn = Math.round(0.03 * TRAILER_SR);
  const fadeOutSec = typeof opts.fadeOutSec === 'number' && Number.isFinite(opts.fadeOutSec) && opts.fadeOutSec >= 0 ? opts.fadeOutSec : 1.0;
  const fadeOut = Math.min(total, Math.round(fadeOutSec * TRAILER_SR));
  for (let i = 0; i < total; i++) {
    if (i % 128 === 0) {
      const t = i / TRAILER_SR;
      while (si < sorted.length - 1 && t >= sorted[si].endSec - 1e-6) si++;
      if (sorted[si] && t >= sorted[si].startSec - 1e-6) target = gainOf[si];
    }
    // Only the cut to silence is abrupt; between two playing sections the gain glides
    g += (target - g) * (target === 0 ? down : up);
    const edge = (i < fadeIn ? i / fadeIn : 1) * (fadeOut > 0 && i > total - fadeOut ? (total - i) / fadeOut : 1);
    buf[0][i] *= k * g * edge;
    buf[1][i] *= k * g * edge;
  }
  writeStereoWav(opts.file, buf);
  return peakOf(buf);
}
