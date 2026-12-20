#!/usr/bin/env node
/**
 * NovaForge sound set — offline synthesis of every SFX cue and both music loops.
 *
 * Replaces the old sine-tone placeholders (`gen-placeholder-audio.mjs` /
 * `gen-placeholder-music.mjs`) with a properly designed, mixed and mastered set
 * built from the studio primitives in `audio/dsp.mjs`: layered transients, FM
 * crystal bells, filtered-noise whooshes, supersaw pads, a drum kit, stereo
 * reverb/delay and a look-ahead limiter. Two composed, seamless loops (base
 * "nebula forge" ambience at 88 BPM; a driving 124 BPM free-spins track) share
 * a D-minor progression so the cross-fade between them is musical.
 *
 * Output: `frontend/public/audio/<name>.{webm,mp3}` and
 * `frontend/public/audio/music/<loop>.{webm,mp3}` — WebM/Vorbis first (exactly
 * the codec Howler probes for "webm"), MP3 as the universal fallback. Needs
 * `ffmpeg` (libvorbis + libmp3lame) on PATH; deterministic (seeded) synthesis.
 *
 *     node scripts/gen-audio.mjs            # everything
 *     node scripts/gen-audio.mjs win spin   # only the named cues
 *
 * A composer's/sound designer's final files are still a pure drop-in: keep the
 * names in `frontend/src/core/sound.ts` (SOUND_SOURCES / MUSIC_SOURCES).
 */
import { mkdirSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { dirname, resolve, join } from 'node:path';
import {
  SR,
  rng,
  stereo,
  mono,
  place,
  placeStereo,
  osc,
  supersaw,
  noise,
  fm,
  shape,
  adsr,
  perc,
  glide,
  ramp,
  svf,
  dcBlock,
  drive,
  reverb,
  pingPong,
  chorus,
  rmsOf,
  gainStereo,
  limit,
  fadeEdges,
  trimTail,
  foldLoop,
  toWav,
  mtof,
  note,
} from './audio/dsp.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUT = resolve(ROOT, 'frontend/public/audio');

/* ============================== instruments =============================== */

/** Mix helper: sum mono buffers (length = longest). */
function sum(...bufs) {
  const out = new Float32Array(Math.max(...bufs.map((b) => b.length)));
  for (const b of bufs) for (let i = 0; i < b.length; i++) out[i] += b[i];
  return out;
}

/** Scale a mono buffer. In place. */
function gain(buf, g) {
  for (let i = 0; i < buf.length; i++) buf[i] *= g;
  return buf;
}

/** FM crystal bell: bright inharmonic strike that rings out. */
function bell(freq, sec = 1.6, { ratio = 3.5, index = 5, bright = 0.35, tau = 0.5 } = {}) {
  const body = fm(freq, sec, { ratio, index, indexDecay: bright });
  const shimmer = fm(freq * 2.01, sec, { ratio: 1.41, index: 2, indexDecay: bright * 0.6 });
  const out = sum(body, gain(shimmer, 0.35));
  return shape(out, perc(0.002, tau, sec));
}

/** Soft sine "glass" ping (no FM) for delicate UI and tick cues. */
function glass(freq, sec = 0.4, tau = 0.12) {
  const a = osc('sine', freq, sec);
  const b = gain(osc('sine', freq * 2.76, sec), 0.25);
  const c = gain(osc('sine', freq * 5.4, sec), 0.08);
  return shape(sum(a, b, c), perc(0.001, tau, sec));
}

/** Plucked synth (square+saw through an enveloped low-pass). */
function pluck(freq, sec = 0.5, { cutoff = 3200, tau = 0.16, q = 1.2 } = {}) {
  const s = sum(osc('square', freq, sec, { pw: 0.32 }), gain(osc('saw', freq * 1.003, sec), 0.6));
  svf(s, 'lp', (t) => 280 + cutoff * Math.exp(-t / (tau * 0.7)), q);
  return shape(s, perc(0.002, tau, sec));
}

/** Kick drum: pitch-dropping sine body + click. */
function kick(sec = 0.5, { punch = 1, low = 46 } = {}) {
  const body = osc('sine', glide(165 * punch, low, 0.11, 0.6), sec);
  shape(body, perc(0.001, 0.2, sec));
  const click = svf(noise(0.02, 11), 'hp', 2500, 0.7);
  shape(click, perc(0.0005, 0.004));
  return drive(sum(body, gain(click, 0.35)), 1.6);
}

/** Snare/clap-ish noise burst with tonal body. */
function snare(sec = 0.35, seed = 21) {
  const n = svf(noise(sec, seed), 'bp', 1900, 0.8);
  shape(n, perc(0.001, 0.07, sec));
  const tone = shape(osc('sine', glide(240, 180, 0.05), sec), perc(0.001, 0.05, sec));
  return sum(gain(n, 1.3), gain(tone, 0.5));
}

/** Hand clap: three staggered noise flams and a tail. */
function clap(sec = 0.45, seed = 33) {
  const out = mono(sec);
  for (const [at, tau] of [
    [0, 0.008],
    [0.011, 0.008],
    [0.022, 0.09],
  ]) {
    const b = svf(noise(sec, seed + at * 1000), 'bp', 1400, 1.1);
    shape(b, perc(0.0005, tau, sec));
    const o = Math.round(at * SR);
    for (let i = 0; i + o < out.length; i++) out[i + o] += b[i];
  }
  return out;
}

/** Hi-hat (closed by default; `open` lengthens the decay). */
function hat(open = false, seed = 41) {
  const sec = open ? 0.35 : 0.08;
  const n = svf(noise(sec, seed), 'hp', 7200, 0.8);
  return shape(n, perc(0.0005, open ? 0.12 : 0.018, sec));
}

/** Shaker: soft band-passed noise with a slow-ish attack. */
function shaker(seed = 51) {
  const n = svf(noise(0.12, seed), 'bp', 6500, 0.9);
  return shape(n, perc(0.012, 0.035, 0.12));
}

/** Crash/reverse-ish cymbal wash. */
function crash(sec = 2.4, seed = 61) {
  const n = svf(noise(sec, seed), 'hp', 4200, 0.6);
  svf(n, 'lp', 12000, 0.6);
  return shape(n, perc(0.002, 0.7, sec));
}

/** Filtered-noise whoosh with a band-pass sweep `from`→`to` Hz. */
function whoosh(sec, from, to, { q = 1.4, seed = 71, curve = 1 } = {}) {
  const n = noise(sec, seed);
  svf(n, 'bp', glide(from, to, sec, curve), q);
  return shape(n, (t) => Math.sin(Math.PI * Math.min(1, t / sec)) ** 1.4);
}

/** Sub "boom" impact: deep pitch-drop with a noisy crack. */
function impact(sec = 1.4, { low = 34, seed = 81 } = {}) {
  // Floor the drop at ~50 Hz: deeper energy is inaudible on phone speakers and
  // only eats headroom. A 2nd-harmonic layer keeps the weight audible on them.
  const floor = Math.max(50, low + 14);
  const body = shape(osc('sine', glide(140, floor, 0.35, 0.7), sec), perc(0.002, 0.42, sec));
  const harm = shape(osc('sine', glide(280, floor * 2, 0.35, 0.7), sec), perc(0.002, 0.25, sec));
  body.forEach((v, i) => (body[i] = v + harm[i] * 0.35));
  const crack = svf(noise(0.25, seed), 'lp', glide(9000, 400, 0.25), 0.7);
  shape(crack, perc(0.001, 0.05, 0.25));
  return drive(sum(gain(body, 1.1), gain(crack, 0.7)), 1.4);
}

/** A sustained supersaw chord (one voice per note), low-passed. */
function padChord(
  notes,
  sec,
  { cutoff = 1400, attack = 0.6, release = 1.2, voices = 3, detune = 12, seed = 5 } = {}
) {
  const total = sec + release;
  const out = mono(total);
  notes.forEach((n, k) => {
    const s = supersaw(mtof(n), total, voices, detune, seed + k * 13);
    for (let i = 0; i < out.length; i++) out[i] += s[i] / Math.sqrt(notes.length);
  });
  svf(out, 'lp', cutoff, 0.8);
  return shape(out, adsr(attack, 0.4, 0.85, release, sec));
}

/** Brassy stab: saw chord through a snappy filter envelope. */
function stab(notes, sec = 0.6, { cutoff = 4200, tau = 0.18 } = {}) {
  const out = mono(sec);
  notes.forEach((n, k) => {
    const s = supersaw(mtof(n), sec, 3, 9, 90 + k);
    for (let i = 0; i < out.length; i++) out[i] += s[i] / Math.sqrt(notes.length);
  });
  svf(out, 'lp', (t) => 500 + cutoff * Math.exp(-t / tau), 1.3);
  return shape(out, adsr(0.006, 0.12, 0.55, 0.25, sec - 0.25));
}

/** Rising tension riser: detuned saws gliding up + an opening noise sweep. */
function riser(sec, { from = 110, to = 880, seed = 91 } = {}) {
  const tone = supersaw(glide(from, to, sec, 1.6), sec, 4, 22, seed);
  svf(tone, 'lp', glide(400, 7000, sec, 1.4), 1.6);
  const air = whoosh(sec, 500, 9000, { q: 1.1, seed, curve: 1.5 });
  const out = sum(gain(tone, 0.6), gain(air, 0.8));
  // Accelerating tremolo for urgency.
  let ph = 0;
  return shape(out, (t) => {
    ph += (4 + 18 * (t / sec) ** 2) / SR;
    const trem = 0.75 + 0.25 * Math.sin(2 * Math.PI * ph);
    return trem * Math.min(1, t / (sec * 0.85)) ** 1.6;
  });
}

/* ================================ mastering =============================== */

/**
 * Turn a dry stereo bus into a finished cue: add reverb, normalize loudness to
 * the cue's category, limit peaks to −1 dBFS, trim and de-click.
 */
function master(dry, { verb = 0.25, room = 0.82, damp = 0.4, tail = 1.6, rms = 0.16, ceiling = 0.84 } = {}) {
  let out = dry;
  if (verb > 0) {
    const wet = reverb(dry, { room, damp, tailSec: tail });
    out = stereo(wet.length / SR);
    placeStereo(out, dry, 0, 1);
    placeStereo(out, wet, 0, verb);
  }
  for (let i = 0; i < out.length; i++) {
    out.L[i] = Number.isFinite(out.L[i]) ? out.L[i] : 0;
    out.R[i] = Number.isFinite(out.R[i]) ? out.R[i] : 0;
  }
  dcBlock(out.L, 18);
  dcBlock(out.R, 18);
  // Tight high-pass: nothing useful lives below ~35 Hz on target devices.
  svf(out.L, 'hp', 35, 0.7);
  svf(out.R, 'hp', 35, 0.7);
  const r = rmsOf(out);
  if (r > 0) gainStereo(out, rms / r);
  limit(out, ceiling);
  out = trimTail(out);
  return fadeEdges(out, 0.0015, 0.03);
}

/* ================================== SFX ==================================== */

/** D-minor pentatonic-ish scale degrees used by the melodic cues. */
const PENTA = ['D', 'F', 'G', 'A', 'C'];
const pn = (i, oct) => note(`${PENTA[((i % 5) + 5) % 5]}${oct + Math.floor(i / 5)}`);

const SFX = {
  /** Reels kick off: energized whoosh + rising power hum. */
  spin() {
    const bus = stereo(0.9);
    place(bus, whoosh(0.55, 260, 3400, { q: 1.2, seed: 2, curve: 0.8 }), 0, 0.9, -0.3);
    place(bus, whoosh(0.55, 300, 3000, { q: 1.2, seed: 3, curve: 0.8 }), 0.012, 0.9, 0.3);
    const hum = supersaw(glide(70, 190, 0.45, 0.7), 0.6, 3, 18, 4);
    svf(hum, 'lp', glide(300, 1800, 0.45), 1.4);
    shape(hum, adsr(0.05, 0.2, 0.6, 0.15, 0.4));
    place(bus, hum, 0, 0.45);
    const tick = glass(1760, 0.3, 0.07);
    place(bus, tick, 0.03, 0.18, 0.2);
    return master(bus, { verb: 0.18, tail: 0.8, rms: 0.13 });
  },

  /** Steady reel-spin bed (looped while reels spin): soft rhythmic whirr. */
  spinLoop() {
    const sec = 0.96; // 8 symbol passes at 120ms — loops cleanly
    const xf = 0.12; // render extra and cross-fade it over the start: no seam click
    const n = Math.round(sec * SR);
    const base = noise(sec + xf, 8);
    svf(base, 'bp', 900, 0.9);
    // Ticking amplitude at the symbol-pass rate (whole cycles over the loop).
    shape(base, (t) => 0.55 + 0.45 * Math.cos(2 * Math.PI * (8 / sec) * t) ** 6);
    const rumble = osc('saw', 105 / sec, sec + xf); // 105 whole cycles over the loop (≈109 Hz)
    svf(rumble, 'lp', 320, 0.9);
    const mix = sum(gain(base, 0.7), gain(rumble, 0.35));
    const loop = mix.slice(0, n);
    const m = Math.round(xf * SR);
    for (let i = 0; i < m; i++) {
      const a = Math.sin((Math.PI / 2) * (i / m));
      loop[i] = loop[i] * a + mix[n + i] * Math.cos((Math.PI / 2) * (i / m));
    }
    const bus = stereo(sec);
    place(bus, loop, 0, 1);
    const r = rmsOf(bus);
    gainStereo(bus, 0.07 / r);
    return bus;
  },

  /** A reel lands: forged-metal thunk with a bright latch click. */
  reelStop() {
    const bus = stereo(0.4);
    const thump = shape(osc('sine', glide(150, 52, 0.08, 0.7), 0.3), perc(0.001, 0.07, 0.3));
    place(bus, drive(thump, 1.8), 0, 0.7);
    const latch = svf(noise(0.05, 14), 'bp', 2600, 1.6);
    shape(latch, perc(0.0005, 0.008, 0.05));
    place(bus, latch, 0, 0.8);
    // Mid-range knock so the stop reads on small speakers, not just as a thump.
    const knock = svf(noise(0.12, 13), 'bp', glide(900, 420, 0.05), 2.2);
    shape(knock, perc(0.0008, 0.025, 0.12));
    place(bus, knock, 0, 1.5);
    const body = shape(osc('tri', glide(340, 210, 0.05), 0.15), perc(0.001, 0.035, 0.15));
    place(bus, body, 0, 0.35);
    const ping = fm(620, 0.3, { ratio: 2.71, index: 1.4, indexDecay: 0.05 });
    shape(ping, perc(0.001, 0.05, 0.3));
    place(bus, ping, 0.002, 0.12);
    return master(bus, { verb: 0.08, tail: 0.4, rms: 0.12 });
  },

  /** A scatter (Nova Sigil) lands: magical crystal strike + rising sparkle. */
  scatterLand() {
    const bus = stereo(1.8);
    place(bus, bell(mtof(note('A5')), 1.6, { ratio: 3.5, index: 6, tau: 0.45 }), 0, 0.55, -0.1);
    place(bus, bell(mtof(note('E6')), 1.4, { ratio: 2.0, index: 3, tau: 0.38 }), 0.01, 0.35, 0.25);
    [note('D6'), note('A6'), note('D7')].forEach((n, i) =>
      place(bus, glass(mtof(n), 0.6, 0.12), 0.05 + i * 0.045, 0.18, i % 2 ? 0.5 : -0.5)
    );
    const sub = shape(osc('sine', glide(110, 55, 0.2), 0.5), perc(0.002, 0.18, 0.5));
    place(bus, sub, 0, 0.6);
    place(bus, whoosh(0.4, 3000, 9000, { seed: 15 }), 0, 0.2);
    return master(bus, { verb: 0.45, tail: 1.8, rms: 0.14 });
  },

  /** Near-miss tension riser while the last reels hang (stopped on land). */
  anticipation() {
    const sec = 2.4;
    const bus = stereo(sec + 0.2);
    place(bus, riser(sec, { from: 98, to: 784, seed: 17 }), 0, 0.8, -0.2);
    place(bus, riser(sec, { from: 147, to: 1175, seed: 18 }), 0, 0.5, 0.25);
    const pulse = osc('sine', 55, sec);
    let ph = 0;
    shape(pulse, (t) => {
      ph += (2 + 10 * (t / sec) ** 2) / SR;
      return Math.max(0, Math.sin(2 * Math.PI * ph)) ** 3 * 0.9;
    });
    place(bus, pulse, 0, 0.6);
    return master(bus, { verb: 0.3, tail: 0.6, rms: 0.12 });
  },

  /** Scatter pay / retrigger shimmer: cascading crystal arpeggio. */
  scatter() {
    const bus = stereo(2.2);
    for (let i = 0; i < 7; i++) {
      place(
        bus,
        bell(mtof(pn(i + 5, 5)), 1.2, { ratio: 3.5, index: 3.5, tau: 0.3 }),
        i * 0.06,
        0.28,
        (i / 6) * 1.4 - 0.7
      );
    }
    place(bus, whoosh(0.8, 2000, 10000, { seed: 19 }), 0, 0.25);
    return master(bus, { verb: 0.5, tail: 2, rms: 0.13 });
  },

  /** Small line win: bright two-note chime. */
  win() {
    const bus = stereo(1.4);
    place(bus, bell(mtof(note('A5')), 1.0, { ratio: 3.0, index: 2.5, tau: 0.28 }), 0, 0.45, -0.2);
    place(bus, bell(mtof(note('D6')), 1.0, { ratio: 3.0, index: 2.5, tau: 0.32 }), 0.08, 0.45, 0.2);
    place(bus, glass(mtof(note('A6')), 0.5, 0.1), 0.1, 0.12, 0.4);
    return master(bus, { verb: 0.35, tail: 1.2, rms: 0.12 });
  },

  /** Medium win: rising four-note arpeggio with sparkle. */
  winMedium() {
    const bus = stereo(1.9);
    const notes = ['D5', 'F5', 'A5', 'D6'];
    notes.forEach((n, i) => {
      place(
        bus,
        bell(mtof(note(n)), 1.2, { ratio: 3.0, index: 3, tau: 0.32 }),
        i * 0.075,
        0.38,
        i * 0.25 - 0.375
      );
      place(bus, pluck(mtof(note(n)) / 2, 0.4, { cutoff: 2400, tau: 0.12 }), i * 0.075, 0.12);
    });
    place(bus, glass(mtof(note('A6')), 0.8, 0.2), 0.32, 0.15, 0.3);
    place(bus, whoosh(0.6, 3000, 10000, { seed: 23 }), 0.2, 0.12);
    return master(bus, { verb: 0.4, tail: 1.5, rms: 0.14 });
  },

  /** Big win fanfare: brass stabs over a boom, with a bell flourish. */
  bigWin() {
    const bus = stereo(3.2);
    place(bus, impact(1.6, { low: 36, seed: 24 }), 0, 0.9);
    const chords = [
      [note('D4'), note('F4'), note('A4'), note('D5')],
      [note('Bb3'), note('D4'), note('F4'), note('Bb4')],
      [note('C4'), note('E4'), note('G4'), note('C5')],
      [note('D4'), note('F#4'), note('A4'), note('D5')],
    ];
    const times = [0, 0.18, 0.36, 0.62];
    const lens = [0.22, 0.22, 0.3, 1.4];
    chords.forEach((c, i) => {
      const s = stab(c, lens[i] + 0.3, { cutoff: 5200, tau: i === 3 ? 0.5 : 0.15 });
      const st = chorus(s, { rate: 0.6, depth: 0.003, mix: 0.45 });
      placeStereo(bus, st, times[i], 0.55);
    });
    for (let i = 0; i < 8; i++) {
      place(
        bus,
        bell(mtof(pn(i + 5, 5)), 1.0, { ratio: 3.5, index: 3, tau: 0.26 }),
        0.62 + i * 0.05,
        0.2,
        (i % 2 ? 1 : -1) * 0.55
      );
    }
    place(bus, crash(2.4, 25), 0.62, 0.3, 0);
    return master(bus, { verb: 0.4, tail: 2.2, rms: 0.17 });
  },

  /** Count-up tick (fired repeatedly during win rollups; rate-varied). */
  coinTick() {
    const bus = stereo(0.15);
    place(bus, glass(2350, 0.12, 0.025), 0, 0.7);
    const n = svf(noise(0.02, 26), 'hp', 6000, 0.7);
    shape(n, perc(0.0003, 0.003, 0.02));
    place(bus, n, 0, 0.25);
    return master(bus, { verb: 0, rms: 0.09 });
  },

  /** Rollup lands / celebration stamp: impact + shimmering chord bell. */
  countEnd() {
    const bus = stereo(2);
    place(bus, impact(1.0, { low: 40, seed: 27 }), 0, 0.6);
    [note('D5'), note('A5'), note('D6'), note('F6')].forEach((n, i) =>
      place(bus, bell(mtof(n), 1.6, { ratio: 3.5, index: 2.5, tau: 0.5 }), 0, 0.25, i * 0.4 - 0.6)
    );
    return master(bus, { verb: 0.45, tail: 1.8, rms: 0.15 });
  },

  /** Celebration tier escalates (BIG→MEGA→EPIC): whoosh-hit + up-shift. */
  tierUp() {
    const bus = stereo(1.8);
    place(bus, whoosh(0.35, 400, 6000, { seed: 28, curve: 0.7 }), 0, 0.6);
    place(bus, impact(1.2, { low: 38, seed: 29 }), 0.3, 0.85);
    const s = stab([note('F4'), note('A4'), note('C5'), note('F5')], 0.9, { cutoff: 5000, tau: 0.3 });
    placeStereo(bus, chorus(s, { mix: 0.5 }), 0.3, 0.5);
    place(bus, crash(1.6, 30), 0.3, 0.25);
    return master(bus, { verb: 0.4, tail: 1.6, rms: 0.17 });
  },

  /** Free spins awarded: riser → impact → choir-like pad + bell cascade. */
  freeSpinStart() {
    const bus = stereo(4.4);
    place(bus, riser(1.0, { from: 147, to: 1175, seed: 31 }), 0, 0.6, -0.2);
    place(bus, riser(1.0, { from: 220, to: 1760, seed: 32 }), 0, 0.4, 0.2);
    place(bus, impact(2, { low: 32, seed: 33 }), 1.0, 1);
    const pad = padChord([note('D3'), note('A3'), note('D4'), note('F4'), note('A4'), note('E5')], 1.6, {
      cutoff: 3200,
      attack: 0.05,
      release: 1.4,
      voices: 5,
      detune: 18,
    });
    placeStereo(bus, chorus(pad, { mix: 0.5, depth: 0.005 }), 1.0, 0.45);
    for (let i = 0; i < 10; i++) {
      place(
        bus,
        bell(mtof(pn(i + 5, 5)), 1.2, { ratio: 3.5, index: 3.5, tau: 0.35 }),
        1.02 + i * 0.055,
        0.22,
        (i % 2 ? 1 : -1) * (0.2 + i * 0.05)
      );
    }
    place(bus, crash(3, 34), 1.0, 0.35);
    return master(bus, { verb: 0.45, tail: 2.6, rms: 0.17 });
  },

  /** Feature ends: warm resolving chord and a soft bell answer. */
  freeSpinEnd() {
    const bus = stereo(3.6);
    const pad = padChord([note('Bb2'), note('F3'), note('D4'), note('A4')], 0.9, {
      cutoff: 2200,
      attack: 0.08,
      release: 1.2,
    });
    placeStereo(bus, chorus(pad, { mix: 0.5 }), 0, 0.45);
    const pad2 = padChord([note('D3'), note('A3'), note('D4'), note('F#4'), note('A4')], 1.2, {
      cutoff: 2600,
      attack: 0.1,
      release: 1.6,
    });
    placeStereo(bus, chorus(pad2, { mix: 0.5 }), 0.85, 0.5);
    ['A5', 'F#5', 'D6'].forEach((n, i) =>
      place(bus, bell(mtof(note(n)), 1.4, { tau: 0.45, index: 2.5 }), 0.85 + i * 0.12, 0.25, i * 0.5 - 0.5)
    );
    place(bus, impact(1.2, { low: 40, seed: 35 }), 0.85, 0.4);
    return master(bus, { verb: 0.45, tail: 2.2, rms: 0.14 });
  },

  /** Multiplier ladder steps up: ascending zap + punch. */
  ladderStep() {
    const bus = stereo(1.4);
    const zap = supersaw(glide(220, 1320, 0.22, 0.8), 0.35, 3, 20, 36);
    svf(zap, 'lp', glide(600, 8000, 0.22), 2);
    shape(zap, perc(0.004, 0.12, 0.35));
    place(bus, zap, 0, 0.45);
    place(bus, kick(0.4, { punch: 1.2 }), 0.18, 0.6);
    place(bus, bell(mtof(note('D6')), 1.0, { ratio: 2.0, index: 4, tau: 0.3 }), 0.18, 0.3, 0.2);
    place(bus, bell(mtof(note('A6')), 1.0, { ratio: 2.0, index: 3, tau: 0.3 }), 0.22, 0.2, -0.2);
    return master(bus, { verb: 0.35, tail: 1.2, rms: 0.15 });
  },

  /** A wild expands to fill its reel: upward energy sweep + crystal shimmer. */
  expandWild() {
    const bus = stereo(1.8);
    place(bus, whoosh(0.7, 200, 7000, { q: 2.2, seed: 37, curve: 0.8 }), 0, 0.8);
    const sweep = supersaw(glide(110, 880, 0.6, 1.2), 0.8, 4, 25, 38);
    svf(sweep, 'lp', glide(300, 6000, 0.6), 2.5);
    shape(sweep, adsr(0.05, 0.3, 0.5, 0.3, 0.5));
    place(bus, sweep, 0, 0.35);
    for (let i = 0; i < 6; i++)
      place(bus, glass(mtof(pn(i + 8, 5)), 0.5, 0.1), 0.25 + i * 0.05, 0.14, (i % 2 ? 1 : -1) * 0.5);
    place(bus, impact(0.8, { low: 45, seed: 39 }), 0.55, 0.45);
    return master(bus, { verb: 0.4, tail: 1.4, rms: 0.14 });
  },

  /** A multiplier wild ignites (badge appears): electric snap. */
  multiplierWild() {
    const bus = stereo(1.2);
    const n = svf(noise(0.2, 40), 'bp', glide(1500, 6000, 0.12), 3);
    shape(n, perc(0.001, 0.05, 0.2));
    place(bus, n, 0, 0.6);
    place(bus, bell(mtof(note('E6')), 1.0, { ratio: 1.41, index: 6, tau: 0.25 }), 0.01, 0.35);
    place(bus, shape(osc('sine', glide(300, 80, 0.12), 0.3), perc(0.001, 0.1, 0.3)), 0, 0.4);
    return master(bus, { verb: 0.3, tail: 1, rms: 0.13 });
  },

  /** MAX WIN stinger: the biggest hit in the set. */
  winCap() {
    const bus = stereo(5.5);
    place(bus, riser(1.2, { from: 110, to: 1760, seed: 41 }), 0, 0.6);
    place(bus, impact(2.6, { low: 30, seed: 42 }), 1.2, 1.1);
    const seq = [
      [0, [note('D4'), note('F4'), note('A4'), note('D5')], 0.3],
      [0.32, [note('Bb3'), note('D4'), note('F4'), note('Bb4')], 0.3],
      [0.64, [note('C4'), note('E4'), note('G4'), note('C5')], 0.3],
      [0.96, [note('D4'), note('F#4'), note('A4'), note('D5'), note('F#5')], 2.2],
    ];
    for (const [at, c, len] of seq)
      placeStereo(
        bus,
        chorus(stab(c, len + 0.3, { cutoff: 6000, tau: len > 1 ? 0.8 : 0.15 }), { mix: 0.5 }),
        1.2 + at,
        0.55
      );
    for (let i = 0; i < 14; i++)
      place(bus, bell(mtof(pn(i + 5, 5)), 1.3, { tau: 0.35 }), 2.16 + i * 0.045, 0.18, Math.sin(i) * 0.7);
    place(bus, crash(3.5, 43), 1.2, 0.35);
    place(bus, crash(3.5, 44), 2.16, 0.3);
    return master(bus, { verb: 0.45, tail: 2.8, rms: 0.19 });
  },

  /** UI button: soft, crisp blip. */
  buttonClick() {
    const bus = stereo(0.12);
    place(bus, glass(1320, 0.08, 0.018), 0, 0.6);
    place(bus, shape(osc('sine', glide(900, 500, 0.03), 0.06), perc(0.0008, 0.012, 0.06)), 0, 0.5);
    return master(bus, { verb: 0, rms: 0.07 });
  },
};

/** Cues exported as mono (tiny, centred transients). */
const MONO = new Set(['reelStop', 'coinTick', 'buttonClick', 'spinLoop']);

/* ================================= music ================================== */

/** Sequencer context: tempo + a stereo bus per stem. */
function song(bpm, bars, tailSec = 6) {
  const beat = 60 / bpm;
  const loopSec = bars * 4 * beat;
  return { bpm, beat, bar: beat * 4, bars, loopSec, total: loopSec + tailSec };
}

/** Normalize a stem to a target RMS (dBFS) so the blind mix stays balanced. */
function stemTo(st, dbfs) {
  const r = rmsOf(st);
  if (r > 0) gainStereo(st, Math.pow(10, dbfs / 20) / r);
  return st;
}

/** Sidechain-style pump envelope locked to the beat. */
function pump(st, s, depth = 0.5, release = 0.32) {
  for (let i = 0; i < st.length; i++) {
    const t = (i / SR) % s.loopSec;
    const ph = (t % s.beat) / s.beat;
    const g = 1 - depth * Math.exp(-ph / release) * Math.min(1, ph / 0.02);
    st.L[i] *= g;
    st.R[i] *= g;
  }
  return st;
}

/** Add reverb send to a stereo stem in place (returns a longer buffer). */
function withVerb(st, amt, opts) {
  const wet = reverb(st, opts);
  const out = stereo(wet.length / SR);
  placeStereo(out, st, 0, 1);
  placeStereo(out, wet, 0, amt);
  return out;
}

/** Add ping-pong delay send to a stereo stem. */
function withDelay(st, amt, opts) {
  const wet = pingPong(st, opts);
  const out = stereo(wet.length / SR);
  placeStereo(out, st, 0, 1);
  placeStereo(out, wet, 0, amt);
  return out;
}

/** Sum stems, fold the tail for a seamless loop, then limit. */
function mixdown(s, stems, rmsDb = -17) {
  const bus = stereo(s.total + 4);
  for (const st of stems) placeStereo(bus, st, 0, 1);
  // High-pass on the linear render (before folding) so the filter state is
  // continuous across the loop seam.
  svf(bus.L, 'hp', 32, 0.7);
  svf(bus.R, 'hp', 32, 0.7);
  const out = foldLoop(bus, s.loopSec);
  stemTo(out, rmsDb);
  // Limit twice (the second pass catches peaks re-formed at the fold seam).
  limit(out, 0.84, 0.12);
  limit(out, 0.84, 0.12);
  return out;
}

/** Chord chart (2 bars per chord) shared by both loops: D minor. */
const CHART = [
  { root: 'D2', pad: ['D3', 'A3', 'C4', 'E4', 'F4'] }, // Dm9
  { root: 'Bb1', pad: ['Bb2', 'F3', 'A3', 'D4', 'F4'] }, // Bbmaj7
  { root: 'F2', pad: ['F3', 'A3', 'C4', 'E4', 'G4'] }, // Fmaj9
  { root: 'C2', pad: ['C3', 'G3', 'D4', 'E4', 'G4'] }, // Cadd9
  { root: 'D2', pad: ['D3', 'A3', 'C4', 'F4', 'A4'] }, // Dm7
  { root: 'G1', pad: ['G2', 'D3', 'F3', 'Bb3', 'A4'] }, // Gm9
  { root: 'Bb1', pad: ['Bb2', 'F3', 'A3', 'D4', 'E4'] }, // Bbmaj7#11
  { root: 'A1', pad: ['A2', 'E3', 'A3', 'C#4', 'E4'] }, // A
];

/** Chord tones in the arp register for chart slot `c`. */
function arpTones(c, lift = 12) {
  return CHART[c].pad.map((n) => note(n) + lift);
}

const MUSIC = {
  /** Base game: spacious 88 BPM nebula-forge ambience. */
  base() {
    const s = song(88, 16);
    const r = rng(1001);
    const pad = stereo(s.total);
    const bass = stereo(s.total);
    const arp = stereo(s.total);
    const kit = stereo(s.total);
    const hats = stereo(s.total);
    const bells = stereo(s.total);

    CHART.forEach((ch, c) => {
      const at = c * 2 * s.bar;
      const len = 2 * s.bar;
      // Pad: lush detuned saws, slowly breathing filter, wide chorus.
      const p = padChord(ch.pad.map(note), len, {
        cutoff: 1500,
        attack: 1.0,
        release: 2.2,
        voices: 3,
        detune: 11,
        seed: 100 + c,
      });
      svf(p, 'lp', (t) => 1300 + 500 * Math.sin((2 * Math.PI * t) / len), 0.7);
      placeStereo(pad, chorus(p, { rate: 0.25, depth: 0.005, mix: 0.55 }), at, 1);
      // Bass: soft sine+tri root, pulsing in halves.
      for (let h = 0; h < 4; h++) {
        const f = mtof(note(ch.root));
        const b = sum(osc('sine', f, s.bar / 2 + 0.3), gain(osc('tri', f * 2, s.bar / 2 + 0.3), 0.18));
        svf(b, 'lp', 420, 0.7);
        shape(b, adsr(0.02, 0.3, 0.7, 0.25, s.bar / 2 - 0.05));
        place(bass, b, at + h * (s.bar / 2), 1);
      }
      // Arp: 8ths in the first half of the song, 16ths in the second.
      const tones = arpTones(c);
      const pattern = [0, 2, 1, 3, 2, 4, 3, 1];
      const sixteenth = c >= 4;
      const step = sixteenth ? s.beat / 4 : s.beat / 2;
      const steps = Math.round(len / step);
      for (let k = 0; k < steps; k++) {
        const n = tones[pattern[k % pattern.length] % tones.length];
        const vel = (k % 4 === 0 ? 1 : 0.7) * (0.85 + r() * 0.15);
        const pl = pluck(mtof(n), 0.45, { cutoff: 2400, tau: 0.12, q: 1.1 });
        place(arp, pl, at + k * step, vel, k % 2 ? 0.45 : -0.45);
      }
      // Bells: sparse pentatonic answers over the second half.
      if (c >= 4) {
        for (let k = 0; k < 4; k++) {
          if (r() < 0.55) {
            const deg = Math.floor(r() * 7);
            place(
              bells,
              bell(mtof(pn(deg + 5, 5)), 2.4, { ratio: 3.5, index: 3, tau: 0.7 }),
              at + k * s.beat * 2 + s.beat,
              0.8,
              r() * 1.2 - 0.6
            );
          }
        }
      }
    });
    // Drums: half-time downtempo groove.
    for (let b = 0; b < s.bars; b++) {
      const bt = b * s.bar;
      place(kit, kick(0.5, { punch: 0.9, low: 44 }), bt, 1);
      place(kit, kick(0.5, { punch: 0.9, low: 44 }), bt + s.beat * 2.5, 0.75);
      place(kit, clap(0.5, 300 + b), bt + s.beat * 2, 0.7);
      for (let k = 0; k < 8; k++)
        place(hats, hat(false, 400 + b * 8 + k), bt + k * (s.beat / 2), k % 2 ? 0.55 : 0.85, 0.25);
      for (let k = 0; k < 16; k++)
        place(hats, shaker(500 + b * 16 + k), bt + k * (s.beat / 4), k % 4 === 2 ? 0.7 : 0.35, -0.3);
    }
    pump(pad, s, 0.25);
    pump(bass, s, 0.35);
    const stems = [
      stemTo(withVerb(pad, 0.5, { room: 0.9, damp: 0.5, tailSec: 4 }), -21),
      stemTo(bass, -21),
      stemTo(
        withVerb(withDelay(arp, 0.4, { time: s.beat * 0.75, feedback: 0.45, tailSec: 3 }), 0.3, {
          tailSec: 3,
        }),
        -26
      ),
      stemTo(withVerb(kit, 0.25, { room: 0.85, tailSec: 2.5 }), -22),
      stemTo(hats, -31),
      stemTo(withVerb(bells, 0.7, { room: 0.92, damp: 0.3, tailSec: 4 }), -29),
    ];
    return mixdown(s, stems, -18);
  },

  /** Free spins: driving 124 BPM superheated-forge track. */
  freespins() {
    const s = song(124, 16);
    const r = rng(2002);
    const pad = stereo(s.total);
    const bass = stereo(s.total);
    const arp = stereo(s.total);
    const kit = stereo(s.total);
    const hats = stereo(s.total);
    const fx = stereo(s.total);
    const lead = stereo(s.total);

    CHART.forEach((ch, c) => {
      const at = c * 2 * s.bar;
      const len = 2 * s.bar;
      const p = padChord(ch.pad.map(note), len, {
        cutoff: 2600,
        attack: 0.08,
        release: 0.8,
        voices: 5,
        detune: 16,
        seed: 200 + c,
      });
      placeStereo(pad, chorus(p, { rate: 0.4, depth: 0.004, mix: 0.55 }), at, 1);
      // Offbeat rolling bass (classic driving pattern): 8ths, root + octave.
      const f = mtof(note(ch.root) + 12);
      for (let k = 0; k < 16; k++) {
        const nf = k % 4 === 3 ? f * 2 : f;
        const b = sum(osc('saw', nf, 0.3), gain(osc('square', nf / 2, 0.3, { pw: 0.5 }), 0.5));
        svf(b, 'lp', (t) => 300 + 1400 * Math.exp(-t / 0.06), 1.4);
        shape(b, adsr(0.004, 0.08, 0.6, 0.05, s.beat / 2 - 0.06));
        place(bass, b, at + k * (s.beat / 2) + s.beat / 4, 1);
      }
      // 16th arp, brighter and higher.
      const tones = arpTones(c, 24);
      const pattern = [0, 1, 2, 3, 4, 3, 2, 1, 0, 2, 4, 2, 1, 3, 2, 4];
      for (let k = 0; k < 32; k++) {
        const n = tones[pattern[k % 16] % tones.length];
        const pl = pluck(mtof(n), 0.3, { cutoff: 4200, tau: 0.08, q: 1.4 });
        place(arp, pl, at + k * (s.beat / 4), k % 4 === 0 ? 1 : 0.65, k % 2 ? 0.5 : -0.5);
      }
      // Lead hook: bell motif on every other chord.
      if (c % 2 === 0) {
        const motif = [4, 3, 2, 4, 5, 4];
        motif.forEach((d, k) =>
          place(
            lead,
            bell(mtof(pn(d + 5, 5)), 1.2, { ratio: 3.5, index: 4, tau: 0.32 }),
            at + k * s.beat * 0.75,
            0.9,
            (k % 2 ? 1 : -1) * 0.3
          )
        );
      }
    });
    for (let b = 0; b < s.bars; b++) {
      const bt = b * s.bar;
      for (let k = 0; k < 4; k++) place(kit, kick(0.45, { punch: 1.1, low: 48 }), bt + k * s.beat, 1);
      place(kit, clap(0.45, 600 + b), bt + s.beat, 0.8);
      place(kit, clap(0.45, 700 + b), bt + s.beat * 3, 0.8);
      for (let k = 0; k < 4; k++)
        place(hats, hat(true, 800 + b * 4 + k), bt + k * s.beat + s.beat / 2, 0.8, 0.2);
      for (let k = 0; k < 16; k++)
        place(hats, hat(false, 900 + b * 16 + k), bt + k * (s.beat / 4), k % 2 ? 0.35 : 0.55, -0.25);
      // Phrase-end fill.
      if (b % 8 === 7)
        for (let k = 0; k < 4; k++)
          place(kit, snare(0.3, 1000 + b * 4 + k), bt + s.beat * 3 + k * (s.beat / 4), 0.4 + k * 0.15);
    }
    // Risers into each 8-bar phrase, crash on each downbeat.
    for (const phrase of [0, 8]) {
      placeStereo(fx, eachRiser(s.bar * 2, 3000 + phrase), (phrase + 6) * s.bar, 1);
      place(fx, crash(3, 4000 + phrase), phrase * s.bar, 0.9);
    }
    void r;
    pump(pad, s, 0.6, 0.28);
    pump(bass, s, 0.45, 0.25);
    pump(arp, s, 0.3, 0.3);
    const stems = [
      stemTo(withVerb(pad, 0.4, { room: 0.86, damp: 0.45, tailSec: 3 }), -21),
      stemTo(bass, -20),
      stemTo(withDelay(arp, 0.3, { time: s.beat * 0.75, feedback: 0.35, tailSec: 2 }), -26),
      stemTo(withVerb(kit, 0.15, { room: 0.8, tailSec: 1.5 }), -19),
      stemTo(hats, -29),
      stemTo(withVerb(lead, 0.5, { room: 0.9, tailSec: 3 }), -27),
      stemTo(withVerb(fx, 0.3, { tailSec: 2 }), -30),
    ];
    return mixdown(s, stems, -16);
  },
};

/** Stereo riser helper for music phrases. */
function eachRiser(sec, seed) {
  const st = stereo(sec);
  place(st, riser(sec, { from: 110, to: 880, seed }), 0, 1, -0.3);
  place(st, riser(sec, { from: 165, to: 1320, seed: seed + 1 }), 0, 0.7, 0.3);
  return st;
}

/* ================================ encoding ================================ */

let haveFfmpeg = true;
try {
  execFileSync('ffmpeg', ['-hide_banner', '-version'], { stdio: 'ignore' });
} catch {
  haveFfmpeg = false;
}

/** Write `<base>.webm` (Vorbis) + `<base>.mp3` from a rendered buffer. */
function emit(base, st, { channels = 2, music = false } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'nf-audio-'));
  const wavPath = join(tmp, 'in.wav');
  writeFileSync(wavPath, toWav(st, channels));
  if (!haveFfmpeg) {
    writeFileSync(`${base}.wav`, toWav(st, channels));
    console.warn(`  ! ffmpeg missing — wrote ${base}.wav only`);
    rmSync(tmp, { recursive: true, force: true });
    return;
  }
  const common = ['-hide_banner', '-loglevel', 'error', '-y', '-i', wavPath, '-map_metadata', '-1'];
  execFileSync('ffmpeg', [
    ...common,
    '-c:a',
    'libvorbis',
    '-q:a',
    music ? '4' : '3',
    '-f',
    'webm',
    `${base}.webm`,
  ]);
  execFileSync('ffmpeg', [...common, '-c:a', 'libmp3lame', '-q:a', music ? '3' : '4', `${base}.mp3`]);
  rmSync(tmp, { recursive: true, force: true });
}

const only = new Set(process.argv.slice(2));
const want = (name) => only.size === 0 || only.has(name);

mkdirSync(resolve(OUT, 'music'), { recursive: true });
for (const [name, make] of Object.entries(SFX)) {
  if (!want(name)) continue;
  const t0 = Date.now();
  const st = make();
  emit(resolve(OUT, name), st, { channels: MONO.has(name) ? 1 : 2 });
  console.log(`  sfx   ${name.padEnd(15)} ${(st.length / SR).toFixed(2)}s  (${Date.now() - t0} ms)`);
}
for (const [name, make] of Object.entries(MUSIC)) {
  if (!want(name)) continue;
  const t0 = Date.now();
  const st = make();
  emit(resolve(OUT, 'music', `${name === 'base' ? 'base' : 'freespins'}-loop`), st, { music: true });
  console.log(`  music ${name.padEnd(15)} ${(st.length / SR).toFixed(2)}s  (${Date.now() - t0} ms)`);
}
void ramp;
void drive;
