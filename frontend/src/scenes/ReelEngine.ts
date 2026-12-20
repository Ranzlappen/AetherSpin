/**
 * 5x3 reel renderer: the motion and win-presentation layer of the game.
 *
 * Motion: each reel winds up (a small back-kick), accelerates into a
 * motion-blurred spin, then *lands* — the final symbols scroll in from above
 * and the strip overshoots and settles on a damped spring, the way a physical
 * reel does. Trailing reels hang with a glowing anticipation column once two
 * Nova Sigils are already showing. Each landing is reported on the bus
 * (`reel:landed`, `reels:settled`, …) so audio and playback sync to what the
 * player actually sees.
 *
 * Wins: non-winning symbols dim back, winning symbols breathe with an additive
 * bloom, paylines draw themselves left→right with a travelling spark, and after
 * an "all wins" beat the lines cycle one at a time with their amount plates.
 * Scatters pop with a shockwave; wilds expand with a light beam sweeping the
 * reel; multiplier wilds ignite with an animated badge.
 *
 * Symbols prefer loaded art (`symbol:<id>`) and fall back to procedural tiles,
 * so the game still runs with zero art assets. Pixi-only; it reacts to intents
 * emitted on the shared event bus. Presentation never decides an outcome.
 */
import {
  BlurFilter,
  Container,
  Graphics,
  Rectangle,
  Sprite,
  Text,
  TextStyle,
  Texture,
  type Renderer,
  type Ticker,
} from 'pixi.js';
import { get } from 'svelte/store';
import type { Board, Win } from '../../../shared/src/types/events';
import {
  NUM_REELS,
  NUM_ROWS,
  paylines,
  getSymbol,
  getSymbolColor,
  wildSymbolId,
  scatterSymbolId,
  formatCurrency,
} from '../config/gameConfig';
import { bus } from '../core/eventBus';
import { assetRegistry } from '../core/assetLoader';
import { currency, getCurrentBet } from '../core/gameState';
import { localeTag } from '../core/i18n';
import { fxTexture } from './fxTextures';

const SYMBOL_SIZE = 132;
const SYMBOL_GAP = 8;
const CELL = SYMBOL_SIZE + SYMBOL_GAP;
const REEL_WIDTH = CELL;
const BOARD_WIDTH = REEL_WIDTH * NUM_REELS;
const BOARD_HEIGHT = CELL * NUM_ROWS;
const HALF = SYMBOL_SIZE / 2;
/**
 * The delivered frame plate's transparent opening, measured (flood-filled) from
 * the 1152×768 art: x 220–932 (712 wide), y 180–588 (408 tall), centred. The
 * frame is sized so this opening lands `FRAME_MARGIN` px outside the board on
 * every side — the reels sit fully inside the window with a small clean gap, and
 * the foreground plate never slices a symbol.
 */
const FRAME_WINDOW_X = 712 / 1152;
const FRAME_WINDOW_Y = 408 / 768;
/** Clean gap (px) between the board edge and the metal opening, each side. */
const FRAME_MARGIN = 16;

/* ------------------------------ motion tuning ------------------------------ */

/** Top scroll speed (px/s) — normal / turbo. */
const SPEED = { normal: 2700, turbo: 3600 } as const;
/** Back-kick before the spin: duration (s) and lift (px). */
const WINDUP = { normal: { t: 0.11, px: 22 }, turbo: { t: 0.06, px: 10 } } as const;
/** Spin-up acceleration time (s). */
const ACCEL_S = 0.16;
/** Cascade delay between reels starting (s). */
const START_STAGGER_S = { normal: 0.055, turbo: 0.025 } as const;
/** Stop schedule (ms after reveal): first reel, then per-reel stagger. */
const STOP = { normal: { first: 260, step: 210 }, turbo: { first: 70, step: 85 } } as const;
/** Extra hang per anticipating reel (ms). */
const ANTICIPATION_MS = { normal: 1150, turbo: 420 } as const;
/** Landing spring: stiffness ω (rad/s) and damping ratio ζ. */
const SPRING = { omega: 62, zeta: 0.42 } as const;
/** Speed above which symbols swap to their motion-blurred textures. */
const BLUR_SPEED = 900;

/* ---------------------------- win presentation ---------------------------- */

/** "All wins" beat before line-by-line cycling starts (s). */
const ALL_WINS_S = 1.5;
/** Time each individual line is shown while cycling (s). */
const LINE_CYCLE_S = 1.15;
/** Payline draw-on time (s). */
const LINE_DRAW_S = 0.32;

/** A single symbol cell. */
interface Cell {
  /** Positioned in the reel (scroll offset applies to `y`). */
  container: Container;
  /** Centre-pivoted group: scale/pulse/dim apply here. */
  body: Container;
  /** Soft tinted glow behind the symbol (wins, scatters). */
  under: Sprite;
  /** The symbol art (sharp or motion-blurred texture). */
  tile: Sprite;
  /** Additive copy of the art for the win shine. */
  bloom: Sprite;
  glyph: Text;
  badge: Container;
  badgeText: Text;
  symbolId: string;
  blurred: boolean;
  /** Scale spring (displacement from rest and velocity) for pops. */
  pop: number;
  popV: number;
  /** Win state: 'none' (neutral), 'win' (lit), 'dim' (pushed back). */
  state: 'none' | 'win' | 'dim';
  /** Eased 0..1 toward the state's look. */
  lit: number;
  dimmed: number;
  /** Badge pop-in progress 0..1 (≥1 = settled). */
  badgeT: number;
  /** Brief bright flash level (decays). */
  flash: number;
}

type ReelPhase = 'idle' | 'start' | 'spin' | 'land' | 'bounce';

/** Per-reel spin state. */
interface ReelState {
  cells: Cell[];
  phase: ReelPhase;
  /** Seconds spent in the current phase. */
  t: number;
  /** Delay before this reel starts (cascade). */
  startDelay: number;
  offset: number;
  speed: number;
  maxSpeed: number;
  /** `elapsed` (ms) at which this reel begins landing. */
  stopAt: number;
  pendingBoard: string[] | null;
  /** Symbols still to feed in from the top while landing (bottom row first). */
  feed: string[];
  /** Landing spring velocity (px/s). */
  v: number;
  /** Currently hanging with the anticipation column lit. */
  anticipating: boolean;
  /** Scheduled to hang once the reel before it lands (2+ scatters before it). */
  willAnticipate: boolean;
}

/** A short-lived FX sprite (ring, spark, flash) advanced by `update`. */
interface Fx {
  sprite: Sprite;
  life: number;
  max: number;
  step: (fx: Fx, p: number, dt: number) => void;
}

/** One win prepared for presentation. */
interface PreparedWin {
  cells: Array<{ reel: number; row: number }>;
  color: number;
  points: number[] | null;
  label: string;
  isCluster: boolean;
}

/** Renders and animates the reels. */
export class ReelEngine {
  /** Root container to add to the stage. */
  readonly view = new Container();

  private readonly reels: ReelState[] = [];
  private readonly reelContainers: Container[] = [];
  private readonly maskGfx = new Graphics();
  private readonly frame = new Graphics();
  /** Solid, opaque reel-cabinet backdrop drawn behind the symbols. */
  private readonly boardBackdrop = new Graphics();
  private frameArt: Sprite | null = null;
  /** Wordmark marquee sitting on the frame's top metal band. */
  private logoArt: Sprite | null = null;
  /** Anticipation columns (one per reel), above the symbols. */
  private readonly antLayer = new Container();
  private readonly antBeams: Sprite[] = [];
  private readonly lineOverlay = new Graphics();
  /** Additive FX (sparks, rings, beams) above the symbols. */
  private readonly fxLayer = new Container();
  /** Win amount plates — above the frame so they're never clipped. */
  private readonly labelLayer = new Container();
  private readonly fx: Fx[] = [];
  private readonly textureCache = new Map<string, Texture>();
  private readonly blurCache = new Map<string, Texture>();
  /** Alpha-trimmed views over registry art (share their source — see destroy). */
  private readonly trimmedViews = new Set<Texture>();
  /** Textures generated here (procedural tiles, blur variants) — fully owned. */
  private readonly ownedTextures = new Set<Texture>();
  private readonly renderer: Renderer;
  private elapsed = 0;
  private board: Board = [];
  private spinResolve: (() => void) | null = null;
  private turbo = false;
  private pendingSkip = false;
  private reducedMotion = false;
  private pendingBadges: Array<{ reel: number; row: number; value: number }> = [];
  private pendingExpanded: Set<number> = new Set();
  /** Scheduled wild-expansion conversions (absolute `elapsed` ms). */
  private expansions: Array<{ at: number; reel: number; row: number }> = [];
  /** Running count of scatters landed this spin. */
  private scattersLanded = 0;
  /** Active win presentation (null when idle). */
  private winShow: {
    wins: PreparedWin[];
    t: number;
    /** -1 = all-wins beat; otherwise the cycling line index. */
    index: number;
    /** When the current view started (s, in winShow time). */
    since: number;
  } | null = null;
  private readonly sparkSprite: Sprite;
  private idleGlintIn = 2.5;

  constructor(renderer: Renderer) {
    this.renderer = renderer;
    this.buildFrame();
    this.buildReels();
    this.buildAnticipation();
    this.view.addChild(this.lineOverlay);
    this.view.addChild(this.fxLayer);
    this.sparkSprite = new Sprite(fxTexture('spark'));
    this.sparkSprite.anchor.set(0.5);
    this.sparkSprite.blendMode = 'add';
    this.sparkSprite.visible = false;
    this.fxLayer.addChild(this.sparkSprite);
    this.applyMask();
    // Lift the metal plate to the foreground so the reels spin *behind* the
    // frame (its inner lip overlaps the reel edges) rather than the symbols
    // floating on top of it. Re-adding moves the existing child to the top.
    if (this.frameArt) this.view.addChild(this.frameArt);
    // The marquee sits on the plate's top band, so it rides above the plate.
    if (this.logoArt) this.view.addChild(this.logoArt);
    this.view.addChild(this.labelLayer);
    this.subscribe();
  }

  /** Width/height of the reel board in pixels (for layout). */
  get boardSize(): { width: number; height: number } {
    return { width: BOARD_WIDTH, height: BOARD_HEIGHT };
  }

  /**
   * Footprint the stage should fit into the viewport: the art frame's full
   * extent when it loaded, else the board plus the procedural frame margin.
   */
  get fitSize(): { width: number; height: number } {
    if (this.frameArt) return { width: this.frameArt.width, height: this.frameArt.height };
    return { width: BOARD_WIDTH + 24, height: BOARD_HEIGHT + 24 };
  }

  /** Follow OS "reduce motion": no pulsing, sparks or overshoot flourishes. */
  setReducedMotion(reduced: boolean): void {
    this.reducedMotion = reduced;
  }

  /* --------------------------------- build --------------------------------- */

  /**
   * Build the frame around the reels: a solid reel-cabinet backdrop, then the
   * final frame plate (`ui:frame`) on top of it when loaded — scaled so its
   * transparent window wraps the board; otherwise the procedural neon frame.
   */
  private buildFrame(): void {
    this.buildBoardBackdrop();
    const art = assetRegistry.getTexture('ui:frame');
    if (art) {
      this.frameArt = new Sprite(art);
      this.frameArt.width = (BOARD_WIDTH + FRAME_MARGIN * 2) / FRAME_WINDOW_X;
      this.frameArt.height = (BOARD_HEIGHT + FRAME_MARGIN * 2) / FRAME_WINDOW_Y;
      this.frameArt.x = (BOARD_WIDTH - this.frameArt.width) / 2;
      this.frameArt.y = (BOARD_HEIGHT - this.frameArt.height) / 2;
      this.view.addChild(this.frameArt);
      this.buildLogoMarquee();
      return;
    }
    this.frame
      .roundRect(-12, -12, BOARD_WIDTH + 24, BOARD_HEIGHT + 24, 18)
      .stroke({ color: 0x7df9ff, width: 3, alpha: 0.8 });
    this.view.addChild(this.frame);
  }

  /**
   * The wordmark rendered as a cabinet marquee, centred on the metal band
   * between the frame's top edge and the reel window.
   */
  private buildLogoMarquee(): void {
    if (!this.frameArt) return;
    const art = assetRegistry.getTexture('brand:logo');
    if (!art) return;
    const texture = trimTexture(art);
    if (texture !== art) this.trimmedViews.add(texture);
    const bandTop = this.frameArt.y;
    const bandHeight = -FRAME_MARGIN - bandTop;
    if (bandHeight <= 0) return;
    const logo = new Sprite(texture);
    const fit = Math.min((bandHeight * 0.92) / texture.height, (this.frameArt.width * 0.42) / texture.width);
    logo.width = texture.width * fit;
    logo.height = texture.height * fit;
    logo.anchor.set(0.5);
    logo.x = BOARD_WIDTH / 2;
    logo.y = bandTop + bandHeight * 0.5;
    this.logoArt = logo;
    this.view.addChild(logo);
  }

  /**
   * Draw the opaque reel-cabinet backdrop: a solid base overfilling the frame
   * window, five reel faces with a cylindrical shading ramp (dark edges, lit
   * centre) and dark gutters, plus top/bottom inner shadows for depth.
   */
  private buildBoardBackdrop(): void {
    const padX = 52;
    const padY = 60;
    const x = -padX;
    const y = -padY;
    const w = BOARD_WIDTH + padX * 2;
    const h = BOARD_HEIGHT + padY * 2;
    const g = this.boardBackdrop;
    g.clear();
    g.roundRect(x, y, w, h, 22).fill({ color: 0x07031a });
    const ramp = [0x0d0830, 0x130c3c, 0x1a1149, 0x1e1452, 0x1a1149, 0x130c3c, 0x0d0830];
    for (let r = 0; r < NUM_REELS; r++) {
      const cx = r * REEL_WIDTH + 3;
      const cw = REEL_WIDTH - 6;
      // Cylinder shading: vertical bands from dark edges to a lit centre.
      const band = cw / ramp.length;
      ramp.forEach((color, i) => g.rect(cx + i * band, y, band + 0.5, h).fill({ color }));
      // Thin specular line down the reel centre.
      g.rect(cx + cw / 2 - 1, y, 2, h).fill({ color: 0x3a2b80, alpha: 0.35 });
      if (r > 0) g.rect(r * REEL_WIDTH - 1.5, y, 3, h).fill({ color: 0x020008 });
    }
    // Inner top/bottom shadows (curved-drum falloff).
    for (let i = 0; i < 4; i++) {
      g.rect(x, -8 + i * 6, w, 8).fill({ color: 0x000000, alpha: 0.32 - i * 0.07 });
      g.rect(x, BOARD_HEIGHT - i * 6, w, 8).fill({ color: 0x000000, alpha: 0.32 - i * 0.07 });
    }
    this.view.addChild(g);
  }

  /** Construct every reel and cell with placeholder symbols. */
  private buildReels(): void {
    for (let r = 0; r < NUM_REELS; r++) {
      const reelContainer = new Container();
      reelContainer.x = r * REEL_WIDTH;
      this.view.addChild(reelContainer);
      this.reelContainers.push(reelContainer);
      const cells: Cell[] = [];
      // One extra cell above and below for seamless spin scroll.
      for (let row = 0; row < NUM_ROWS + 2; row++) {
        const cell = this.makeCell(randomSpinSymbol());
        cell.container.x = SYMBOL_GAP / 2;
        cell.container.y = (row - 1) * CELL + SYMBOL_GAP / 2;
        reelContainer.addChild(cell.container);
        cells.push(cell);
      }
      this.reels.push({
        cells,
        phase: 'idle',
        t: 0,
        startDelay: 0,
        offset: 0,
        speed: 0,
        maxSpeed: SPEED.normal,
        stopAt: 0,
        pendingBoard: null,
        feed: [],
        v: 0,
        anticipating: false,
        willAnticipate: false,
      });
    }
  }

  /** One glowing column per reel, shown while that reel is anticipating. */
  private buildAnticipation(): void {
    for (let r = 0; r < NUM_REELS; r++) {
      const beam = new Sprite(fxTexture('beam'));
      beam.anchor.set(0.5);
      beam.x = r * REEL_WIDTH + CELL / 2;
      beam.y = BOARD_HEIGHT / 2;
      beam.width = REEL_WIDTH * 1.5;
      beam.height = BOARD_HEIGHT * 1.25;
      beam.tint = 0xff45e0;
      beam.blendMode = 'add';
      beam.alpha = 0;
      beam.visible = false;
      this.antLayer.addChild(beam);
      this.antBeams.push(beam);
    }
    this.view.addChild(this.antLayer);
  }

  /** Clip spinning symbols, beams and lines to the board. */
  private applyMask(): void {
    this.maskGfx.rect(0, 0, BOARD_WIDTH, BOARD_HEIGHT).fill({ color: 0xffffff });
    this.view.addChild(this.maskGfx);
    for (const reelContainer of this.reelContainers) reelContainer.mask = this.maskGfx;
    this.lineOverlay.mask = this.maskGfx;
    this.antLayer.mask = this.maskGfx;
  }

  /** Create a single symbol cell. */
  private makeCell(symbolId: string): Cell {
    const container = new Container();
    const body = new Container();
    body.x = HALF;
    body.y = HALF;
    container.addChild(body);

    const under = new Sprite(assetRegistry.getTexture('fx:cellGlow') ?? fxTexture('glow'));
    under.anchor.set(0.5);
    under.width = CELL * 1.3;
    under.height = CELL * 1.3;
    under.blendMode = 'add';
    under.alpha = 0;
    under.visible = false;
    body.addChild(under);

    const tile = new Sprite(Texture.EMPTY);
    tile.anchor.set(0.5);
    body.addChild(tile);

    const bloom = new Sprite(Texture.EMPTY);
    bloom.anchor.set(0.5);
    bloom.blendMode = 'add';
    bloom.alpha = 0;
    bloom.visible = false;
    body.addChild(bloom);

    const glyph = new Text({
      text: '',
      style: new TextStyle({
        fontFamily: 'Orbitron, Arial, sans-serif',
        fontSize: 52,
        fontWeight: '900',
        fill: 0xffffff,
        align: 'center',
      }),
    });
    glyph.anchor.set(0.5);
    body.addChild(glyph);

    const { badge, badgeText } = makeBadge();
    badge.x = HALF - 24;
    badge.y = -HALF + 24;
    badge.visible = false;
    body.addChild(badge);

    const cell: Cell = {
      container,
      body,
      under,
      tile,
      bloom,
      glyph,
      badge,
      badgeText,
      symbolId,
      blurred: false,
      pop: 0,
      popV: 0,
      state: 'none',
      lit: 0,
      dimmed: 0,
      badgeT: 1,
      flash: 0,
    };
    this.setCellSymbol(cell, symbolId);
    return cell;
  }

  /* -------------------------------- textures ------------------------------- */

  /**
   * The tile texture for a symbol id. Prefers loaded art (`symbol:<id>`) and
   * falls back to a procedural tile when none is present.
   */
  private symbolTexture(symbolId: string): Texture {
    const cached = this.textureCache.get(symbolId);
    if (cached) return cached;
    const art = assetRegistry.getTexture(`symbol:${symbolId}`);
    if (art) {
      // Trim the delivered plates' generous padding so the artwork itself is
      // what gets fitted into the cell.
      const trimmed = trimTexture(art);
      if (trimmed !== art) this.trimmedViews.add(trimmed);
      this.textureCache.set(symbolId, trimmed);
      return trimmed;
    }
    const color = parseInt(getSymbolColor(symbolId).replace('#', ''), 16);
    const g = new Graphics();
    g.roundRect(0, 0, SYMBOL_SIZE, SYMBOL_SIZE, 14).fill({ color: 0x0d0726 });
    g.roundRect(3, 3, SYMBOL_SIZE - 6, SYMBOL_SIZE - 6, 12).fill({ color, alpha: 0.16 });
    g.roundRect(3, 3, SYMBOL_SIZE - 6, SYMBOL_SIZE - 6, 12).stroke({ color, width: 3, alpha: 0.9 });
    const tex = this.renderer.generateTexture(g);
    g.destroy();
    this.ownedTextures.add(tex);
    this.textureCache.set(symbolId, tex);
    return tex;
  }

  /** Display size for a texture fitted into the cell. */
  private fitFor(texture: Texture): { w: number; h: number } {
    const box = SYMBOL_SIZE * (this.trimmedViews.has(texture) ? 0.98 : 1);
    const fit = Math.min(box / texture.width, box / texture.height);
    return { w: texture.width * fit, h: texture.height * fit };
  }

  /**
   * A vertically motion-blurred render of the symbol, baked once per id at the
   * on-screen size (a live BlurFilter on five moving reels would cost far more,
   * especially on software/mobile GPUs). Falls back to the sharp texture.
   */
  private blurTexture(symbolId: string): Texture {
    const cached = this.blurCache.get(symbolId);
    if (cached) return cached;
    const sharp = this.symbolTexture(symbolId);
    let tex = sharp;
    try {
      const { w, h } = this.fitFor(sharp);
      const pad = 28;
      const holder = new Container();
      const s = new Sprite(sharp);
      s.width = w;
      s.height = h * 1.08;
      s.x = pad;
      s.y = pad;
      const blur = new BlurFilter({ strength: 0, quality: 3 });
      blur.strengthX = 0;
      blur.strengthY = 9;
      s.filters = [blur];
      holder.addChild(s);
      tex = this.renderer.generateTexture({
        target: holder,
        frame: new Rectangle(0, 0, w + pad * 2, h * 1.08 + pad * 2),
      });
      holder.destroy({ children: true });
      blur.destroy();
      this.ownedTextures.add(tex);
    } catch {
      tex = sharp;
    }
    this.blurCache.set(symbolId, tex);
    return tex;
  }

  /** Render a symbol into a cell (sharp or blurred). */
  private setCellSymbol(cell: Cell, symbolId: string, blurred = false): void {
    cell.symbolId = symbolId;
    cell.blurred = blurred;
    const sharp = this.symbolTexture(symbolId);
    const { w, h } = this.fitFor(sharp);
    if (blurred) {
      const bt = this.blurTexture(symbolId);
      cell.tile.texture = bt;
      // The baked texture is already at on-screen size (padding included).
      cell.tile.width = bt === sharp ? w : bt.width;
      cell.tile.height = bt === sharp ? h : bt.height;
      cell.tile.alpha = 0.92;
    } else {
      cell.tile.texture = sharp;
      cell.tile.width = w;
      cell.tile.height = h;
      cell.tile.alpha = 1;
    }
    cell.bloom.texture = sharp;
    cell.bloom.width = w * 1.06;
    cell.bloom.height = h * 1.06;
    cell.bloom.tint = parseInt(getSymbolColor(symbolId).replace('#', ''), 16);

    // The procedural glyph letter is only a stand-in for missing art.
    const hasArt = assetRegistry.has(`symbol:${symbolId}`);
    cell.glyph.visible = !hasArt;
    const meta = getSymbol(symbolId);
    cell.glyph.text = hasArt ? '' : labelFor(symbolId);
    cell.glyph.style.fill = getSymbolColor(symbolId);
    cell.glyph.style.fontSize = meta?.kind === 'low' ? 44 : 52;
    cell.badge.visible = false;
  }

  /* --------------------------------- events -------------------------------- */

  /** Subscribe to bus intents. */
  private subscribe(): void {
    bus.on('reels:spin', (p) => this.startSpin(p.turbo));
    bus.on('board:reveal', (p) => this.revealBoard(p.board, p));
    bus.on('wins:lines', (p) => this.highlightWins(p.wins, p.betPerLine));
    bus.on('reels:skip', () => this.skipToSettle());
    bus.on('wins:scatter', (p) => this.highlightScatters(p.amount));
  }

  /** Light every visible scatter for a scatter pay (amount = bet multiple). */
  private highlightScatters(amount: number): void {
    const cells: Array<{ reel: number; row: number }> = [];
    this.board.forEach((col, reel) =>
      col.forEach((sym, row) => {
        if (sym === scatterSymbolId) cells.push({ reel, row });
      })
    );
    if (!cells.length) return;
    const label = amount > 0 ? formatCurrency(amount * getCurrentBet(), get(currency), get(localeTag)) : '';
    const color = parseInt(getSymbolColor(scatterSymbolId).replace('#', ''), 16);
    const prior = this.winShow?.wins ?? [];
    this.winShow = {
      wins: [...prior, { cells, color, points: null, label, isCluster: false }],
      t: 0,
      index: -1,
      since: 0,
    };
    for (const c of cells) this.spawnRing(c.reel, c.row, color, 1.8);
    this.applyWinView();
  }

  /** Begin spinning every reel (cascaded wind-up → blurred spin). */
  startSpin(turbo = false): void {
    this.clearHighlights();
    this.turbo = turbo;
    this.pendingSkip = false;
    this.scattersLanded = 0;
    this.expansions = [];
    const mode = turbo ? 'turbo' : 'normal';
    let started = false;
    for (let r = 0; r < NUM_REELS; r++) {
      const reel = this.reels[r];
      reel.pendingBoard = null;
      reel.feed = [];
      reel.anticipating = false;
      if (reel.phase !== 'idle') continue;
      reel.phase = 'start';
      reel.t = 0;
      reel.startDelay = r * START_STAGGER_S[mode];
      reel.speed = 0;
      reel.maxSpeed = SPEED[mode];
      started = true;
    }
    if (started) bus.emit('reels:started', { turbo });
  }

  /**
   * Settle every spinning reel now (player skip). If the final board hasn't
   * been revealed yet the skip is remembered and applied as soon as it
   * arrives — a skip must never invent an outcome.
   */
  private skipToSettle(): void {
    const revealed = this.reels.some((reel) => reel.pendingBoard !== null);
    if (!revealed) {
      this.pendingSkip = true;
      return;
    }
    this.reels.forEach((reel, r) => {
      if (reel.phase !== 'idle' && reel.phase !== 'bounce' && reel.pendingBoard) this.snapLand(reel, r);
    });
  }

  /**
   * Reveal a final board, landing reels in a staggered cascade. Trailing reels
   * hang (anticipation) while two or more scatters are already showing on the
   * reels before them. Resolves once every reel is at rest.
   */
  revealBoard(
    board: Board,
    opts?: {
      expandedReels?: number[];
      multiplierWilds?: Array<{ reel: number; row: number; value: number }>;
      anticipation?: boolean;
      turbo?: boolean;
    }
  ): Promise<void> {
    this.board = board.map((col) => [...col]);
    const turbo = opts?.turbo ?? this.turbo;
    const mode = turbo ? 'turbo' : 'normal';

    // Free-spin reveals arrive with the reels already stopped: kick any idle
    // reel back into motion so every free spin visibly spins to its result.
    if (this.reels.some((reel) => reel.phase === 'idle')) {
      this.clearHighlights();
      this.turbo = turbo;
      this.scattersLanded = 0;
      let started = false;
      for (let r = 0; r < NUM_REELS; r++) {
        const reel = this.reels[r];
        if (reel.phase !== 'idle') continue;
        reel.phase = 'start';
        reel.t = 0;
        reel.startDelay = r * START_STAGGER_S[mode];
        reel.speed = 0;
        reel.maxSpeed = SPEED[mode];
        started = true;
      }
      if (started) bus.emit('reels:started', { turbo });
    }

    return new Promise<void>((resolve) => {
      this.spinResolve = resolve;
      const base = this.elapsed;
      let hang = 0;
      let scattersBefore = 0;
      for (let r = 0; r < NUM_REELS; r++) {
        const reel = this.reels[r];
        // The renderer lands the *original* column; expanding wilds then sweep
        // it to wilds on screen (see `beginExpansion`).
        reel.pendingBoard = [...(this.board[r] ?? [])];
        reel.feed = [];
        // Anticipation: this reel hangs if two+ scatters already show before it.
        const anticipate = scattersBefore >= 2;
        if (anticipate) hang += ANTICIPATION_MS[mode];
        reel.anticipating = false;
        reel.willAnticipate = anticipate;
        reel.stopAt = base + STOP[mode].first + r * STOP[mode].step + hang;
        scattersBefore += countIn(this.board[r], scatterSymbolId);
      }
      this.pendingBadges = opts?.multiplierWilds ?? [];
      this.pendingExpanded = new Set(opts?.expandedReels ?? []);
      if (this.pendingSkip) {
        this.pendingSkip = false;
        this.skipToSettle();
      }
    });
  }

  /* -------------------------------- landing -------------------------------- */

  /** Begin feeding the final symbols in from above (bottom row first). */
  private beginLanding(reel: ReelState): void {
    const syms = reel.pendingBoard ?? [];
    reel.phase = 'land';
    reel.t = 0;
    // Wrap order puts each fed symbol into the top cell, so feed bottom → top,
    // then one filler that ends up just above the window.
    reel.feed = [...syms].reverse();
    reel.feed.push(randomSpinSymbol());
  }

  /** Instant landing (skip): arrange the final symbols and give a small bounce. */
  private snapLand(reel: ReelState, r: number): void {
    const syms = reel.pendingBoard ?? this.board[r] ?? [];
    for (let row = 0; row < NUM_ROWS; row++) this.setCellSymbol(reel.cells[row + 1], syms[row] ?? 'L5');
    this.setCellSymbol(reel.cells[0], randomSpinSymbol());
    this.setCellSymbol(reel.cells[NUM_ROWS + 1], randomSpinSymbol());
    reel.feed = [];
    reel.offset = 0;
    this.onTouchdown(reel, r, 700);
  }

  /** The final symbols are in place: start the overshoot spring + land FX. */
  private onTouchdown(reel: ReelState, r: number, velocity: number): void {
    reel.phase = 'bounce';
    reel.t = 0;
    reel.v = this.reducedMotion ? Math.min(velocity, 400) : velocity;
    reel.speed = 0;
    for (const cell of reel.cells) if (cell.blurred) this.setCellSymbol(cell, cell.symbolId, false);

    // Multiplier-wild badges ignite on landing.
    let topMultiplier = 0;
    for (const mw of this.pendingBadges) {
      if (mw.reel !== r || mw.value <= 1) continue;
      const cell = reel.cells[mw.row + 1];
      cell.badge.visible = true;
      cell.badgeText.text = `×${mw.value}`;
      cell.badgeT = 0;
      cell.flash = 1;
      topMultiplier = Math.max(topMultiplier, mw.value);
      this.spawnRing(r, mw.row, 0xff45e0, 1.1);
    }
    if (topMultiplier > 0) bus.emit('fx:multiplierWild', { value: topMultiplier });

    // Scatters pop with a shockwave.
    let scatterOnReel = false;
    for (let row = 0; row < NUM_ROWS; row++) {
      const cell = reel.cells[row + 1];
      if (cell.symbolId !== scatterSymbolId) continue;
      scatterOnReel = true;
      this.scattersLanded++;
      cell.popV += 5.5;
      cell.flash = 1;
      this.spawnRing(r, row, 0xff45e0, 1.6);
      this.spawnFlash(r, row, 0xff8af0);
    }

    if (this.pendingExpanded.has(r)) this.beginExpansion(r);

    // Anticipation hands over to the next reel that should hang.
    reel.anticipating = false;
    const next = this.reels[r + 1] as ReelState | undefined;
    if (next && next.willAnticipate && next.phase !== 'idle' && next.phase !== 'bounce') {
      next.anticipating = true;
      next.maxSpeed *= 1.12;
      bus.emit('reels:anticipate', { reel: r + 1 });
    }

    const last = this.reels.every((rs, i) => i === r || rs.phase === 'bounce' || rs.phase === 'idle');
    bus.emit('reel:landed', { reel: r, scatterOnReel, scatters: this.scattersLanded, last });
  }

  /**
   * Expanding wild: a light beam erupts from the wild's row and sweeps the
   * reel; every other row flips to a wild as the beam reaches it.
   */
  private beginExpansion(r: number): void {
    const col = this.board[r] ?? [];
    const wildRows = col.map((s, i) => (s === wildSymbolId ? i : -1)).filter((i) => i >= 0);
    const origin = wildRows.length ? wildRows[0] : 1;
    bus.emit('fx:expandWild', { reel: r });
    const stepMs = this.turbo || this.reducedMotion ? 40 : 130;
    for (let row = 0; row < NUM_ROWS; row++) {
      if (col[row] === wildSymbolId) continue;
      this.expansions.push({ at: this.elapsed + 90 + Math.abs(row - origin) * stepMs, reel: r, row });
    }
    // The beam itself.
    const beam = new Sprite(fxTexture('beam'));
    beam.anchor.set(0.5);
    beam.blendMode = 'add';
    beam.tint = 0x7df9ff;
    beam.x = r * REEL_WIDTH + CELL / 2;
    beam.y = origin * CELL + CELL / 2;
    beam.width = REEL_WIDTH * 1.25;
    beam.height = 10;
    this.fxLayer.addChild(beam);
    this.fx.push({
      sprite: beam,
      life: 0.75,
      max: 0.75,
      step: (_f, p) => {
        const grow = Math.min(1, p / 0.35);
        beam.height = 10 + (BOARD_HEIGHT * 1.6 - 10) * easeOutCubic(grow);
        beam.y =
          origin * CELL + CELL / 2 + (BOARD_HEIGHT / 2 - (origin * CELL + CELL / 2)) * easeOutCubic(grow);
        beam.alpha = p < 0.35 ? 1 : 1 - (p - 0.35) / 0.65;
      },
    });
  }

  /* ---------------------------------- FX ----------------------------------- */

  /** Expanding shockwave ring at a cell. */
  private spawnRing(reel: number, row: number, color: number, scale = 1.4): void {
    if (this.reducedMotion) return;
    const s = new Sprite(fxTexture('ring'));
    s.anchor.set(0.5);
    s.blendMode = 'add';
    s.tint = color;
    s.x = reel * REEL_WIDTH + CELL / 2;
    s.y = row * CELL + CELL / 2;
    this.fxLayer.addChild(s);
    this.fx.push({
      sprite: s,
      life: 0.55,
      max: 0.55,
      step: (_f, p) => {
        const k = CELL * (0.4 + scale * easeOutCubic(p));
        s.width = k;
        s.height = k;
        s.alpha = 1 - p;
      },
    });
  }

  /** Quick additive flash over a cell. */
  private spawnFlash(reel: number, row: number, color: number): void {
    const s = new Sprite(fxTexture('glow'));
    s.anchor.set(0.5);
    s.blendMode = 'add';
    s.tint = color;
    s.x = reel * REEL_WIDTH + CELL / 2;
    s.y = row * CELL + CELL / 2;
    s.width = CELL * 2.2;
    s.height = CELL * 2.2;
    this.fxLayer.addChild(s);
    this.fx.push({
      sprite: s,
      life: 0.4,
      max: 0.4,
      step: (_f, p) => {
        s.alpha = (1 - p) * 0.9;
      },
    });
  }

  /* ---------------------------------- wins --------------------------------- */

  /**
   * Present wins: dim the rest of the board, light the winning symbols, draw
   * paylines on, then (after the all-wins beat) cycle the lines one at a time
   * with their amount plates until the next spin.
   */
  highlightWins(wins: Win[], betPerLine = 0): void {
    this.clearWinShow();
    if (wins.length === 0) return;
    const cur = get(currency);
    const loc = get(localeTag);
    const prepared: PreparedWin[] = wins.map((win) => {
      const color = parseInt(getSymbolColor(win.symbol).replace('#', ''), 16);
      const label = betPerLine > 0 ? formatCurrency(win.amount * betPerLine, cur, loc) : '';
      if ('line' in win) {
        const line = paylines[win.line] ?? [];
        const cells = Array.from({ length: Math.min(win.count, line.length) }, (_, reel) => ({
          reel,
          row: line[reel],
        }));
        // Extend the stroke to the board edges for a full neon tube.
        const points: number[] = [0, line[0] * CELL + CELL / 2];
        for (let reel = 0; reel < line.length; reel++)
          points.push(reel * REEL_WIDTH + CELL / 2, line[reel] * CELL + CELL / 2);
        points.push(BOARD_WIDTH, line[line.length - 1] * CELL + CELL / 2);
        return { cells, color, points, label, isCluster: false };
      }
      if ('cells' in win) return { cells: [...win.cells], color, points: null, label, isCluster: true };
      // Ways: every matching (or wild) cell on the first `count` reels.
      const cells: Array<{ reel: number; row: number }> = [];
      for (let reel = 0; reel < win.count && reel < this.board.length; reel++) {
        for (let row = 0; row < NUM_ROWS; row++) {
          const sym = this.board[reel]?.[row];
          if (sym === win.symbol || sym === wildSymbolId) cells.push({ reel, row });
        }
      }
      return { cells, color, points: null, label, isCluster: false };
    });
    this.winShow = { wins: prepared, t: 0, index: -1, since: 0 };
    this.applyWinView();
  }

  /** Set each cell's win/dim state for the current win view. */
  private applyWinView(): void {
    const show = this.winShow;
    if (!show) return;
    const active = show.index < 0 ? show.wins : [show.wins[show.index]];
    const lit = new Map<string, number>();
    for (const w of active) for (const c of w.cells) lit.set(`${c.reel}:${c.row}`, w.color);
    this.reels.forEach((reel, r) => {
      for (let row = 0; row < NUM_ROWS; row++) {
        const cell = reel.cells[row + 1];
        const color = lit.get(`${r}:${row}`);
        if (color !== undefined) {
          if (cell.state !== 'win') cell.popV += 3.2;
          cell.state = 'win';
          cell.under.tint = color;
        } else {
          cell.state = 'dim';
        }
      }
    });
    this.labelLayer.removeChildren().forEach((c) => c.destroy({ children: true }));
    // Amount plate: the single line being cycled (or the lone win).
    const labelled = show.index >= 0 ? show.wins[show.index] : show.wins.length === 1 ? show.wins[0] : null;
    if (labelled && labelled.label && labelled.cells.length) {
      const anchor = labelled.cells[Math.floor((labelled.cells.length - 1) / 2)];
      this.labelLayer.addChild(makeAmountPlate(labelled.label, labelled.color, anchor.reel, anchor.row));
    }
  }

  /** Redraw paylines for the current view (with draw-on progress). */
  private drawLines(progress: number, pulse: number): void {
    const show = this.winShow;
    this.lineOverlay.clear();
    if (!show) return;
    const active = show.index < 0 ? show.wins : [show.wins[show.index]];
    for (const w of active) {
      if (w.points) {
        const pts = partialPolyline(w.points, progress);
        if (pts.length >= 4) strokeNeon(this.lineOverlay, pts, w.color, 1 + pulse * 0.25);
      } else if (w.isCluster) {
        for (const { reel, row } of w.cells) {
          this.lineOverlay
            .roundRect(reel * REEL_WIDTH + 3, row * CELL + 3, CELL - 6, CELL - 6, 12)
            .stroke({ color: w.color, width: 4, alpha: 0.6 + 0.3 * pulse });
        }
      }
    }
  }

  /** Advance the win presentation (lines, cycling, travelling spark). */
  private updateWinShow(dt: number): void {
    const show = this.winShow;
    if (!show) {
      this.sparkSprite.visible = false;
      return;
    }
    show.t += dt;
    const viewT = show.t - show.since;
    // Cycle after the all-wins beat (only when there's more than one win).
    if (show.wins.length > 1) {
      const dur = show.index < 0 ? ALL_WINS_S : LINE_CYCLE_S;
      if (viewT >= dur) {
        show.index = (show.index + 1) % show.wins.length;
        show.since = show.t;
        this.applyWinView();
      }
    }
    const t = show.t - show.since;
    const progress = Math.min(1, t / LINE_DRAW_S);
    const pulse = this.reducedMotion ? 0.5 : 0.5 + 0.5 * Math.sin(show.t * Math.PI * 2.2);
    this.drawLines(easeOutCubic(progress), pulse);

    // A spark rides the (first) active payline.
    const active = show.index < 0 ? show.wins[0] : show.wins[show.index];
    if (active?.points && !this.reducedMotion) {
      const along = progress < 1 ? progress : ((t - LINE_DRAW_S) % 0.9) / 0.9;
      const [x, y] = pointAlong(active.points, along);
      this.sparkSprite.visible = true;
      this.sparkSprite.x = x;
      this.sparkSprite.y = y;
      this.sparkSprite.tint = 0xffffff;
      const s = CELL * (0.75 + 0.15 * Math.sin(show.t * 20));
      this.sparkSprite.width = s;
      this.sparkSprite.height = s;
      this.sparkSprite.alpha = 0.95;
    } else {
      this.sparkSprite.visible = false;
    }
  }

  /** End any win presentation and restore every cell to neutral. */
  private clearWinShow(): void {
    this.winShow = null;
    this.lineOverlay.clear();
    this.sparkSprite.visible = false;
    this.labelLayer.removeChildren().forEach((c) => c.destroy({ children: true }));
    for (const reel of this.reels) for (const cell of reel.cells) cell.state = 'none';
  }

  /** Clear win-line overlays, badges and FX (called when a new spin starts). */
  clearHighlights(): void {
    this.clearWinShow();
    for (const reel of this.reels) {
      for (const cell of reel.cells) {
        cell.badge.visible = false;
        cell.badgeT = 1;
      }
    }
  }

  /* --------------------------------- update -------------------------------- */

  /** Advance every animation. Driven by the stage ticker. */
  update(ticker: Ticker): void {
    const dt = Math.min(0.05, ticker.deltaMS / 1000);
    this.elapsed += ticker.deltaMS;
    let anyMoving = false;

    for (let r = 0; r < NUM_REELS; r++) {
      const reel = this.reels[r];
      if (reel.phase === 'idle') continue;
      anyMoving = true;
      reel.t += dt;
      this.stepReel(reel, r, dt);
      this.layoutReel(reel);
    }

    // Wild-expansion conversions as the beam reaches each row.
    if (this.expansions.length) {
      const due = this.expansions.filter((e) => this.elapsed >= e.at);
      this.expansions = this.expansions.filter((e) => this.elapsed < e.at);
      for (const e of due) {
        const cell = this.reels[e.reel].cells[e.row + 1];
        this.setCellSymbol(cell, wildSymbolId);
        cell.popV += 4;
        cell.flash = 1;
        this.spawnFlash(e.reel, e.row, 0x7df9ff);
      }
    }

    this.updateAnticipation(dt);
    this.updateCells(dt);
    this.updateWinShow(dt);
    this.updateFx(dt);
    this.updateIdleGlint(dt, anyMoving);

    if (!anyMoving && this.spinResolve && this.expansions.length === 0) {
      const resolve = this.spinResolve;
      this.spinResolve = null;
      bus.emit('reels:settled', {});
      resolve();
    }
  }

  /** One reel's motion state machine. */
  private stepReel(reel: ReelState, r: number, dt: number): void {
    const mode = this.turbo ? 'turbo' : 'normal';
    switch (reel.phase) {
      case 'start': {
        const t = reel.t - reel.startDelay;
        if (t < 0) return;
        const w = WINDUP[mode];
        if (t < w.t && !this.reducedMotion) {
          reel.offset = -w.px * Math.sin((Math.PI * t) / w.t);
          return;
        }
        reel.offset = Math.max(0, reel.offset);
        reel.phase = 'spin';
        reel.t = 0;
        return;
      }
      case 'spin':
      case 'land': {
        const ramp = Math.min(1, reel.t / ACCEL_S);
        reel.speed = reel.phase === 'land' ? reel.maxSpeed : reel.maxSpeed * (ramp * ramp);
        if (reel.phase === 'spin' && reel.pendingBoard && this.elapsed >= reel.stopAt && reel.t >= ACCEL_S) {
          this.beginLanding(reel);
        }
        reel.offset += reel.speed * dt;
        while (reel.offset >= CELL) {
          reel.offset -= CELL;
          // Rotate: bottom cell recycles to the top with the next symbol.
          const cell = reel.cells.pop()!;
          reel.cells.unshift(cell);
          const fed = reel.phase === 'land' ? reel.feed.shift() : undefined;
          const blurred = reel.speed > BLUR_SPEED && !this.reducedMotion;
          this.setCellSymbol(cell, fed ?? randomSpinSymbol(), blurred);
          if (reel.phase === 'land' && reel.feed.length === 0) {
            // The final symbols just slotted into the window.
            this.onTouchdown(reel, r, reel.speed);
            return;
          }
        }
        // Blur on/off as the reel crosses the threshold mid-cell.
        const blurred = reel.speed > BLUR_SPEED && !this.reducedMotion;
        for (const cell of reel.cells)
          if (cell.blurred !== blurred) this.setCellSymbol(cell, cell.symbolId, blurred);
        return;
      }
      case 'bounce': {
        // Damped spring toward offset 0 (sub-stepped for stability).
        const { omega, zeta } = SPRING;
        const steps = 4;
        const h = dt / steps;
        for (let i = 0; i < steps; i++) {
          const a = -omega * omega * reel.offset - 2 * zeta * omega * reel.v;
          reel.v += a * h;
          reel.offset += reel.v * h;
        }
        if (Math.abs(reel.offset) < 0.4 && Math.abs(reel.v) < 8) {
          reel.offset = 0;
          reel.v = 0;
          reel.phase = 'idle';
          reel.pendingBoard = null;
        }
        return;
      }
      default:
        return;
    }
  }

  /** Position cells from the scroll offset (+ a small stretch while blurred). */
  private layoutReel(reel: ReelState): void {
    reel.cells.forEach((cell, i) => {
      cell.container.y = (i - 1) * CELL + SYMBOL_GAP / 2 + reel.offset;
    });
  }

  /** Anticipation columns fade/pulse in for hanging reels. */
  private updateAnticipation(dt: number): void {
    this.reels.forEach((reel, r) => {
      const beam = this.antBeams[r];
      const target = reel.anticipating ? 1 : 0;
      const cur = beam.alpha;
      const next = cur + (target - cur) * Math.min(1, dt * 7);
      beam.alpha = next < 0.01 && target === 0 ? 0 : next;
      beam.visible = beam.alpha > 0;
      if (beam.visible) {
        const pulse = this.reducedMotion ? 1 : 0.8 + 0.2 * Math.sin(this.elapsed / 70);
        beam.alpha = next * pulse;
        beam.scale.x = (REEL_WIDTH * 1.5 * (0.9 + 0.1 * pulse)) / 64;
        // Embers streaming up the hanging reel.
        if (reel.anticipating && !this.reducedMotion && Math.random() < dt * 28) this.spawnEmber(r);
      }
    });
  }

  /** A rising ember along an anticipating reel. */
  private spawnEmber(r: number): void {
    const s = new Sprite(fxTexture('spark'));
    s.anchor.set(0.5);
    s.blendMode = 'add';
    s.tint = Math.random() < 0.5 ? 0xff45e0 : 0xffd166;
    const x0 = r * REEL_WIDTH + CELL / 2 + (Math.random() - 0.5) * REEL_WIDTH * 0.9;
    s.x = x0;
    s.y = BOARD_HEIGHT + 10;
    const size = 18 + Math.random() * 26;
    const vy = 380 + Math.random() * 420;
    this.fxLayer.addChild(s);
    this.fx.push({
      sprite: s,
      life: 0.9,
      max: 0.9,
      step: (f, p, d) => {
        s.y -= vy * d;
        s.x = x0 + Math.sin(f.life * 9) * 6;
        s.width = size * (1 - p * 0.5);
        s.height = size * (1 - p * 0.5);
        s.alpha = Math.min(1, (1 - p) * 1.4);
      },
    });
  }

  /** Per-cell springs, dimming, win pulse, bloom and badge animation. */
  private updateCells(dt: number): void {
    const time = this.elapsed / 1000;
    const teasing = this.scattersLanded >= 2 && this.reels.some((r) => r.phase !== 'idle');
    for (const reel of this.reels) {
      for (const cell of reel.cells) {
        // Scale pop spring.
        if (cell.pop !== 0 || cell.popV !== 0) {
          const k = 260;
          const c = 16;
          cell.popV += (-k * cell.pop - c * cell.popV) * dt;
          cell.pop += cell.popV * dt;
          if (Math.abs(cell.pop) < 0.001 && Math.abs(cell.popV) < 0.01) {
            cell.pop = 0;
            cell.popV = 0;
          }
        }
        const wantLit = cell.state === 'win' ? 1 : 0;
        const wantDim = cell.state === 'dim' ? 1 : 0;
        cell.lit += (wantLit - cell.lit) * Math.min(1, dt * 10);
        cell.dimmed += (wantDim - cell.dimmed) * Math.min(1, dt * 8);
        cell.flash = Math.max(0, cell.flash - dt * 2.6);

        const tease = teasing && cell.symbolId === scatterSymbolId ? 1 : 0;
        const breathe = this.reducedMotion ? 0 : Math.sin(time * Math.PI * 2.2);
        const scale =
          1 + cell.pop + cell.lit * (0.045 + 0.04 * breathe) + tease * 0.05 * (0.5 + 0.5 * breathe);
        cell.body.scale.set(scale);

        // Dim: darken and slightly shrink the non-winners.
        const d = cell.dimmed;
        const shade = Math.round(255 - d * 150);
        cell.tile.tint = (shade << 16) | (shade << 8) | Math.min(255, Math.round(shade + d * 20));
        cell.body.alpha = 1 - d * 0.25;

        const bloom = Math.max(cell.lit * (0.32 + 0.22 * breathe), cell.flash * 0.9, tease * 0.35);
        cell.bloom.visible = bloom > 0.01;
        cell.bloom.alpha = bloom;
        const glow = Math.max(cell.lit * (0.55 + 0.2 * breathe), cell.flash * 0.6, tease * 0.4);
        if (tease && cell.state !== 'win') cell.under.tint = 0xff45e0;
        cell.under.visible = glow > 0.01;
        cell.under.alpha = glow;

        // Badge pop-in (overshoot) + a gentle idle throb.
        if (cell.badge.visible) {
          if (cell.badgeT < 1) cell.badgeT = Math.min(1, cell.badgeT + dt / 0.38);
          const bs = this.reducedMotion ? 1 : easeOutBack(cell.badgeT) * (1 + 0.05 * Math.sin(time * 6));
          cell.badge.scale.set(Math.max(0, bs));
        }
      }
    }
  }

  /** Advance and retire one-shot FX sprites. */
  private updateFx(dt: number): void {
    for (let i = this.fx.length - 1; i >= 0; i--) {
      const f = this.fx[i];
      f.life -= dt;
      const p = Math.min(1, 1 - f.life / f.max);
      if (f.life <= 0) {
        f.sprite.destroy();
        this.fx.splice(i, 1);
        continue;
      }
      f.step(f, p, dt);
    }
  }

  /** Idle shimmer: an occasional glint on a premium symbol keeps the board alive. */
  private updateIdleGlint(dt: number, moving: boolean): void {
    if (moving || this.winShow || this.reducedMotion) return;
    this.idleGlintIn -= dt;
    if (this.idleGlintIn > 0) return;
    this.idleGlintIn = 2.2 + Math.random() * 2.5;
    const candidates: Array<{ r: number; row: number }> = [];
    this.reels.forEach((reel, r) => {
      for (let row = 0; row < NUM_ROWS; row++) {
        const id = reel.cells[row + 1].symbolId;
        const kind = getSymbol(id)?.kind;
        if (kind === 'wild' || kind === 'scatter' || kind === 'high') candidates.push({ r, row });
      }
    });
    const pick = candidates[Math.floor(Math.random() * candidates.length)];
    if (!pick) return;
    const cell = this.reels[pick.r].cells[pick.row + 1];
    cell.flash = 0.55;
    const s = new Sprite(fxTexture('spark'));
    s.anchor.set(0.5);
    s.blendMode = 'add';
    s.x = pick.r * REEL_WIDTH + CELL * (0.3 + Math.random() * 0.4);
    s.y = pick.row * CELL + CELL * (0.3 + Math.random() * 0.4);
    this.fxLayer.addChild(s);
    this.fx.push({
      sprite: s,
      life: 0.7,
      max: 0.7,
      step: (_f, p) => {
        const k = CELL * 0.9 * Math.sin(Math.PI * p);
        s.width = k;
        s.height = k;
        s.rotation = p * 1.2;
        s.alpha = Math.sin(Math.PI * p);
      },
    });
  }

  /** Resize/scale-to-fit hook (the stage positions this container). */
  layout(scale: number, x: number, y: number): void {
    this.view.scale.set(scale);
    this.view.x = x;
    this.view.y = y;
  }

  /** Tear down resources. */
  destroy(): void {
    for (const f of this.fx) f.sprite.destroy();
    this.fx.length = 0;
    for (const tex of [...this.textureCache.values(), ...this.blurCache.values()]) {
      // Trimmed views share their source with the asset registry's texture —
      // destroy the view only, never the shared source. Generated textures own
      // their source and are destroyed fully. Registry originals stay alive.
      if (this.trimmedViews.has(tex)) tex.destroy(false);
      else if (this.ownedTextures.has(tex)) tex.destroy(true);
    }
    this.textureCache.clear();
    this.blurCache.clear();
    this.trimmedViews.clear();
    this.ownedTextures.clear();
    this.view.destroy({ children: true });
  }
}

/* --------------------------------- helpers --------------------------------- */

/** Glyph label for a symbol id (short, readable on the tile). */
function labelFor(symbolId: string): string {
  if (symbolId === wildSymbolId) return 'W';
  if (symbolId === scatterSymbolId) return '★';
  return symbolId;
}

function countIn(col: string[] | undefined, id: string): number {
  return col ? col.filter((s) => s === id).length : 0;
}

function easeOutCubic(p: number): number {
  return 1 - Math.pow(1 - p, 3);
}

function easeOutBack(p: number): number {
  const c1 = 1.9;
  const c3 = c1 + 1;
  return 1 + c3 * Math.pow(p - 1, 3) + c1 * Math.pow(p - 1, 2);
}

/** Multiplier-wild badge: glowing magenta star seal with a gold "×N". */
function makeBadge(): { badge: Container; badgeText: Text } {
  const badge = new Container();
  const glow = new Sprite(fxTexture('glow'));
  glow.anchor.set(0.5);
  glow.width = 120;
  glow.height = 120;
  glow.tint = 0xff45e0;
  glow.blendMode = 'add';
  badge.addChild(glow);
  const seal = new Graphics();
  seal.star(0, 0, 12, 34, 28).fill({ color: 0xc2189f });
  seal.star(0, 0, 12, 34, 28).stroke({ color: 0xffd166, width: 3 });
  seal.circle(0, 0, 23).fill({ color: 0x2a0638 });
  seal.circle(0, 0, 23).stroke({ color: 0xff8af0, width: 2.5 });
  badge.addChild(seal);
  const badgeText = new Text({
    text: '×2',
    style: new TextStyle({
      fontFamily: 'Orbitron, Arial, sans-serif',
      fontSize: 21,
      fontWeight: '900',
      fill: 0xffe08a,
      stroke: { color: 0x3a0030, width: 3 },
      dropShadow: { color: 0xff45e0, blur: 6, distance: 0, alpha: 0.9 },
    }),
  });
  badgeText.anchor.set(0.5);
  badge.addChild(badgeText);
  return { badge, badgeText };
}

/** Win amount plate centred on a cell, tinted to the winning symbol. */
function makeAmountPlate(text: string, color: number, reel: number, row: number): Container {
  const plate = new Container();
  const label = new Text({
    text,
    style: new TextStyle({
      fontFamily: 'Orbitron, Arial, sans-serif',
      fontSize: 24,
      fontWeight: '900',
      fill: 0xffffff,
      stroke: { color: 0x05010f, width: 4 },
      dropShadow: { color, blur: 10, distance: 0, alpha: 1 },
    }),
  });
  label.anchor.set(0.5);
  const w = label.width + 30;
  const h = 40;
  const bg = new Graphics();
  bg.roundRect(-w / 2, -h / 2, w, h, h / 2).fill({ color: 0x07031a, alpha: 0.88 });
  bg.roundRect(-w / 2, -h / 2, w, h, h / 2).stroke({ color, width: 2.5, alpha: 0.95 });
  plate.addChild(bg);
  plate.addChild(label);
  plate.x = reel * REEL_WIDTH + CELL / 2;
  plate.y = row * CELL + CELL / 2 + (row === NUM_ROWS - 1 ? -CELL * 0.36 : CELL * 0.36);
  return plate;
}

/**
 * Neon-tube payline stroke: a wide soft halo, a saturated mid pass and a hot
 * near-white core, so lines read as lit tubes rather than flat strokes.
 */
function strokeNeon(g: Graphics, points: number[], color: number, intensity = 1): void {
  g.poly(points, false).stroke({ color, width: 22, alpha: 0.12 * intensity, cap: 'round', join: 'round' });
  g.poly(points, false).stroke({ color, width: 11, alpha: 0.5 * intensity, cap: 'round', join: 'round' });
  g.poly(points, false).stroke({ color: 0xffffff, width: 3.5, alpha: 0.95, cap: 'round', join: 'round' });
}

/** Total length of a flat [x,y,…] polyline. */
function polyLength(pts: number[]): number {
  let len = 0;
  for (let i = 2; i < pts.length; i += 2) len += Math.hypot(pts[i] - pts[i - 2], pts[i + 1] - pts[i - 1]);
  return len;
}

/** The first `p` (0..1) of a polyline, by length. */
function partialPolyline(pts: number[], p: number): number[] {
  if (p >= 1) return pts;
  const target = polyLength(pts) * Math.max(0, p);
  const out = [pts[0], pts[1]];
  let acc = 0;
  for (let i = 2; i < pts.length; i += 2) {
    const seg = Math.hypot(pts[i] - pts[i - 2], pts[i + 1] - pts[i - 1]);
    if (acc + seg >= target) {
      const k = seg > 0 ? (target - acc) / seg : 0;
      out.push(pts[i - 2] + (pts[i] - pts[i - 2]) * k, pts[i - 1] + (pts[i + 1] - pts[i - 1]) * k);
      return out;
    }
    acc += seg;
    out.push(pts[i], pts[i + 1]);
  }
  return out;
}

/** The point at fraction `p` along a polyline. */
function pointAlong(pts: number[], p: number): [number, number] {
  const part = partialPolyline(pts, p);
  return [part[part.length - 2], part[part.length - 1]];
}

/**
 * A view over `texture` cropped to its alpha bounding box (with a small halo
 * margin), sharing the same GPU source. Returns the original texture when the
 * pixels can't be read (no DOM canvas, cross-origin) or the trim would be a
 * no-op — the caller falls back to the untrimmed plate either way.
 */
function trimTexture(texture: Texture): Texture {
  try {
    if (typeof document === 'undefined') return texture;
    const source = texture.source.resource as CanvasImageSource | null | undefined;
    if (!source) return texture;
    const w = texture.source.pixelWidth;
    const h = texture.source.pixelHeight;
    if (!w || !h) return texture;
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return texture;
    ctx.drawImage(source, 0, 0);
    const data = ctx.getImageData(0, 0, w, h).data;
    let minX = w;
    let minY = h;
    let maxX = -1;
    let maxY = -1;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        if (data[(y * w + x) * 4 + 3] > 12) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    if (maxX < 0) return texture; // fully transparent — keep the plate as-is
    const pad = Math.round(Math.min(w, h) * 0.02); // keep a soft-glow margin
    minX = Math.max(0, minX - pad);
    minY = Math.max(0, minY - pad);
    maxX = Math.min(w - 1, maxX + pad);
    maxY = Math.min(h - 1, maxY + pad);
    const cw = maxX - minX + 1;
    const ch = maxY - minY + 1;
    if (cw >= w - 2 && ch >= h - 2) return texture; // nothing worth trimming
    return new Texture({ source: texture.source, frame: new Rectangle(minX, minY, cw, ch) });
  } catch {
    return texture;
  }
}

/** A random symbol used only for the spinning blur fill. */
function randomSpinSymbol(): string {
  const pool = ['L1', 'L2', 'L3', 'L4', 'L5', 'H1', 'H2', 'H3', 'H4', 'W', 'S'];
  return pool[Math.floor(Math.random() * pool.length)];
}
