<script lang="ts">
  /**
   * Root component. Mounts the Pixi stage, runs authentication on load, owns the
   * loading/error states, and orchestrates spins + autoplay by delegating to the
   * core {@link BookPlayer}. It talks to core via stores/bus only.
   */
  import { onMount, onDestroy } from 'svelte';
  import { Stage } from '../scenes/Stage';
  import { parseRgsParams, RgsClient, RgsError, type RgsTransport } from '../core/rgsClient';
  import { resolveTransportMode } from '../core/transportMode';
  // The mock RGS is a demo/QA transport, imported on demand below so a real RGS
  // session never downloads it.
  import { parseReplayMode, loadReplayBooks, makeReplayProvider, replayStatus } from '../core/replayRgs';
  import { BookPlayer } from '../core/bookPlayer';
  import {
    applyBetConfig,
    balance,
    currency,
    isSpinning,
    gameMode,
    errorMessage,
    getCurrentBet,
    lastResult,
    totalWin,
    totalWinLabel,
  } from '../core/gameState';
  import { startAutoplay, stopAutoplay, type AutoplayRunOptions } from '../core/autoplay';
  import { sound } from '../core/sound';
  import { initAudioDirector } from '../core/audioDirector';
  import { buyBonusMode, formatCurrency, activeGameId, WINCAP_MULTIPLIER } from '../config/gameConfig';
  import { t, tn, setLocale, localeTag } from '../core/i18n';
  import { announce, announcement, prefersReducedMotion } from '../core/a11y';
  import { startSession, stopSession } from '../core/session';
  import { track } from '../core/telemetry';

  import LoadingScreen from './LoadingScreen.svelte';
  import BalanceDisplay from './BalanceDisplay.svelte';
  import BetSelector from './BetSelector.svelte';
  import SpinButton from './SpinButton.svelte';
  import WinDisplay from './WinDisplay.svelte';
  import Autoplay from './Autoplay.svelte';
  import BuyBonusButton from './BuyBonusButton.svelte';
  import FreeSpinsBanner from './FreeSpinsBanner.svelte';
  import SoundToggle from './SoundToggle.svelte';
  import TurboToggle from './TurboToggle.svelte';
  import WinCelebration from './WinCelebration.svelte';
  import FreeSpinsSplash from './FreeSpinsSplash.svelte';
  import RealityCheck from './RealityCheck.svelte';
  import AgeGate from './AgeGate.svelte';
  import HudClock from './HudClock.svelte';

  let canvasHost: HTMLDivElement;
  let stage: Stage | null = null;
  let transport: RgsTransport | null = null;
  let player: BookPlayer | null = null;
  let reducedMotionOff: (() => void) | null = null;
  let audioDirectorOff: (() => void) | null = null;

  let loading = true;
  let loadingMessage = tn('app.initializing');
  let usingMock = false;
  let paytableOpen = false;
  // The paytable is only needed on demand: split it out of the boot bundle and
  // fetch it on first open (warmed in the background once boot settles).
  type PaytableComponent = typeof import('./PaytableModal.svelte').default;
  let PaytableModal: PaytableComponent | null = null;
  function loadPaytable(): Promise<PaytableComponent> {
    return import('./PaytableModal.svelte').then((m) => (PaytableModal = m.default));
  }
  async function openPaytable(): Promise<void> {
    if (!PaytableModal) await loadPaytable();
    paytableOpen = true;
  }
  let fps = 0;

  // First-run "Space to spin" hint: desktop pointers only, until the first
  // round settles (lastResult set) — a standard discoverability nudge.
  const finePointer =
    typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? window.matchMedia('(pointer: fine)').matches
      : false;
  $: showSpaceHint = finePointer && !loading && !$isSpinning && !$lastResult;

  // The DOM HUD is absolute-positioned over the canvas. Measure how much space
  // it occupies at the top and bottom (it wraps/grows on narrow screens) and
  // reserve those bands in the Pixi stage, so the board is always fit into — and
  // centred within — the clear area between the controls, never underneath them.
  const insetEls: { top?: HTMLElement; bottom?: HTMLElement } = {};
  let insetObserver: ResizeObserver | null = null;

  function updateInsets(): void {
    const breathing = 8;
    const top = insetEls.top ? insetEls.top.getBoundingClientRect().height : 0;
    const bottom = insetEls.bottom ? insetEls.bottom.getBoundingClientRect().height : 0;
    // Exposed to CSS so the floating win plate can sit clear of the dock.
    document.documentElement.style.setProperty('--hud-bottom-h', `${bottom}px`);
    if (!stage) return;
    stage.setInsets(top + breathing, bottom + breathing);
  }

  /**
   * Svelte action: track a HUD band's live height and keep the stage insets in
   * sync (re-fires on wrap/resize). Attached to the top header and bottom footer.
   */
  function trackInset(node: HTMLElement, which: 'top' | 'bottom') {
    insetEls[which] = node;
    if (typeof ResizeObserver !== 'undefined') {
      insetObserver ??= new ResizeObserver(() => updateInsets());
      insetObserver.observe(node);
    }
    updateInsets();
    return {
      destroy(): void {
        insetObserver?.unobserve(node);
        if (insetEls[which] === node) delete insetEls[which];
      },
    };
  }

  onMount(async () => {
    const bootStart = performance.now();
    void sound.load();
    sound.setMuted(false);
    audioDirectorOff = initAudioDirector();

    const params = parseRgsParams();
    setLocale(params.lang); // RGS lang param → UI locale (falls back to English)
    // Decide the transport. A production build refuses the fake-money mock RGS
    // unless VITE_ENABLE_MOCK_RGS is set — so a missing rgs_url/sessionID in a
    // real deployment fails visibly instead of silently serving the demo.
    const decision = resolveTransportMode(params, {
      prod: import.meta.env.PROD,
      enableMock: import.meta.env.VITE_ENABLE_MOCK_RGS,
    });
    usingMock = decision.mode === 'mock';

    // Build the stage first so the canvas is visible behind the loader. A stuck
    // GPU/driver must never deadlock boot, so bound renderer init with a timeout:
    // on failure we surface an error but still bring up the (DOM) HUD.
    stage = new Stage();
    try {
      await Promise.race([
        stage.init({
          container: canvasHost,
          onFps: (v) => (fps = v),
          reducedMotion: get(prefersReducedMotion),
          onContextLost: () => errorMessage.set(tn('error.renderLost')),
          onContextRestored: () => errorMessage.set(null),
        }),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('renderer init timed out')), 12000)
        ),
      ]);
    } catch (err) {
      errorMessage.set(tn('app.rendererFailed', { message: (err as Error).message }));
    }
    // Follow OS reduce-motion changes mid-session.
    reducedMotionOff = prefersReducedMotion.subscribe((v) => stage?.setReducedMotion(v));

    if (decision.mode === 'refused') {
      // Production build with no real RGS session and no mock opt-in: refuse to
      // run rather than serve a fake-money game. Surface it and stop booting.
      track({ type: 'rgs:error', code: `transport-refused:${decision.reason}` });
      errorMessage.set(tn('error.noSession'));
      loading = false;
      return;
    }

    if (decision.mode === 'mock') {
      const { MockRgsClient } = await import('../core/mockRgs');
      // QA replay viewer: ?replay=base|bonus serves the committed golden-book
      // corpus deterministically (one book per spin) for the active game.
      const replayMode = parseReplayMode(new URLSearchParams(window.location.search).get('replay'));
      if (replayMode) {
        const books = await loadReplayBooks(activeGameId, replayMode);
        if (books.length > 0) {
          transport = new MockRgsClient({
            params,
            startingBalance: 1000,
            bookProvider: makeReplayProvider(books, replayMode),
          });
        }
      }
      transport ??= new MockRgsClient({ params, startingBalance: 1000 });
    } else {
      transport = new RgsClient({ params });
    }
    player = new BookPlayer({ transport });

    // Ambient base-game loop (starts on the first user gesture per autoplay
    // policy; the book player cross-fades it with the bonus loop).
    sound.playMusic('base');

    if (params.currency) currency.set(params.currency);

    await authenticate();
    track({
      type: 'app:loaded',
      ms: Math.round(performance.now() - bootStart),
      game: activeGameId,
      mock: usingMock,
    });
  });

  onDestroy(() => {
    reducedMotionOff?.();
    audioDirectorOff?.();
    insetObserver?.disconnect();
    stopSession();
    stage?.destroy();
    sound.dispose();
  });

  /** Authenticate the session and seed the wallet stores. */
  async function authenticate(): Promise<void> {
    if (!transport) return;
    loading = true;
    loadingMessage = usingMock ? tn('app.startingDemo') : tn('app.authenticating');
    try {
      const auth = await transport.authenticate();
      balance.set(auth.balance.amount);
      currency.set(auth.balance.currency);
      applyBetConfig(auth.config); // the operator's bet sizes for this currency
      startSession(auth.balance.amount); // begin responsible-gaming session tracking
      loading = false;
      void loadPaytable().catch(() => {}); // warm the on-demand chunk
      // Resume an unfinished round instead of starting a new one (RGS contract).
      if (player && auth.round && auth.round.book && auth.round.state !== 'resolved') {
        try {
          await player.resume(auth.round, getCurrentBet());
        } catch (err) {
          handleSpinError(err);
        }
      }
    } catch (err) {
      const message = err instanceof RgsError ? err.message : tn('error.connect');
      errorMessage.set(message);
      loading = false;
    }
  }

  /** Run a single round in the given mode. */
  async function spin(mode: string): Promise<void> {
    if (!player || get(isSpinning)) return;
    track({ type: 'spin:start', mode });
    const started = performance.now();
    announce(tn('a11y.spinStart'));
    try {
      await player.play(getCurrentBet(), mode);
      announceOutcome();
      const r = get(lastResult);
      track({
        type: 'spin:end',
        ms: Math.round(performance.now() - started),
        winMultiplier: r?.payoutMultiplier ?? 0,
        tier: r?.wincap ? 'wincap' : (r?.win ?? 0) > 0 ? 'win' : 'none',
        feature: r?.triggeredFeature ?? false,
      });
    } catch (err) {
      handleSpinError(err);
    }
  }

  /** Mirror the round result into the ARIA live region for screen readers. */
  function announceOutcome(): void {
    const result = get(lastResult);
    if (!result) return;
    const amount = formatCurrency(result.win, get(currency), get(localeTag));
    if (result.wincap) announce(tn('a11y.wincap', { amount }));
    else if (result.triggeredFeature) announce(tn('a11y.featureTriggered', { amount }));
    else if (result.win > 0) announce(tn('a11y.win', { amount }));
    else announce(tn('a11y.noWin'));
  }

  /** Convert spin errors into UI toasts and stop autoplay. */
  function handleSpinError(err: unknown): void {
    stopAutoplay();
    if (err instanceof RgsError) track({ type: 'rgs:error', code: err.message });
    const message =
      err instanceof RgsError ? err.message : ((err as Error)?.message ?? tn('error.spinFailed'));
    errorMessage.set(message);
  }

  function onSpin(): void {
    void spin('base');
  }

  /** Fast-forward the current round's presentation (never its outcome). */
  function onSkip(): void {
    player?.skip();
  }

  /**
   * Space/Enter starts a spin when no interactive control owns the focus, or
   * skips the presentation while a round is playing.
   */
  function onGlobalKeydown(event: KeyboardEvent): void {
    if (loading) return;
    const target = event.target as HTMLElement | null;
    const tag = target?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'BUTTON' || tag === 'A' || target?.isContentEditable)
      return;
    if (event.code === 'Space' || event.key === 'Enter') {
      event.preventDefault();
      if (get(isSpinning)) onSkip();
      else onSpin();
    }
  }

  function onBuyBonus(): void {
    if (buyBonusMode) void spin(buyBonusMode.name);
  }

  /* ------------------------------- autoplay ------------------------------- */

  function onAutoplayStart(event: CustomEvent<AutoplayRunOptions>): void {
    startAutoplay(event.detail, { spin: () => spin('base') });
  }

  /** Lightweight synchronous store read helper. */
  function get<T>(store: { subscribe: (cb: (v: T) => void) => () => void }): T {
    let value!: T;
    const unsub = store.subscribe((v) => (value = v));
    unsub();
    return value;
  }

  function dismissError(): void {
    errorMessage.set(null);
  }
</script>

<svelte:window on:keydown={onGlobalKeydown} />

<div class="game-root">
  <div class="canvas-host" bind:this={canvasHost}></div>

  <!-- Polite live region: mirrors canvas-only outcomes to screen readers. -->
  <div class="sr-only" aria-live="polite" aria-atomic="true">{$announcement}</div>

  {#if !loading}
    <!-- Top HUD -->
    <header class="hud-top" use:trackInset={'top'}>
      <div class="top-left">
        <BalanceDisplay />
        <!-- Accessible name is its visible "Max win N×" text; the title hints
             that it opens the paytable without colliding with the info button's
             "Paytable" label. -->
        <button class="maxwin-chip" on:click={openPaytable} title={$t('paytable.open')}>
          {$t('hud.maxWin', { max: WINCAP_MULTIPLIER.toLocaleString($localeTag) })}
        </button>
      </div>
      <div class="top-center">
        <FreeSpinsBanner />
      </div>
      <div class="top-right">
        <HudClock />
        <TurboToggle />
        <SoundToggle />
        <button class="icon-btn" aria-label={$t('paytable.open')} on:click={openPaytable}> i </button>
      </div>
    </header>

    <div class="win-zone">
      <WinDisplay />
    </div>

    <!-- Bottom control bar -->
    <footer class="hud-bottom" use:trackInset={'bottom'}>
      <div class="left-controls">
        <BetSelector />
        {#if $gameMode === 'base'}
          <BuyBonusButton on:buy={onBuyBonus} />
        {/if}
      </div>
      <div class="center-controls">
        <SpinButton on:spin={onSpin} on:skip={onSkip} />
      </div>
      <div class="right-controls">
        <div class="dock-win panel" role="status">
          <span class="dock-win-label">{$t('hud.win')}</span>
          <span class="dock-win-value num" class:zero={$totalWin === 0}>{$totalWinLabel}</span>
        </div>
        <Autoplay on:start={onAutoplayStart} on:stop={stopAutoplay} />
      </div>
    </footer>

    {#if showSpaceHint}
      <div class="space-hint" aria-hidden="true">{$t('hud.spaceHint')}</div>
    {/if}

    <FreeSpinsSplash />
    <WinCelebration />

    {#if usingMock}
      <div class="dev-badge" title={$t('hud.demoTitle')}>
        {$t('hud.demoBadge', { fps: fps.toFixed(0) })}
      </div>
    {/if}

    {#if $replayStatus}
      <div class="replay-badge" role="status">
        REPLAY · {$replayStatus.mode} · {$replayStatus.index}/{$replayStatus.total}
      </div>
    {/if}
  {/if}

  {#if loading}
    <LoadingScreen message={loadingMessage} />
  {/if}

  {#if $errorMessage}
    <div class="toast panel" role="alert">
      <span>{$errorMessage}</span>
      <button class="toast-close" on:click={dismissError} aria-label={$t('common.dismiss')}>✕</button>
    </div>
  {/if}

  {#if PaytableModal}
    <svelte:component this={PaytableModal} open={paytableOpen} on:close={() => (paytableOpen = false)} />
  {/if}
  <RealityCheck />
  <AgeGate />
</div>

<style>
  .game-root {
    position: relative;
    width: 100%;
    height: 100%;
  }
  .canvas-host {
    position: absolute;
    inset: 0;
  }
  .canvas-host :global(canvas) {
    display: block;
    width: 100%;
    height: 100%;
  }
  .hud-top {
    position: absolute;
    top: 0;
    left: 0;
    right: 0;
    display: flex;
    justify-content: space-between;
    align-items: flex-start;
    padding: env(safe-area-inset-top, 0.6rem) 0.8rem 0.6rem;
    gap: 0.6rem;
    pointer-events: none;
    /* Anchor the HUD as a dock strip rather than pills floating in space. */
    background: linear-gradient(180deg, rgba(4, 1, 14, 0.82) 0%, rgba(4, 1, 14, 0.35) 65%, transparent);
  }
  .hud-top > * {
    pointer-events: auto;
  }
  .top-center {
    flex: 1;
    display: flex;
    justify-content: center;
  }
  .top-left {
    display: flex;
    align-items: center;
    gap: 0.5rem;
  }
  .maxwin-chip {
    height: 28px;
    padding: 0 0.65rem;
    border-radius: 999px;
    border: 1px solid rgba(255, 209, 102, 0.4);
    background: rgba(12, 6, 34, 0.6);
    color: var(--neon-gold);
    font-size: 0.66rem;
    font-weight: 800;
    letter-spacing: 0.1em;
    text-transform: uppercase;
    white-space: nowrap;
  }
  .space-hint {
    position: absolute;
    bottom: 7.6rem;
    left: 50%;
    transform: translateX(-50%);
    padding: 0.3rem 0.9rem;
    border-radius: 999px;
    background: rgba(4, 1, 14, 0.55);
    color: var(--text-dim);
    font-size: 0.72rem;
    letter-spacing: 0.12em;
    text-transform: uppercase;
    pointer-events: none;
    animation: fadeIn 0.6s ease;
  }
  .top-right {
    display: flex;
    gap: 0.5rem;
    align-items: center;
  }
  .icon-btn {
    width: 40px;
    height: 40px;
    border-radius: 50%;
    border: 1px solid rgba(125, 249, 255, 0.35);
    background: rgba(12, 6, 34, 0.6);
    font-weight: 800;
    font-style: italic;
    font-size: 1.1rem;
    color: var(--neon-cyan);
  }
  .win-zone {
    position: absolute;
    /* Ride the frame's lower band: clear of the marquee up top, the symbols in
       the window, and the control dock below. */
    bottom: 25%;
    /* …but never lower than the top of the measured dock, or on phones the
       plate lands on the spin button. */
    bottom: max(25%, calc(var(--hud-bottom-h, 0px) + 0.6rem));
    left: 0;
    right: 0;
    display: flex;
    justify-content: center;
    pointer-events: none;
  }
  .hud-bottom {
    position: absolute;
    bottom: 0;
    left: 0;
    right: 0;
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 0.6rem;
    padding: 0.8rem 1rem calc(env(safe-area-inset-bottom, 0.6rem) + 0.8rem);
    /* Control dock: ground the controls against the starfield. */
    background: linear-gradient(0deg, rgba(4, 1, 14, 0.9) 0%, rgba(4, 1, 14, 0.5) 60%, transparent);
  }
  .dock-win {
    display: flex;
    flex-direction: column;
    align-items: center;
    justify-content: center;
    min-width: 96px;
    padding: 0.3rem 0.8rem;
    border-color: rgba(255, 209, 102, 0.45);
  }
  .dock-win-label {
    font-size: 0.6rem;
    text-transform: uppercase;
    letter-spacing: 0.18em;
    color: var(--text-dim);
  }
  .dock-win-value {
    font-size: 1rem;
    font-weight: 800;
    color: var(--neon-gold);
    font-variant-numeric: tabular-nums;
  }
  .dock-win-value.zero {
    color: var(--text-dim);
  }
  .left-controls,
  .right-controls {
    display: flex;
    gap: 0.6rem;
    align-items: center;
    flex: 1;
  }
  .right-controls {
    justify-content: flex-end;
  }
  .center-controls {
    flex: 0 0 auto;
  }
  .dev-badge {
    position: absolute;
    top: 50%;
    right: 0.6rem;
    transform: translateY(-50%) rotate(90deg);
    transform-origin: right center;
    font-size: 0.6rem;
    letter-spacing: 0.1em;
    color: var(--text-dim);
    opacity: 0.6;
    pointer-events: none;
  }
  .replay-badge {
    position: absolute;
    top: 4.2rem;
    left: 50%;
    transform: translateX(-50%);
    padding: 0.25rem 0.7rem;
    border-radius: 999px;
    border: 1px solid var(--neon-gold);
    background: rgba(12, 6, 34, 0.8);
    color: var(--neon-gold);
    font-size: 0.7rem;
    font-weight: 800;
    letter-spacing: 0.12em;
    pointer-events: none;
    z-index: 80;
  }
  .toast {
    position: absolute;
    top: 4.5rem;
    left: 50%;
    transform: translateX(-50%);
    display: flex;
    align-items: center;
    gap: 0.8rem;
    padding: 0.7rem 1rem;
    border-color: var(--danger);
    color: var(--text);
    max-width: 90vw;
    z-index: 90;
    animation: fadeIn 0.2s ease;
  }
  .toast-close {
    color: var(--danger);
    font-weight: 800;
  }

  @media (orientation: portrait) {
    .hud-bottom {
      flex-wrap: wrap;
      justify-content: center;
    }
    .left-controls,
    .right-controls {
      flex: 1 1 40%;
    }
    .center-controls {
      order: -1;
      flex: 1 1 100%;
      display: flex;
      justify-content: center;
    }
  }

  /* Narrow phones: reclaim the horizontal budget so the HUD clusters never spill
     past the screen edge. Controls shrink in their own scoped styles; here we
     trim the gutters and let each cluster wrap as a graceful last resort. */
  @media (max-width: 380px) {
    .hud-top {
      flex-wrap: wrap;
      padding-left: 0.5rem;
      padding-right: 0.5rem;
    }
    .top-right {
      flex-wrap: wrap;
      justify-content: flex-end;
    }
    .hud-bottom {
      padding-left: 0.5rem;
      padding-right: 0.5rem;
      gap: 0.4rem;
    }
    .left-controls,
    .right-controls {
      gap: 0.4rem;
      min-width: 0;
      flex-wrap: wrap;
      justify-content: center;
    }
    /* The floating win plate still shows wins; reclaim the width. */
    .dock-win {
      display: none;
    }
  }

  /* Phones: the max-win chip and clock are extras — below tablet width they
     crowd the core controls out of the viewport, so shed them first. */
  @media (max-width: 519px) {
    .maxwin-chip {
      display: none;
    }
    .top-right :global(.clock) {
      display: none;
    }
  }
</style>
