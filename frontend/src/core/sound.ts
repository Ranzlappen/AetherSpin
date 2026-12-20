/**
 * Howler-backed sound manager with a named registry. Audio files are optional:
 * if a source is missing or fails to decode the manager logs and continues, so
 * the game never crashes in environments without assets.
 *
 * The cues are synthesized, mixed and mastered offline by
 * `scripts/gen-audio.mjs` (WebM/Vorbis + MP3 fallback under `public/audio/`);
 * a sound designer's final files are a pure drop-in — keep the names. URLs
 * resolve through {@link assetUrl} so the same registry works bundle-relative
 * (dev/CI) or from a CDN (`VITE_ASSET_BASE`). No Pixi or Svelte imports.
 */
// Type-only: the Howler runtime (~10 KB gz) is imported on demand in load(), so
// it stays out of the boot bundle — nothing can sound before a user gesture.
import type { Howl } from 'howler';
import { assetUrl } from '../config/assets';

/** Named sounds the game can request. */
export type SoundName =
  | 'spin'
  | 'spinLoop'
  | 'reelStop'
  | 'scatterLand'
  | 'anticipation'
  | 'scatter'
  | 'win'
  | 'winMedium'
  | 'bigWin'
  | 'coinTick'
  | 'countEnd'
  | 'tierUp'
  | 'freeSpinStart'
  | 'freeSpinEnd'
  | 'ladderStep'
  | 'expandWild'
  | 'multiplierWild'
  | 'winCap'
  | 'buttonClick';

/** Every registered cue, in a stable order (tests + e2e iterate this). */
export const SOUND_NAMES: readonly SoundName[] = [
  'spin',
  'spinLoop',
  'reelStop',
  'scatterLand',
  'anticipation',
  'scatter',
  'win',
  'winMedium',
  'bigWin',
  'coinTick',
  'countEnd',
  'tierUp',
  'freeSpinStart',
  'freeSpinEnd',
  'ladderStep',
  'expandWild',
  'multiplierWild',
  'winCap',
  'buttonClick',
];

/** WebM (Vorbis — the codec Howler probes for "webm") first, MP3 fallback. */
function sources(path: string): string[] {
  return [assetUrl(`${path}.webm`), assetUrl(`${path}.mp3`)];
}

/**
 * Sources per sound (resolved via {@link assetUrl}). An empty array means "no
 * asset" — the manager silently no-ops that name. The
 * `every referenced audio file exists` guard in `sound.test.ts` fails CI on a
 * dangling reference.
 */
export const SOUND_SOURCES: Record<SoundName, string[]> = Object.fromEntries(
  SOUND_NAMES.map((name) => [name, sources(`audio/${name}`)])
) as Record<SoundName, string[]>;

/**
 * Per-cue mix levels: the files are loudness-normalized per category, these
 * set the in-game balance (frequent/tactile cues sit well under the wins).
 */
const MIX: Partial<Record<SoundName, number>> = {
  spin: 0.6,
  spinLoop: 0.45,
  reelStop: 0.7,
  scatterLand: 0.9,
  anticipation: 0.8,
  win: 0.75,
  winMedium: 0.85,
  coinTick: 0.32,
  countEnd: 0.9,
  buttonClick: 0.5,
  multiplierWild: 0.8,
};

/** Cues that loop until explicitly stopped. */
const LOOPING: ReadonlySet<SoundName> = new Set(['spinLoop']);

/** Named ambient music loops (one per game mode). */
export type MusicName = 'base' | 'freespins';

/**
 * Sources per music loop, resolved like {@link SOUND_SOURCES}: two composed,
 * seamless D-minor loops (88 BPM base ambience, 124 BPM free-spins drive) so
 * the cross-fade between modes stays musical.
 */
export const MUSIC_SOURCES: Record<MusicName, string[]> = {
  base: sources('audio/music/base-loop'),
  freespins: sources('audio/music/freespins-loop'),
};

/** Steady-state music volume (kept low under the SFX). */
const MUSIC_VOLUME = 0.32;
/** Cross-fade duration between mode loops (ms). */
const MUSIC_FADE_MS = 1200;
/** Minimum spacing between count-up ticks (ms) so rollups never machine-gun. */
const TICK_SPACING_MS = 55;

/** Options for {@link SoundManager.play}. */
export interface PlayOptions {
  /** 0..1 volume override (multiplied by the cue's mix level). */
  volume?: number;
  /** Playback rate (pitch); 1 = as authored. */
  rate?: number;
  /** Stereo pan -1 (left) … +1 (right). */
  pan?: number;
}

/** Manages loading, muting and playback of the named sound registry. */
export class SoundManager {
  private readonly howls = new Map<SoundName, Howl>();
  private readonly music = new Map<MusicName, Howl>();
  /** Playing instance ids for held cues (loops / stoppable one-shots). */
  private readonly held = new Map<SoundName, number>();
  private activeMusic: MusicName | null = null;
  private isMuted = false;
  private loading: Promise<void> | null = null;
  private lib: typeof import('howler') | null = null;
  /** Bumped by dispose() so a load still in flight never resurrects sounds. */
  private generation = 0;
  private duckLevel = 1;
  private lastTick = 0;

  /**
   * Fetch Howler and create {@link Howl} instances for every registered source.
   * Sounds with no source are skipped. Safe to call multiple times; music asked
   * for before it resolves starts as soon as it does.
   */
  load(): Promise<void> {
    if (this.loading) return this.loading;
    const gen = this.generation;
    this.loading = import('howler')
      .then((lib) => {
        if (gen !== this.generation) return;
        this.lib = lib;
        this.createHowls(lib.Howl);
        this.setMuted(this.isMuted);
        const pending = this.activeMusic;
        if (pending) {
          this.activeMusic = null;
          this.playMusic(pending, MUSIC_FADE_MS);
        }
      })
      .catch((err) => console.warn('[sound] audio engine failed to load:', err));
    return this.loading;
  }

  private createHowls(Howl: typeof import('howler').Howl): void {
    for (const name of Object.keys(SOUND_SOURCES) as SoundName[]) {
      const src = SOUND_SOURCES[name];
      if (!src || src.length === 0) continue;
      try {
        const howl = new Howl({
          src,
          preload: true,
          html5: false,
          loop: LOOPING.has(name),
          onloaderror: (_id, err) => console.warn(`[sound] failed to load "${name}":`, err),
        });
        this.howls.set(name, howl);
      } catch (err) {
        console.warn(`[sound] could not create howl for "${name}":`, err);
      }
    }
    for (const name of Object.keys(MUSIC_SOURCES) as MusicName[]) {
      const src = MUSIC_SOURCES[name];
      if (!src || src.length === 0) continue;
      try {
        const howl = new Howl({
          src,
          preload: true,
          html5: false,
          loop: true,
          volume: 0,
          onloaderror: (_id, err) => console.warn(`[sound] failed to load music "${name}":`, err),
        });
        this.music.set(name, howl);
      } catch (err) {
        console.warn(`[sound] could not create howl for music "${name}":`, err);
      }
    }
  }

  /**
   * Cross-fade the ambient music to the named loop. Idempotent for the active
   * loop; no-ops (without throwing) when the asset never loaded. Playback obeys
   * the browser's autoplay policy — Howler starts the loop on the first user
   * gesture if invoked before interaction.
   */
  playMusic(name: MusicName, fadeMs = MUSIC_FADE_MS): void {
    if (this.activeMusic === name) return;
    const next = this.music.get(name);
    const prev = this.activeMusic ? this.music.get(this.activeMusic) : undefined;
    this.activeMusic = name;
    try {
      if (prev?.playing()) {
        prev.fade(prev.volume() as number, 0, fadeMs);
        prev.once('fade', () => {
          if (this.activeMusic !== null && this.music.get(this.activeMusic) !== prev) prev.stop();
        });
      }
      if (next) {
        if (!next.playing()) next.play();
        next.fade(next.volume() as number, MUSIC_VOLUME * this.duckLevel, fadeMs);
      }
    } catch (err) {
      console.warn(`[sound] playMusic("${name}") failed:`, err);
    }
  }

  /** Fade the ambient music out and stop it. */
  stopMusic(fadeMs = MUSIC_FADE_MS): void {
    const prev = this.activeMusic ? this.music.get(this.activeMusic) : undefined;
    this.activeMusic = null;
    if (!prev) return;
    try {
      if (prev.playing()) {
        prev.fade(prev.volume() as number, 0, fadeMs);
        prev.once('fade', () => prev.stop());
      }
    } catch (err) {
      console.warn('[sound] stopMusic failed:', err);
    }
  }

  /**
   * Duck the music under a big moment (celebration fanfares) and restore it.
   * @param level 0..1 multiplier on the music volume (1 = no duck).
   */
  duckMusic(level: number, fadeMs = 350): void {
    this.duckLevel = Math.max(0, Math.min(1, level));
    const howl = this.activeMusic ? this.music.get(this.activeMusic) : undefined;
    if (!howl) return;
    try {
      if (howl.playing()) howl.fade(howl.volume() as number, MUSIC_VOLUME * this.duckLevel, fadeMs);
    } catch (err) {
      console.warn('[sound] duckMusic failed:', err);
    }
  }

  /** The music loop currently targeted (null when stopped). */
  get currentMusic(): MusicName | null {
    return this.activeMusic;
  }

  /**
   * Play a named sound. No-ops (without throwing) when muted, unregistered, or
   * the asset never loaded. Looping cues ({@link LOOPING}) and anything played
   * with {@link hold} keep their id so {@link stop} can end them.
   * @param name Sound to play.
   * @param volumeOrOptions 0..1 volume, or {@link PlayOptions}.
   * @returns The Howler instance id (undefined when nothing played).
   */
  play(name: SoundName, volumeOrOptions: number | PlayOptions = {}): number | undefined {
    if (this.isMuted) return undefined;
    const howl = this.howls.get(name);
    if (!howl) return undefined;
    const opts: PlayOptions =
      typeof volumeOrOptions === 'number' ? { volume: volumeOrOptions } : volumeOrOptions;
    try {
      if (LOOPING.has(name) && this.held.has(name)) return this.held.get(name);
      const id = howl.play();
      const volume = (opts.volume ?? 1) * (MIX[name] ?? 1);
      howl.volume(Math.max(0, Math.min(1, volume)), id);
      if (opts.rate && opts.rate !== 1) howl.rate(Math.max(0.5, Math.min(4, opts.rate)), id);
      if (opts.pan) howl.stereo(Math.max(-1, Math.min(1, opts.pan)), id);
      if (LOOPING.has(name)) this.held.set(name, id);
      return id;
    } catch (err) {
      console.warn(`[sound] play("${name}") failed:`, err);
      return undefined;
    }
  }

  /** Play a one-shot that can later be cut off with {@link stop} (e.g. risers). */
  hold(name: SoundName, options: PlayOptions = {}): void {
    this.stop(name, 0);
    const id = this.play(name, options);
    if (id !== undefined) this.held.set(name, id);
  }

  /** Stop a held/looping cue, with a short fade to avoid clicks. */
  stop(name: SoundName, fadeMs = 120): void {
    const howl = this.howls.get(name);
    const id = this.held.get(name);
    this.held.delete(name);
    if (!howl || id === undefined) return;
    try {
      if (fadeMs <= 0) {
        howl.stop(id);
        return;
      }
      howl.fade(howl.volume(id) as number, 0, fadeMs, id);
      setTimeout(() => {
        try {
          howl.stop(id);
        } catch {
          /* unloaded meanwhile */
        }
      }, fadeMs + 20);
    } catch (err) {
      console.warn(`[sound] stop("${name}") failed:`, err);
    }
  }

  /**
   * One count-up tick, rate-limited. `progress` (0..1) raises the pitch so a
   * rollup audibly climbs toward its total.
   */
  tick(progress = 0): void {
    const now = typeof performance !== 'undefined' ? performance.now() : Date.now();
    if (now - this.lastTick < TICK_SPACING_MS) return;
    this.lastTick = now;
    this.play('coinTick', { rate: 0.9 + Math.max(0, Math.min(1, progress)) * 0.6 });
  }

  /** Mute or unmute all sound globally. */
  setMuted(muted: boolean): void {
    this.isMuted = muted;
    try {
      this.lib?.Howler.mute(muted);
    } catch {
      // Howler not available (e.g. SSR/test) — ignore.
    }
  }

  /** Current mute state. */
  get muted(): boolean {
    return this.isMuted;
  }

  /** Stop and unload every sound. */
  dispose(): void {
    for (const howl of [...this.howls.values(), ...this.music.values()]) {
      try {
        howl.unload();
      } catch {
        /* ignore */
      }
    }
    this.howls.clear();
    this.music.clear();
    this.held.clear();
    this.activeMusic = null;
    this.loading = null;
    this.lib = null;
    this.generation++;
  }
}

/** Shared application-wide sound manager. */
export const sound = new SoundManager();
