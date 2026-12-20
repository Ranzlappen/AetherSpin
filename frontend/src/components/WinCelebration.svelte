<script lang="ts">
  /**
   * Full-screen tiered win celebration (BIG / MEGA / EPIC / MAX WIN).
   *
   * The amount rolls up with ticking audio, and the headline *escalates* live —
   * BIG → MEGA → EPIC — as the count crosses each tier's threshold (multiples of
   * the bet), stamping in with a tier-up hit, until it lands on the final tier.
   * Rotating light rays and the burst plate sit behind; the backdrop stays
   * translucent at the centre so the canvas particle fountain shows through.
   *
   * Driven by the `activeCelebration` store; tap, click or any key dismisses
   * early. Presentation-only: dismissing never affects the round outcome.
   */
  import { onMount, onDestroy } from 'svelte';
  import {
    activeCelebration,
    dismissCelebration,
    initCelebrations,
    CELEBRATION_DURATION_MS,
  } from '../core/celebration';
  import { currency, getCurrentBet } from '../core/gameState';
  import { classifyWin } from '../core/bookPlayer';
  import { formatCurrency } from '../config/gameConfig';
  import { assetUrl } from '../config/assets';
  import { t, localeTag } from '../core/i18n';
  import { prefersReducedMotion } from '../core/a11y';
  import { sound } from '../core/sound';
  import type { WinTier } from '../core/eventBus';

  onMount(() => initCelebrations());

  const TITLE_KEYS = {
    big: 'win.big',
    mega: 'win.mega',
    epic: 'win.epic',
    wincap: 'win.wincap',
  } as const;
  /** Overlay tiers in escalation order. */
  const ORDER: WinTier[] = ['big', 'mega', 'epic', 'wincap'];

  function titleKey(tier: WinTier): (typeof TITLE_KEYS)[keyof typeof TITLE_KEYS] {
    return tier in TITLE_KEYS ? TITLE_KEYS[tier as keyof typeof TITLE_KEYS] : 'win.big';
  }

  /** The tier the *displayed* amount has reached, never past the final tier. */
  function reachedTier(amount: number, finalTier: WinTier): WinTier {
    const bet = getCurrentBet();
    const byAmount = bet > 0 ? classifyWin(amount / bet) : finalTier;
    const cap = Math.max(0, ORDER.indexOf(finalTier));
    const idx = Math.min(cap, Math.max(0, ORDER.indexOf(byAmount)));
    // The wincap headline only shows once the count actually completes.
    if (ORDER[idx] === 'wincap' && amount < ($activeCelebration?.amount ?? 0)) return 'epic';
    return ORDER[idx];
  }

  /* Count the amount up over the first ~65% of the overlay's lifetime. */
  let displayed = 0;
  let shownTier: WinTier = 'big';
  let done = false;
  let raf = 0;
  $: startCountUp($activeCelebration?.amount ?? 0, $activeCelebration?.tier ?? 'big');

  function startCountUp(target: number, finalTier: WinTier): void {
    cancelAnimationFrame(raf);
    done = false;
    if (target <= 0) {
      displayed = 0;
      return;
    }
    if ($prefersReducedMotion) {
      displayed = target;
      shownTier = finalTier;
      done = true;
      return;
    }
    displayed = 0;
    shownTier = 'big';
    const startTime = performance.now();
    const duration = CELEBRATION_DURATION_MS * 0.65;
    const tick = (now: number): void => {
      const p = Math.min(1, (now - startTime) / duration);
      // Ease-out-quad: brisk start, gentle landing on the total.
      displayed = target * (1 - Math.pow(1 - p, 2));
      const next = reachedTier(p >= 1 ? target : displayed, finalTier);
      if (next !== shownTier) {
        shownTier = next;
        sound.play('tierUp');
      }
      if (p < 1) {
        sound.tick(p);
        raf = requestAnimationFrame(tick);
      } else {
        done = true;
        sound.play('countEnd');
      }
    };
    raf = requestAnimationFrame(tick);
  }

  onDestroy(() => cancelAnimationFrame(raf));

  function onKeydown(event: KeyboardEvent): void {
    if (!$activeCelebration) return;
    event.preventDefault();
    dismissCelebration();
  }
</script>

<svelte:window on:keydown={$activeCelebration ? onKeydown : undefined} />

{#if $activeCelebration}
  <div
    class="celebration"
    data-tier={shownTier}
    role="alertdialog"
    aria-modal="false"
    aria-label={$t(titleKey($activeCelebration.tier))}
  >
    <button class="hit-area" on:click={dismissCelebration} aria-label={$t('common.dismiss')}>
      <div class="rays" aria-hidden="true"></div>
      <img class="burst" src={assetUrl('fx/win-plate.webp')} alt="" aria-hidden="true" />
      <div class="plate">
        {#key shownTier}
          <span class="title" data-text={$t(titleKey(shownTier))}>{$t(titleKey(shownTier))}</span>
        {/key}
        <span class="amount" class:landed={done}>{formatCurrency(displayed, $currency, $localeTag)}</span>
        <span class="hint">{$t('win.tapToContinue')}</span>
      </div>
    </button>
  </div>
{/if}

<style>
  .celebration {
    --accent: var(--neon-gold);
    --accent-rgb: 255, 200, 60;
    position: absolute;
    inset: 0;
    z-index: 70;
    display: flex;
    align-items: center;
    justify-content: center;
    /* Translucent core so the canvas fountain reads through; dark rim focuses. */
    background: radial-gradient(
      ellipse at center,
      rgba(8, 3, 24, 0.25) 0%,
      rgba(4, 1, 14, 0.6) 55%,
      rgba(2, 0, 10, 0.9) 100%
    );
    animation: fadeIn 0.25s ease;
  }
  .celebration[data-tier='mega'] {
    --accent: var(--neon-magenta);
    --accent-rgb: 255, 69, 224;
  }
  .celebration[data-tier='epic'],
  .celebration[data-tier='wincap'] {
    --accent: var(--neon-cyan);
    --accent-rgb: 125, 249, 255;
  }
  .hit-area {
    all: unset;
    cursor: pointer;
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    width: 100%;
    height: 100%;
    overflow: hidden;
  }
  .rays {
    position: absolute;
    width: 160vmax;
    height: 160vmax;
    pointer-events: none;
    background: repeating-conic-gradient(
      from 0deg,
      rgba(var(--accent-rgb), 0.2) 0deg 6deg,
      transparent 6deg 18deg
    );
    -webkit-mask-image: radial-gradient(circle, #000 0%, rgba(0, 0, 0, 0.6) 22%, transparent 48%);
    mask-image: radial-gradient(circle, #000 0%, rgba(0, 0, 0, 0.6) 22%, transparent 48%);
    animation: raysSpin 14s linear infinite;
    transition: background 0.3s ease;
  }
  .burst {
    position: absolute;
    width: min(80vmin, 660px);
    height: auto;
    pointer-events: none;
    filter: drop-shadow(0 0 30px rgba(var(--accent-rgb), 0.45));
    animation:
      burstIn 0.5s cubic-bezier(0.2, 1.4, 0.4, 1),
      burstPulse 1.6s ease-in-out 0.5s infinite;
  }
  .plate {
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    gap: 0.5rem;
    padding: 1.6rem 3rem 1.4rem;
    border-radius: 26px;
    border: 2px solid rgba(var(--accent-rgb), 0.9);
    background: linear-gradient(180deg, rgba(255, 255, 255, 0.07), transparent 40%), rgba(10, 4, 30, 0.78);
    box-shadow:
      0 0 50px rgba(var(--accent-rgb), 0.5),
      inset 0 0 32px rgba(var(--accent-rgb), 0.16);
    animation: celebrationPop 0.4s cubic-bezier(0.2, 1.6, 0.4, 1);
    transition:
      border-color 0.3s ease,
      box-shadow 0.3s ease;
  }
  .title {
    position: relative;
    font-family: var(--font-display);
    font-size: clamp(1.7rem, 7vw, 3.6rem);
    font-weight: 900;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    line-height: 1;
    /* Metallic shimmer: a moving highlight across a tier-coloured gradient. */
    background: linear-gradient(
      100deg,
      rgba(var(--accent-rgb), 1) 0%,
      #fff 18%,
      rgba(var(--accent-rgb), 1) 36%,
      rgba(var(--accent-rgb), 0.85) 60%,
      #fff 78%,
      rgba(var(--accent-rgb), 1) 100%
    );
    background-size: 250% 100%;
    -webkit-background-clip: text;
    background-clip: text;
    color: transparent;
    filter: drop-shadow(0 0 14px rgba(var(--accent-rgb), 0.85)) drop-shadow(0 3px 0 rgba(0, 0, 0, 0.6));
    animation:
      stampIn 0.45s cubic-bezier(0.2, 1.7, 0.35, 1),
      shimmer 2.2s linear infinite;
  }
  .amount {
    font-family: var(--font-display);
    font-size: clamp(1.6rem, 6vw, 3rem);
    font-weight: 900;
    font-variant-numeric: tabular-nums;
    color: #fff;
    text-shadow:
      0 0 16px rgba(var(--accent-rgb), 0.9),
      0 0 40px rgba(var(--accent-rgb), 0.45),
      0 3px 0 rgba(0, 0, 0, 0.55);
  }
  .amount.landed {
    animation: amountLand 0.5s cubic-bezier(0.2, 1.8, 0.4, 1);
  }
  .hint {
    font-size: 0.72rem;
    letter-spacing: 0.16em;
    text-transform: uppercase;
    color: var(--text-dim);
  }

  @keyframes raysSpin {
    to {
      transform: rotate(360deg);
    }
  }
  @keyframes burstIn {
    from {
      transform: scale(0.3) rotate(-18deg);
      opacity: 0;
    }
    to {
      transform: scale(1) rotate(0deg);
      opacity: 1;
    }
  }
  @keyframes burstPulse {
    0%,
    100% {
      transform: scale(1);
    }
    50% {
      transform: scale(1.04);
    }
  }
  @keyframes celebrationPop {
    from {
      transform: scale(0.6);
      opacity: 0;
    }
    to {
      transform: scale(1);
      opacity: 1;
    }
  }
  @keyframes stampIn {
    0% {
      transform: scale(2.2);
      opacity: 0;
      letter-spacing: 0.5em;
    }
    60% {
      opacity: 1;
    }
    100% {
      transform: scale(1);
      letter-spacing: 0.12em;
    }
  }
  @keyframes shimmer {
    from {
      background-position: 100% 0;
    }
    to {
      background-position: -150% 0;
    }
  }
  @keyframes amountLand {
    0% {
      transform: scale(1);
    }
    40% {
      transform: scale(1.18);
    }
    100% {
      transform: scale(1);
    }
  }

  @media (prefers-reduced-motion: reduce) {
    .celebration,
    .plate,
    .burst,
    .rays,
    .title,
    .amount.landed {
      animation: none;
    }
  }
</style>
