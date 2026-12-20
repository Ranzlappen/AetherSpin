<script lang="ts">
  /**
   * The main spin button. While idle it starts a round (disabled when funds are
   * short or autoplay owns the loop); while a round plays it becomes a skip
   * control that fast-forwards the presentation.
   */
  import { isSpinning, insufficientFunds, autoplay } from '../core/gameState';
  import { t } from '../core/i18n';
  import { createEventDispatcher } from 'svelte';

  const dispatch = createEventDispatcher<{ spin: void; skip: void }>();

  $: disabled = $isSpinning ? false : $insufficientFunds || $autoplay.active;

  function onClick(): void {
    if ($isSpinning) {
      dispatch('skip');
      return;
    }
    if (disabled) return;
    dispatch('spin');
  }
</script>

<button
  class="spin-btn"
  class:spinning={$isSpinning}
  {disabled}
  aria-label={$isSpinning ? $t('spin.skip') : $t('spin.label')}
  on:click={onClick}
>
  <div class="halo" aria-hidden="true"></div>
  <div class="disc" aria-hidden="true"></div>
  <div class="ring"></div>
  <span class="glyph">{$isSpinning ? '■' : $t('spin.label')}</span>
  {#if $insufficientFunds && !$isSpinning}
    <span class="hint">{$t('spin.lowBalance')}</span>
  {/if}
</button>

<style>
  .spin-btn {
    position: relative;
    width: 100px;
    height: 100px;
    border-radius: 50%;
    display: flex;
    align-items: center;
    justify-content: center;
    transition: transform 0.12s ease;
  }
  /* Rotating neon rim (cyan ↔ magenta), the button's signature. */
  .halo {
    position: absolute;
    inset: -3px;
    border-radius: 50%;
    background: conic-gradient(from 0deg, #7df9ff, #ff45e0, #b388ff, #7df9ff, #ff45e0, #7df9ff);
    animation: spin 6s linear infinite;
    filter: drop-shadow(0 0 10px rgba(255, 69, 224, 0.65)) drop-shadow(0 0 22px rgba(125, 249, 255, 0.35));
  }
  /* Forged disc: dark metal with a lit dome and a magenta core glow. */
  .disc {
    position: absolute;
    inset: 3px;
    border-radius: 50%;
    background:
      radial-gradient(circle at 50% 22%, rgba(255, 255, 255, 0.35), transparent 42%),
      radial-gradient(circle at 50% 60%, rgba(255, 69, 224, 0.55), rgba(70, 12, 110, 0.9) 58%, #12052c 100%);
    box-shadow:
      inset 0 -6px 14px rgba(0, 0, 0, 0.55),
      inset 0 2px 0 rgba(255, 255, 255, 0.25);
  }
  .spin-btn:not(:disabled) .disc {
    animation: breathe 2.4s ease-in-out infinite;
  }
  .spin-btn:not(:disabled):hover {
    transform: scale(1.05);
  }
  .spin-btn:not(:disabled):active {
    transform: scale(0.94);
  }
  .spin-btn:disabled .halo {
    animation: none;
    filter: grayscale(0.7) brightness(0.7);
  }
  .ring {
    position: absolute;
    inset: 10px;
    border-radius: 50%;
    border: 3px solid transparent;
    border-top-color: #fff;
    border-right-color: var(--neon-cyan);
    opacity: 0;
    filter: drop-shadow(0 0 6px var(--neon-cyan));
  }
  .spinning .ring {
    opacity: 1;
    animation: spin 0.6s linear infinite;
  }
  .spinning .halo {
    animation-duration: 1.2s;
  }
  .glyph {
    position: relative;
    font-family: var(--font-display);
    font-weight: 900;
    font-size: 1.15rem;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    color: #fff;
    text-shadow:
      0 0 10px rgba(125, 249, 255, 0.9),
      0 2px 0 rgba(0, 0, 0, 0.5);
  }
  .hint {
    position: absolute;
    bottom: -1.4rem;
    font-size: 0.6rem;
    color: var(--danger);
    white-space: nowrap;
  }
  @keyframes breathe {
    0%,
    100% {
      box-shadow:
        inset 0 -6px 14px rgba(0, 0, 0, 0.55),
        inset 0 2px 0 rgba(255, 255, 255, 0.25),
        0 0 0 rgba(255, 69, 224, 0);
    }
    50% {
      box-shadow:
        inset 0 -6px 14px rgba(0, 0, 0, 0.55),
        inset 0 2px 0 rgba(255, 255, 255, 0.25),
        0 0 26px rgba(255, 69, 224, 0.55);
    }
  }
</style>
