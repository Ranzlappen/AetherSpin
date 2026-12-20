<script lang="ts">
  /** Animated count-up of the round win amount. */
  import { totalWin, currency } from '../core/gameState';
  import { formatCurrency } from '../config/gameConfig';
  import { t, localeTag } from '../core/i18n';
  import { onDestroy } from 'svelte';
  import { sound } from '../core/sound';
  import { prefersReducedMotion } from '../core/a11y';

  let displayed = 0;
  let raf = 0;
  let target = 0;
  let bump = false;

  function animateTo(value: number): void {
    target = value;
    cancelAnimationFrame(raf);
    if (value === 0) {
      displayed = 0;
      return;
    }
    const start = displayed;
    if ($prefersReducedMotion) {
      displayed = value;
      return;
    }
    // Re-trigger the pop on each increase.
    bump = false;
    requestAnimationFrame(() => (bump = value > start));
    const startTime = performance.now();
    const duration = 700;
    const tick = (now: number): void => {
      const t = Math.min(1, (now - startTime) / duration);
      const eased = 1 - Math.pow(1 - t, 3);
      displayed = start + (target - start) * eased;
      if (t < 1) {
        if (value > start) sound.tick(t);
        raf = requestAnimationFrame(tick);
      }
    };
    raf = requestAnimationFrame(tick);
  }

  $: animateTo($totalWin);

  onDestroy(() => cancelAnimationFrame(raf));
</script>

{#if $totalWin > 0}
  <div class="win panel" class:bump role="status">
    <span class="label">{$t('hud.win')}</span>
    <span class="value num neon-text">{formatCurrency(displayed, $currency, $localeTag)}</span>
  </div>
{/if}

<style>
  .win {
    display: flex;
    flex-direction: column;
    align-items: center;
    padding: 0.4rem 1.2rem;
    border-color: var(--neon-gold);
    animation: fadeIn 0.25s ease;
  }
  .win.bump {
    animation: winBump 0.45s cubic-bezier(0.2, 1.8, 0.4, 1);
  }
  @keyframes winBump {
    0% {
      transform: scale(1);
      box-shadow: 0 0 0 rgba(255, 209, 102, 0);
    }
    35% {
      transform: scale(1.14);
      box-shadow: 0 0 30px rgba(255, 209, 102, 0.6);
    }
    100% {
      transform: scale(1);
      box-shadow: 0 0 0 rgba(255, 209, 102, 0);
    }
  }
  .label {
    font-size: 0.65rem;
    text-transform: uppercase;
    letter-spacing: 0.18em;
    color: var(--neon-gold);
  }
  .value {
    font-size: 1.5rem;
    font-weight: 900;
    color: var(--neon-gold);
  }
</style>
