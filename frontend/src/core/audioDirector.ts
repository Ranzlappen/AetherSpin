/**
 * Audio director: maps presentation events on the bus to sound cues, so SFX
 * land exactly when the player *sees* the thing happen (each reel's landing,
 * a scatter appearing, a wild expanding) rather than when the book event was
 * dispatched. Owns the reel-spin bed and the anticipation riser lifecycles and
 * ducks the music under big fanfares.
 *
 * Presentation-only and stateless with respect to the round: it never reads or
 * writes game state. No Pixi or Svelte imports.
 */
import { bus, type WinTier } from './eventBus';
import { isOverlayTier } from './bookPlayer';
import { sound, type SoundManager } from './sound';
import { activeCelebration } from './celebration';

/** Mid-round tier → cue. Overlay tiers get the fanfare. */
function cueForTier(tier: WinTier): 'win' | 'winMedium' | 'bigWin' {
  if (tier === 'small') return 'win';
  if (tier === 'medium') return 'winMedium';
  return 'bigWin';
}

/**
 * Start directing audio from bus events. Returns a teardown that unsubscribes
 * and stops any held cue. `mgr` is injectable for tests.
 */
export function initAudioDirector(mgr: SoundManager = sound): () => void {
  let lastFanfareAt = -Infinity;
  let lastStopAt = -Infinity;
  const now = (): number => (typeof performance !== 'undefined' ? performance.now() : Date.now());

  const offs = [
    bus.on('reels:started', () => {
      mgr.stop('anticipation', 0);
      mgr.play('spinLoop');
    }),

    bus.on('reel:landed', ({ reel, scatterOnReel, scatters, last }) => {
      // Slight pitch walk across the reels so the cascade sounds mechanical,
      // not like one sample repeated; pan follows the reel position.
      const pan = (reel - 2) * 0.22;
      // A skip lands every reel in the same frame: voice that as one thunk,
      // not five stacked copies.
      const t = now();
      if (t - lastStopAt > 45) mgr.play('reelStop', { rate: 0.96 + reel * 0.025, pan });
      lastStopAt = t;
      if (scatterOnReel) {
        // Each additional sigil rings a step higher — building toward the trigger.
        mgr.play('scatterLand', { rate: 1 + Math.max(0, scatters - 1) * 0.12, pan });
      }
      if (last) {
        mgr.stop('spinLoop', 160);
        mgr.stop('anticipation', 250);
      }
    }),

    bus.on('reels:anticipate', () => mgr.hold('anticipation')),

    bus.on('reels:settled', () => {
      mgr.stop('spinLoop', 160);
      mgr.stop('anticipation', 250);
    }),

    bus.on('fx:expandWild', () => mgr.play('expandWild')),

    bus.on('fx:multiplierWild', ({ value }) =>
      mgr.play('multiplierWild', { rate: value >= 5 ? 1.25 : value >= 3 ? 1.1 : 1 })
    ),

    bus.on('ladder:step', ({ globalMultiplier }) =>
      mgr.play('ladderStep', { rate: 1 + Math.max(0, globalMultiplier - 2) * 0.12 })
    ),

    bus.on('freespins:end', () => mgr.play('freeSpinEnd')),

    bus.on('celebrate', ({ tier, final }) => {
      if (!final) {
        const cue = cueForTier(tier);
        if (cue === 'bigWin') lastFanfareAt = now();
        mgr.play(cue);
        return;
      }
      // Final aggregate: the overlay plays. Give it its fanfare unless a
      // mid-round one just sounded for the same moment; duck the music under it.
      if (!isOverlayTier(tier)) return;
      mgr.duckMusic(0.35);
      if (tier === 'wincap') mgr.play('winCap');
      else if (now() - lastFanfareAt > 1500) mgr.play('bigWin');
    }),
  ];

  // Restore the music once the celebration overlay closes.
  offs.push(
    activeCelebration.subscribe((c) => {
      if (!c) mgr.duckMusic(1, 900);
    })
  );

  return () => {
    for (const off of offs) off();
    mgr.stop('spinLoop', 0);
    mgr.stop('anticipation', 0);
  };
}
