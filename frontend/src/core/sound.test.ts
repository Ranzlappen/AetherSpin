import { describe, it, expect, vi } from 'vitest';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';
import { SOUND_SOURCES, SOUND_NAMES, MUSIC_SOURCES, SoundManager, type MusicName } from './sound';

const PUBLIC = resolve(dirname(fileURLToPath(import.meta.url)), '../../public');
const NAMES = SOUND_NAMES;
const MUSIC_NAMES: MusicName[] = ['base', 'freespins'];

describe('sound', () => {
  it('registers at least one source for every named sound', () => {
    for (const name of NAMES) {
      expect(SOUND_SOURCES[name].length, `${name} has no source`).toBeGreaterThan(0);
    }
    for (const name of MUSIC_NAMES) {
      expect(MUSIC_SOURCES[name].length, `music ${name} has no source`).toBeGreaterThan(0);
    }
  });

  // Missing-audio guard: every referenced bundle-relative clip must actually
  // ship under frontend/public/ — a dangling reference fails CI.
  it('every referenced bundle-relative audio file exists under public/', () => {
    const refs = [...Object.values(SOUND_SOURCES).flat(), ...Object.values(MUSIC_SOURCES).flat()];
    const missing = refs
      .filter((u) => !/^https?:\/\//.test(u)) // CDN urls can't be checked here
      .filter((u) => !existsSync(resolve(PUBLIC, u)));
    expect(missing, `missing audio under public/: ${missing.join(', ')}`).toEqual([]);
  });

  it('ships both a WebM and an MP3 fallback for every cue and loop', () => {
    for (const src of [...Object.values(SOUND_SOURCES), ...Object.values(MUSIC_SOURCES)]) {
      expect(src.some((u) => u.endsWith('.webm'))).toBe(true);
      expect(src.some((u) => u.endsWith('.mp3'))).toBe(true);
    }
  });

  it('the SoundManager surface is throw-safe (load/play/mute/dispose)', () => {
    // Howler runs in no-audio mode under jsdom; the manager must stay silent and
    // never throw regardless. Suppress its expected load warnings.
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const m = new SoundManager();
    expect(() => {
      m.load();
      m.load(); // idempotent
      m.play('spin');
      m.setMuted(true);
      expect(m.muted).toBe(true);
      m.play('win', 0.5); // muted → no-op
      m.setMuted(false);
      m.play('reelStop', { rate: 1.05, pan: -0.4 });
      m.play('spinLoop'); // looping cue is held…
      m.stop('spinLoop'); // …and stoppable
      m.hold('anticipation');
      m.stop('anticipation', 0);
      m.tick(0.5);
      m.duckMusic(0.3);
      m.duckMusic(1);
      m.playMusic('base');
      expect(m.currentMusic).toBe('base');
      m.playMusic('base'); // idempotent for the active loop
      m.playMusic('freespins');
      expect(m.currentMusic).toBe('freespins');
      m.stopMusic();
      expect(m.currentMusic).toBeNull();
      m.dispose();
    }).not.toThrow();
    vi.restoreAllMocks();
  });

  it('loads the audio engine on demand and starts music requested before it arrived', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const m = new SoundManager();
    m.setMuted(true);
    m.playMusic('base'); // engine not loaded yet: remembered, not dropped
    expect(m.currentMusic).toBe('base');
    const first = m.load();
    expect(m.load()).toBe(first); // one fetch, shared
    await first;
    expect(m.currentMusic).toBe('base');
    expect(m.muted).toBe(true);
    expect(() => m.play('reelStop')).not.toThrow();
    m.dispose();
    expect(m.currentMusic).toBeNull();
    vi.restoreAllMocks();
  });
});
