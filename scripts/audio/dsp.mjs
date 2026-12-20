/**
 * Tiny offline DSP toolkit for the NovaForge sound set (zero dependencies).
 *
 * Everything renders into stereo Float32 buffers at {@link SR}. All randomness
 * comes from a seeded PRNG so a regenerate is byte-reproducible. The primitives
 * are deliberately the classic studio building blocks — band-limited
 * oscillators, a modulation-stable state-variable filter, envelopes, FM
 * operators, a Freeverb-style reverb, ping-pong delay, chorus, saturation and a
 * look-ahead limiter — so the sound design in `gen-audio.mjs` can read like a
 * synth patch sheet.
 */

/** Sample rate (Hz). 48 kHz is the native Opus/Vorbis/WebAudio rate. */
export const SR = 48000;
export const TAU = Math.PI * 2;

/* --------------------------------- random --------------------------------- */

/** Seeded mulberry32 PRNG → () => [0, 1). */
export function rng(seed = 1) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* --------------------------------- buffers -------------------------------- */

/** A stereo buffer of `sec` seconds. */
export function stereo(sec) {
  const n = Math.max(1, Math.ceil(sec * SR));
  return { L: new Float32Array(n), R: new Float32Array(n), length: n };
}

/** A mono buffer of `sec` seconds. */
export function mono(sec) {
  return new Float32Array(Math.max(1, Math.ceil(sec * SR)));
}

/**
 * Mix a mono source into a stereo bus at `atSec`, with gain and constant-power
 * pan (-1 left … +1 right). Out-of-range samples are dropped.
 */
export function place(bus, src, atSec = 0, gain = 1, pan = 0) {
  const off = Math.round(atSec * SR);
  const p = (Math.max(-1, Math.min(1, pan)) + 1) * 0.25 * Math.PI;
  const gl = Math.cos(p) * gain * Math.SQRT2;
  const gr = Math.sin(p) * gain * Math.SQRT2;
  for (let i = 0; i < src.length; i++) {
    const j = i + off;
    if (j < 0 || j >= bus.length) continue;
    bus.L[j] += src[i] * gl;
    bus.R[j] += src[i] * gr;
  }
}

/** Mix a stereo source into a stereo bus at `atSec` with gain. */
export function placeStereo(bus, src, atSec = 0, gain = 1) {
  const off = Math.round(atSec * SR);
  for (let i = 0; i < src.length; i++) {
    const j = i + off;
    if (j < 0 || j >= bus.length) continue;
    bus.L[j] += src.L[i] * gain;
    bus.R[j] += src.R[i] * gain;
  }
}

/* ------------------------------- oscillators ------------------------------ */

/** PolyBLEP residual for band-limited discontinuities. */
function blep(t, dt) {
  if (t < dt) {
    t /= dt;
    return t + t - t * t - 1;
  }
  if (t > 1 - dt) {
    t = (t - 1) / dt;
    return t * t + t + t + 1;
  }
  return 0;
}

/**
 * Render an oscillator into a new mono buffer.
 * @param {'sine'|'saw'|'square'|'tri'} type
 * @param {number|((t:number)=>number)} freq Hz, constant or a function of time.
 * @param {number} sec Duration.
 * @param {{phase?:number, pw?:number}} [o]
 */
export function osc(type, freq, sec, o = {}) {
  const out = mono(sec);
  const f = typeof freq === 'function' ? freq : () => freq;
  let ph = o.phase ?? 0;
  const pw = o.pw ?? 0.5;
  let triState = 0;
  for (let i = 0; i < out.length; i++) {
    const t = i / SR;
    const dt = Math.max(1e-6, f(t) / SR);
    let s;
    switch (type) {
      case 'sine':
        s = Math.sin(TAU * ph);
        break;
      case 'saw':
        s = 2 * ph - 1 - blep(ph, dt);
        break;
      case 'square': {
        s = ph < pw ? 1 : -1;
        s += blep(ph, dt);
        s -= blep((ph + 1 - pw) % 1, dt);
        break;
      }
      case 'tri': {
        // Leaky-integrated band-limited square.
        let sq = ph < 0.5 ? 1 : -1;
        sq += blep(ph, dt);
        sq -= blep((ph + 0.5) % 1, dt);
        triState = dt * 4 * sq + (1 - dt * 0.5) * triState;
        s = triState;
        break;
      }
      default:
        s = 0;
    }
    out[i] = s;
    ph += dt;
    if (ph >= 1) ph -= Math.floor(ph);
  }
  return out;
}

/** A detuned stack of saws (classic supersaw), normalized. */
export function supersaw(freq, sec, voices = 5, detuneCents = 14, seed = 7) {
  const r = rng(seed);
  const out = mono(sec);
  for (let v = 0; v < voices; v++) {
    const spread = voices === 1 ? 0 : (v / (voices - 1)) * 2 - 1;
    const ratio = Math.pow(2, (spread * detuneCents) / 1200);
    const f = typeof freq === 'function' ? (t) => freq(t) * ratio : freq * ratio;
    const s = osc('saw', f, sec, { phase: r() });
    for (let i = 0; i < out.length; i++) out[i] += s[i] / Math.sqrt(voices);
  }
  return out;
}

/** White noise (seeded). */
export function noise(sec, seed = 3) {
  const r = rng(seed);
  const out = mono(sec);
  for (let i = 0; i < out.length; i++) out[i] = r() * 2 - 1;
  return out;
}

/**
 * Two-operator FM voice: carrier at `freq`, modulator at `freq*ratio`, with a
 * decaying modulation index — bells, crystals, metallic pings.
 */
export function fm(freq, sec, { ratio = 3.5, index = 4, indexDecay = 0.4, feedback = 0 } = {}) {
  const out = mono(sec);
  let pc = 0;
  let pm = 0;
  let last = 0;
  const f = typeof freq === 'function' ? freq : () => freq;
  for (let i = 0; i < out.length; i++) {
    const t = i / SR;
    const fc = f(t);
    const idx = index * Math.exp(-t / Math.max(1e-4, indexDecay));
    const m = Math.sin(TAU * pm + feedback * last);
    last = m;
    out[i] = Math.sin(TAU * pc + idx * m);
    pc += fc / SR;
    pm += (fc * ratio) / SR;
    if (pc > 1) pc -= 1;
    if (pm > 1) pm -= 1;
  }
  return out;
}

/* -------------------------------- envelopes ------------------------------- */

/** Multiply a buffer by an envelope function env(t, i). In place. */
export function shape(buf, env) {
  for (let i = 0; i < buf.length; i++) buf[i] *= env(i / SR, i);
  return buf;
}

/** ADSR envelope function (times in seconds; `len` = gate length). */
export function adsr(a, d, s, r, len) {
  return (t) => {
    let g;
    if (t < a) g = t / a;
    else if (t < a + d) g = 1 - (1 - s) * ((t - a) / d);
    else g = s;
    if (t > len) g = (t < len + r ? 1 - (t - len) / r : 0) * levelAt(len);
    return Math.max(0, g);
  };
  function levelAt(t) {
    if (t < a) return t / a;
    if (t < a + d) return 1 - (1 - s) * ((t - a) / d);
    return s;
  }
}

/** Percussive envelope: linear attack then exponential decay (tau seconds). */
export function perc(attack, tau, len = Infinity) {
  return (t) => {
    const a = t < attack ? t / attack : 1;
    const tail = len !== Infinity && t > len - 0.01 ? Math.max(0, (len - t) / 0.01) : 1;
    return a * Math.exp(-Math.max(0, t - attack) / tau) * tail;
  };
}

/** Exponential glide between two values over `sec` (for pitch sweeps). */
export function glide(from, to, sec, curve = 1) {
  return (t) => {
    const x = Math.min(1, t / sec);
    const k = Math.pow(x, curve);
    return from * Math.pow(to / from, k);
  };
}

/** Linear ramp between two values over `sec`. */
export function ramp(from, to, sec) {
  return (t) => from + (to - from) * Math.min(1, t / sec);
}

/* --------------------------------- filters -------------------------------- */

/**
 * Cytomic/Simper TPT state-variable filter — stable under fast modulation.
 * @param {Float32Array} buf Input (filtered in place).
 * @param {'lp'|'hp'|'bp'|'notch'} mode
 * @param {number|((t:number)=>number)} cutoff Hz.
 * @param {number} q Resonance (0.5 = gentle, 5+ = sharp).
 */
export function svf(buf, mode, cutoff, q = 0.707) {
  const fc = typeof cutoff === 'function' ? cutoff : () => cutoff;
  let ic1 = 0;
  let ic2 = 0;
  const k = 1 / q;
  for (let i = 0; i < buf.length; i++) {
    const f = Math.min(SR * 0.45, Math.max(10, fc(i / SR)));
    const g = Math.tan((Math.PI * f) / SR);
    const a1 = 1 / (1 + g * (g + k));
    const a2 = g * a1;
    const a3 = g * a2;
    const v0 = buf[i];
    const v3 = v0 - ic2;
    const v1 = a1 * ic1 + a2 * v3;
    const v2 = ic2 + a2 * ic1 + a3 * v3;
    ic1 = 2 * v1 - ic1;
    ic2 = 2 * v2 - ic2;
    let y;
    if (mode === 'lp') y = v2;
    else if (mode === 'hp') y = v0 - k * v1 - v2;
    else if (mode === 'bp') y = v1;
    else y = v0 - k * v1;
    buf[i] = y;
  }
  return buf;
}

/** One-pole DC blocker / gentle high-pass. In place. */
export function dcBlock(buf, hz = 20) {
  const r = Math.exp((-TAU * hz) / SR);
  let x1 = 0;
  let y1 = 0;
  for (let i = 0; i < buf.length; i++) {
    const y = buf[i] - x1 + r * y1;
    x1 = buf[i];
    y1 = y;
    buf[i] = y;
  }
  return buf;
}

/* --------------------------------- effects -------------------------------- */

/** Soft saturation (tanh) with drive. In place. */
export function drive(buf, amount = 2) {
  const n = Math.tanh(amount);
  for (let i = 0; i < buf.length; i++) buf[i] = Math.tanh(buf[i] * amount) / n;
  return buf;
}

/** Apply a mono effect to both channels of a stereo buffer. */
export function eachChannel(st, fx) {
  fx(st.L);
  fx(st.R);
  return st;
}

/**
 * Freeverb-style stereo reverb (8 damped combs + 4 allpasses per side), wet
 * only. Returns a new stereo buffer of the input length + `tailSec`.
 */
export function reverb(src, { room = 0.84, damp = 0.35, width = 1, tailSec = 2.5, preDelay = 0.012 } = {}) {
  const combs = [1116, 1188, 1277, 1356, 1422, 1491, 1557, 1617];
  const aps = [556, 441, 341, 225];
  const scale = SR / 44100;
  const n = src.length + Math.ceil(tailSec * SR);
  const out = stereo(n / SR);
  const pre = Math.round(preDelay * SR);
  for (const [ch, spread] of [
    ['L', 0],
    ['R', 23],
  ]) {
    const inp = src[ch] ?? src;
    const combBufs = combs.map((c) => new Float32Array(Math.round((c + spread) * scale)));
    const combIdx = combs.map(() => 0);
    const combStore = combs.map(() => 0);
    const apBufs = aps.map((a) => new Float32Array(Math.round((a + spread) * scale)));
    const apIdx = aps.map(() => 0);
    const o = out[ch];
    for (let i = 0; i < n; i++) {
      const j = i - pre;
      const x = j >= 0 && j < src.length ? (inp[j] ?? 0) * 0.015 : 0;
      let acc = 0;
      for (let c = 0; c < combBufs.length; c++) {
        const b = combBufs[c];
        const y = b[combIdx[c]];
        combStore[c] = y * (1 - damp) + combStore[c] * damp;
        b[combIdx[c]] = x + combStore[c] * room;
        combIdx[c] = (combIdx[c] + 1) % b.length;
        acc += y;
      }
      for (let a = 0; a < apBufs.length; a++) {
        const b = apBufs[a];
        const bo = b[apIdx[a]];
        b[apIdx[a]] = acc + bo * 0.5;
        acc = bo - acc;
        apIdx[a] = (apIdx[a] + 1) % b.length;
      }
      o[i] = acc;
    }
  }
  if (width < 1) {
    for (let i = 0; i < n; i++) {
      const m = (out.L[i] + out.R[i]) * 0.5;
      out.L[i] = m + (out.L[i] - m) * width;
      out.R[i] = m + (out.R[i] - m) * width;
    }
  }
  return out;
}

/** Stereo ping-pong delay (wet only), length = input + tail. */
export function pingPong(src, { time = 0.25, feedback = 0.45, damp = 3500, tailSec = 2 } = {}) {
  const n = src.length + Math.ceil(tailSec * SR);
  const out = stereo(n / SR);
  const d = Math.round(time * SR);
  const bl = new Float32Array(d);
  const br = new Float32Array(d);
  let idx = 0;
  let lpL = 0;
  let lpR = 0;
  const a = Math.exp((-TAU * damp) / SR);
  for (let i = 0; i < n; i++) {
    const inL = i < src.length ? src.L[i] : 0;
    const inR = i < src.length ? src.R[i] : 0;
    const yl = bl[idx];
    const yr = br[idx];
    lpL = yl * (1 - a) + lpL * a;
    lpR = yr * (1 - a) + lpR * a;
    // Cross-feed: left echoes feed the right line and vice versa.
    bl[idx] = (inL + inR) * 0.5 + lpR * feedback;
    br[idx] = lpL * feedback;
    out.L[i] = yl;
    out.R[i] = yr;
    idx = (idx + 1) % d;
  }
  return out;
}

/** Stereo chorus from a mono source (two modulated delay taps). */
export function chorus(src, { rate = 0.35, depth = 0.004, base = 0.012, mix = 0.5 } = {}) {
  const out = stereo(src.length / SR);
  const maxD = Math.ceil((base + depth) * SR) + 2;
  for (let i = 0; i < src.length; i++) {
    const t = i / SR;
    for (const [ch, ph] of [
      ['L', 0],
      ['R', Math.PI / 2],
    ]) {
      const dly = (base + depth * Math.sin(TAU * rate * t + ph)) * SR;
      const p = i - dly;
      const i0 = Math.floor(p);
      const fr = p - i0;
      const a = i0 >= 0 && i0 < src.length ? src[i0] : 0;
      const b = i0 + 1 >= 0 && i0 + 1 < src.length ? src[i0 + 1] : 0;
      out[ch][i] = src[i] * (1 - mix) + (a + (b - a) * fr) * mix;
    }
  }
  void maxD;
  return out;
}

/* --------------------------------- mastering ------------------------------ */

/** Peak of a stereo buffer. */
export function peakOf(st) {
  let m = 0;
  for (let i = 0; i < st.length; i++) m = Math.max(m, Math.abs(st.L[i]), Math.abs(st.R[i]));
  return m;
}

/** RMS of a stereo buffer (over its non-silent part). */
export function rmsOf(st) {
  let s = 0;
  let c = 0;
  for (let i = 0; i < st.length; i++) {
    const v = (st.L[i] * st.L[i] + st.R[i] * st.R[i]) * 0.5;
    if (v > 1e-8) {
      s += v;
      c++;
    }
  }
  return c ? Math.sqrt(s / c) : 0;
}

/** Scale a stereo buffer by a gain. In place. */
export function gainStereo(st, g) {
  for (let i = 0; i < st.length; i++) {
    st.L[i] *= g;
    st.R[i] *= g;
  }
  return st;
}

/**
 * Look-ahead peak limiter (stereo-linked). Keeps transients clean while letting
 * the mix sit loud. In place.
 */
export function limit(st, ceiling = 0.89, releaseSec = 0.08, lookSec = 0.004) {
  const look = Math.max(1, Math.round(lookSec * SR));
  const rel = Math.exp(-1 / (releaseSec * SR));
  const n = st.length;
  // Required gain per sample, then a running min over the look-ahead window.
  const need = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const p = Math.max(Math.abs(st.L[i]), Math.abs(st.R[i]));
    need[i] = p > ceiling ? ceiling / p : 1;
  }
  let g = 1;
  const outL = new Float32Array(n);
  const outR = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    let target = 1;
    for (let k = 0; k <= look && i + k < n; k++) target = Math.min(target, need[i + k]);
    g = target < g ? target : target + (g - target) * rel;
    outL[i] = st.L[i] * g;
    outR[i] = st.R[i] * g;
  }
  st.L.set(outL);
  st.R.set(outR);
  return st;
}

/** Fade in/out edges (seconds) to kill clicks. In place. */
export function fadeEdges(st, inSec = 0.002, outSec = 0.02) {
  const fi = Math.round(inSec * SR);
  const fo = Math.round(outSec * SR);
  for (let i = 0; i < fi && i < st.length; i++) {
    st.L[i] *= i / fi;
    st.R[i] *= i / fi;
  }
  for (let i = 0; i < fo && i < st.length; i++) {
    const j = st.length - 1 - i;
    st.L[j] *= i / fo;
    st.R[j] *= i / fo;
  }
  return st;
}

/** Trim trailing near-silence (keeps `padSec` after the last audible sample). */
export function trimTail(st, threshold = 0.0006, padSec = 0.02) {
  let last = st.length - 1;
  while (last > 0 && Math.abs(st.L[last]) < threshold && Math.abs(st.R[last]) < threshold) last--;
  const n = Math.min(st.length, last + Math.round(padSec * SR));
  return { L: st.L.slice(0, n), R: st.R.slice(0, n), length: n };
}

/**
 * Fold a rendered loop's tail (everything past `loopSec`) back onto its start,
 * so reverb/delay/release tails carry across the loop point — the standard way
 * to make a seamless loop from a linear render.
 */
export function foldLoop(st, loopSec) {
  const n = Math.round(loopSec * SR);
  const out = { L: st.L.slice(0, n), R: st.R.slice(0, n), length: n };
  for (let i = n; i < st.length; i++) {
    const j = (i - n) % n;
    out.L[j] += st.L[i];
    out.R[j] += st.R[i];
  }
  return out;
}

/* ---------------------------------- output -------------------------------- */

/** Encode a stereo (or downmixed mono) buffer as a 16-bit PCM WAV. */
export function toWav(st, channels = 2) {
  const n = st.length;
  const bytes = n * channels * 2;
  const b = Buffer.alloc(44 + bytes);
  b.write('RIFF', 0, 'latin1');
  b.writeUInt32LE(36 + bytes, 4);
  b.write('WAVE', 8, 'latin1');
  b.write('fmt ', 12, 'latin1');
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(channels, 22);
  b.writeUInt32LE(SR, 24);
  b.writeUInt32LE(SR * channels * 2, 28);
  b.writeUInt16LE(channels * 2, 32);
  b.writeUInt16LE(16, 34);
  b.write('data', 36, 'latin1');
  b.writeUInt32LE(bytes, 40);
  let o = 44;
  const clamp = (v) => Math.max(-1, Math.min(1, v));
  for (let i = 0; i < n; i++) {
    if (channels === 1) {
      b.writeInt16LE(Math.round(clamp((st.L[i] + st.R[i]) * 0.5) * 32767), o);
      o += 2;
    } else {
      b.writeInt16LE(Math.round(clamp(st.L[i]) * 32767), o);
      b.writeInt16LE(Math.round(clamp(st.R[i]) * 32767), o + 2);
      o += 4;
    }
  }
  return b;
}

/* ---------------------------------- music --------------------------------- */

/** MIDI note number → Hz. */
export function mtof(m) {
  return 440 * Math.pow(2, (m - 69) / 12);
}

/** Note name (e.g. "D3", "Bb2", "F#4") → MIDI number. */
export function note(name) {
  const m = /^([A-G])(#|b)?(-?\d)$/.exec(name);
  if (!m) throw new Error(`bad note ${name}`);
  const base = { C: 0, D: 2, E: 4, F: 5, G: 7, A: 9, B: 11 }[m[1]];
  const acc = m[2] === '#' ? 1 : m[2] === 'b' ? -1 : 0;
  return base + acc + (Number(m[3]) + 1) * 12;
}
