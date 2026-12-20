<script lang="ts">
  /**
   * Full-screen free-spins splash: the "FREE SPINS" card art with the awarded
   * spin count on the feature intro, or the accumulated TOTAL WIN — rolled up
   * with ticking audio — when the feature ends. Magenta light rays turn behind
   * both. Shown while playback holds on the feature transition; tap/click/key
   * dismisses early. Presentation-only.
   */
  import { onMount, onDestroy } from 'svelte';
  import {
    activeSplash,
    dismissSplash,
    initFreeSpinsSplash,
    SPLASH_DURATION_MS,
  } from '../core/freespinsSplash';
  import { assetUrl } from '../config/assets';
  import { currency } from '../core/gameState';
  import { formatCurrency } from '../config/gameConfig';
  import { t, localeTag } from '../core/i18n';
  import { prefersReducedMotion } from '../core/a11y';
  import { sound } from '../core/sound';

  onMount(() => initFreeSpinsSplash());

  /* Roll the feature total up over most of the splash. */
  let shownTotal = 0;
  let raf = 0;
  $: rollTotal($activeSplash && 'totalWin' in $activeSplash ? $activeSplash.totalWin : 0);

  function rollTotal(target: number): void {
    cancelAnimationFrame(raf);
    if (target <= 0 || $prefersReducedMotion) {
      shownTotal = target;
      return;
    }
    shownTotal = 0;
    const start = performance.now();
    const duration = SPLASH_DURATION_MS * 0.7;
    const step = (now: number): void => {
      const p = Math.min(1, (now - start) / duration);
      shownTotal = target * (1 - Math.pow(1 - p, 2));
      if (p < 1) {
        sound.tick(p);
        raf = requestAnimationFrame(step);
      } else {
        sound.play('countEnd');
      }
    };
    raf = requestAnimationFrame(step);
  }

  onDestroy(() => cancelAnimationFrame(raf));

  function onKeydown(event: KeyboardEvent): void {
    if (!$activeSplash) return;
    event.preventDefault();
    dismissSplash();
  }
</script>

<svelte:window on:keydown={$activeSplash ? onKeydown : undefined} />

{#if $activeSplash}
  <div class="splash" role="alertdialog" aria-modal="false" aria-label={$t('hud.freeSpins')}>
    <button class="hit-area" on:click={dismissSplash} aria-label={$t('common.dismiss')}>
      <div class="rays" aria-hidden="true"></div>
      {#if 'awarded' in $activeSplash}
        <img class="card" src={assetUrl('fx/freespins-card.webp')} alt="" aria-hidden="true" />
        <span class="count">{$t('freeSpins.awarded', { count: $activeSplash.awarded })}</span>
      {:else}
        <span class="summary-label">{$t('freeSpins.totalWin')}</span>
        <span class="summary-amount">
          {formatCurrency(shownTotal, $currency, $localeTag)}
        </span>
      {/if}
    </button>
  </div>
{/if}

<style>
  .splash {
    position: absolute;
    inset: 0;
    z-index: 70;
    display: flex;
    align-items: center;
    justify-content: center;
    background: radial-gradient(ellipse at center, rgba(30, 4, 46, 0.45) 0%, rgba(2, 0, 10, 0.85) 70%);
    animation: fadeIn 0.2s ease;
  }
  .hit-area {
    all: unset;
    cursor: pointer;
    position: relative;
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    gap: 0.4rem;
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
      rgba(255, 69, 224, 0.2) 0deg 5deg,
      transparent 5deg 15deg
    );
    -webkit-mask-image: radial-gradient(circle, #000 0%, rgba(0, 0, 0, 0.5) 25%, transparent 50%);
    mask-image: radial-gradient(circle, #000 0%, rgba(0, 0, 0, 0.5) 25%, transparent 50%);
    animation: raysSpin 18s linear infinite;
  }
  .card {
    position: relative;
    width: min(88vmin, 720px);
    height: auto;
    filter: drop-shadow(0 0 36px rgba(255, 69, 224, 0.55));
    animation:
      splashPop 0.45s cubic-bezier(0.2, 1.5, 0.4, 1),
      cardFloat 2.4s ease-in-out 0.45s infinite;
  }
  .count {
    position: relative;
    font-family: var(--font-display);
    font-size: clamp(1.1rem, 4.4vw, 2rem);
    font-weight: 900;
    letter-spacing: 0.18em;
    text-transform: uppercase;
    color: var(--neon-gold);
    text-shadow:
      0 0 16px rgba(255, 200, 60, 0.8),
      0 3px 0 rgba(0, 0, 0, 0.6);
    animation: countIn 0.5s cubic-bezier(0.2, 1.7, 0.35, 1) 0.2s both;
  }
  .summary-label {
    position: relative;
    font-family: var(--font-display);
    font-size: clamp(1.2rem, 5vw, 2.3rem);
    font-weight: 900;
    letter-spacing: 0.3em;
    text-transform: uppercase;
    color: var(--neon-magenta);
    text-shadow: 0 0 22px rgba(255, 69, 224, 0.8);
    animation: splashPop 0.4s cubic-bezier(0.2, 1.5, 0.4, 1);
  }
  .summary-amount {
    position: relative;
    font-family: var(--font-display);
    font-size: clamp(2.2rem, 10vw, 5rem);
    font-weight: 900;
    font-variant-numeric: tabular-nums;
    color: #fff;
    text-shadow:
      0 0 18px rgba(255, 209, 102, 0.95),
      0 0 52px rgba(255, 209, 102, 0.5),
      0 4px 0 rgba(0, 0, 0, 0.6);
    animation: splashPop 0.5s cubic-bezier(0.2, 1.5, 0.4, 1);
  }
  @keyframes splashPop {
    from {
      transform: scale(0.6);
      opacity: 0;
    }
    to {
      transform: scale(1);
      opacity: 1;
    }
  }
  @keyframes countIn {
    from {
      transform: translateY(14px) scale(1.6);
      opacity: 0;
    }
    to {
      transform: none;
      opacity: 1;
    }
  }
  @keyframes cardFloat {
    0%,
    100% {
      transform: translateY(0) scale(1);
    }
    50% {
      transform: translateY(-6px) scale(1.015);
    }
  }
  @keyframes raysSpin {
    to {
      transform: rotate(360deg);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .splash,
    .card,
    .rays,
    .count,
    .summary-label,
    .summary-amount {
      animation: none;
    }
  }
</style>
