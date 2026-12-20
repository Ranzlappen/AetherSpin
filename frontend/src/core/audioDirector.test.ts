import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { bus } from './eventBus';
import { initAudioDirector } from './audioDirector';
import type { SoundManager, SoundName, PlayOptions } from './sound';

/** Records every call the director makes instead of producing audio. */
function fakeManager() {
  const calls: Array<[string, SoundName | number | undefined, PlayOptions | number | undefined]> = [];
  const mgr = {
    play: (name: SoundName, opts?: PlayOptions | number) => {
      calls.push(['play', name, opts]);
      return 1;
    },
    hold: (name: SoundName) => calls.push(['hold', name, undefined]),
    stop: (name: SoundName) => calls.push(['stop', name, undefined]),
    duckMusic: (level: number) => calls.push(['duck', level, undefined]),
  } as unknown as SoundManager;
  return { mgr, calls, played: () => calls.filter((c) => c[0] === 'play').map((c) => c[1]) };
}

describe('audio director', () => {
  let off: () => void;
  let f: ReturnType<typeof fakeManager>;

  beforeEach(() => {
    f = fakeManager();
    off = initAudioDirector(f.mgr);
  });
  afterEach(() => off());

  it('runs the spin bed from start to the last reel landing', () => {
    bus.emit('reels:started', { turbo: false });
    expect(f.played()).toContain('spinLoop');
    bus.emit('reel:landed', { reel: 0, scatterOnReel: false, scatters: 0, last: false });
    bus.emit('reel:landed', { reel: 4, scatterOnReel: false, scatters: 0, last: true });
    // Landings in the same instant (a skip) are voiced as one thunk.
    expect(f.played().filter((n) => n === 'reelStop')).toHaveLength(1);
    expect(f.calls).toContainEqual(['stop', 'spinLoop', undefined]);
  });

  it('rings each scatter a step higher', () => {
    bus.emit('reel:landed', { reel: 0, scatterOnReel: true, scatters: 1, last: false });
    bus.emit('reel:landed', { reel: 2, scatterOnReel: true, scatters: 2, last: false });
    const rates = f.calls
      .filter((c) => c[0] === 'play' && c[1] === 'scatterLand')
      .map((c) => (c[2] as PlayOptions).rate ?? 1);
    expect(rates).toHaveLength(2);
    expect(rates[1]).toBeGreaterThan(rates[0]);
  });

  it('holds the anticipation riser and cuts it on settle', () => {
    bus.emit('reels:anticipate', { reel: 3 });
    expect(f.calls).toContainEqual(['hold', 'anticipation', undefined]);
    bus.emit('reels:settled', {});
    expect(f.calls).toContainEqual(['stop', 'anticipation', undefined]);
  });

  it('voices mid-round wins by tier and gives the final overlay its fanfare', () => {
    bus.emit('celebrate', { tier: 'small', amount: 1, final: false });
    bus.emit('celebrate', { tier: 'medium', amount: 5, final: false });
    expect(f.played()).toEqual(['win', 'winMedium']);
    bus.emit('celebrate', { tier: 'mega', amount: 60, final: true });
    expect(f.played()).toContain('bigWin');
    expect(f.calls.some((c) => c[0] === 'duck' && (c[1] as number) < 1)).toBe(true);
  });

  it('does not double the fanfare right after a mid-round big win', () => {
    bus.emit('celebrate', { tier: 'big', amount: 25, final: false });
    bus.emit('celebrate', { tier: 'big', amount: 25, final: true });
    expect(f.played().filter((n) => n === 'bigWin')).toHaveLength(1);
  });

  it('plays the max-win stinger and feature cues', () => {
    bus.emit('celebrate', { tier: 'wincap', amount: 5000, final: true });
    bus.emit('ladder:step', { globalMultiplier: 3 });
    bus.emit('fx:expandWild', { reel: 2 });
    bus.emit('fx:multiplierWild', { value: 5 });
    bus.emit('freespins:end', { totalWin: 10 });
    expect(f.played()).toEqual(
      expect.arrayContaining(['winCap', 'ladderStep', 'expandWild', 'multiplierWild', 'freeSpinEnd'])
    );
  });

  it('teardown unsubscribes', () => {
    off();
    const before = f.calls.length;
    bus.emit('fx:expandWild', { reel: 1 });
    expect(f.calls.length).toBe(before);
    off = () => {};
  });
});
