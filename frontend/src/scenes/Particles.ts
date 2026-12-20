/**
 * Win-celebration particles: additive, textured sparks in the game's neon
 * palette. Three emitters share one pooled set of sprites:
 *
 * - `burst`    — a radial explosion of sparks with drag and gravity (wins).
 * - `fountain` — a sustained upward geyser of gold shards and embers from the
 *                bottom of the board (big-win celebrations), timed to the
 *                overlay.
 * - `streaks`  — fast comet streaks oriented along their velocity, for extra
 *                energy on the largest tiers.
 *
 * Pooled (no per-frame allocation). Pixi-only.
 */
import { Container, Sprite, type Ticker } from 'pixi.js';
import { fxTexture } from './fxTextures';

interface Particle {
  view: Sprite;
  vx: number;
  vy: number;
  life: number;
  maxLife: number;
  spin: number;
  size: number;
  drag: number;
  gravity: number;
  /** Orient along velocity (streaks) instead of spinning. */
  orient: boolean;
  flicker: number;
  active: boolean;
}

/** Spark tints: cyan / magenta / gold / violet / white-hot. */
const PALETTE = [0x7df9ff, 0xff45e0, 0xffd166, 0xb388ff, 0xffffff];
const GOLD = [0xffd166, 0xffb300, 0xffe9a8, 0xff9a3c];

/** Active sustained emitter. */
interface Emitter {
  x: number;
  y: number;
  width: number;
  rate: number;
  remaining: number;
  power: number;
  carry: number;
}

/** A pooled particle system for win celebrations. */
export class Particles {
  /** Container to add to the stage (above the reels). */
  readonly view = new Container();
  private readonly pool: Particle[] = [];
  private readonly emitters: Emitter[] = [];

  constructor(capacity = 420) {
    const spark = fxTexture('spark');
    for (let i = 0; i < capacity; i++) {
      const s = new Sprite(spark);
      s.anchor.set(0.5);
      s.blendMode = 'add';
      s.visible = false;
      this.view.addChild(s);
      this.pool.push({
        view: s,
        vx: 0,
        vy: 0,
        life: 0,
        maxLife: 0,
        spin: 0,
        size: 0,
        drag: 0,
        gravity: 0,
        orient: false,
        flicker: 0,
        active: false,
      });
    }
  }

  /** Grab a free particle (or null when the pool is exhausted). */
  private take(): Particle | null {
    for (const p of this.pool) if (!p.active) return p;
    return null;
  }

  private spawn(
    x: number,
    y: number,
    vx: number,
    vy: number,
    o: {
      life: number;
      size: number;
      tint: number;
      drag?: number;
      gravity?: number;
      orient?: boolean;
      tex?: 'spark' | 'streak' | 'glow';
    }
  ): void {
    const p = this.take();
    if (!p) return;
    p.view.texture = fxTexture(o.tex ?? 'spark');
    p.view.x = x;
    p.view.y = y;
    p.vx = vx;
    p.vy = vy;
    p.maxLife = o.life;
    p.life = o.life;
    p.size = o.size;
    p.drag = o.drag ?? 1.2;
    p.gravity = o.gravity ?? 420;
    p.orient = o.orient ?? false;
    p.spin = (Math.random() - 0.5) * 8;
    p.flicker = Math.random() * 10;
    p.view.tint = o.tint;
    p.view.rotation = 0;
    p.view.alpha = 1;
    p.view.width = o.size;
    p.view.height = o.orient ? o.size * 3.2 : o.size;
    p.view.visible = true;
    p.active = true;
  }

  /**
   * Emit a radial burst of sparks at a point.
   * @param count Number of particles (clamped to free pool slots).
   * @param power Initial speed scalar.
   */
  burst(x: number, y: number, count = 60, power = 1): void {
    for (let i = 0; i < count; i++) {
      const angle = Math.random() * Math.PI * 2;
      const speed = (160 + Math.random() * 420) * power;
      // Seed each spark on a small ring rather than the exact centre: dozens of
      // additive sprites stacked on one point saturate into a white blob.
      const r0 = 18 + Math.random() * 46 * Math.min(1.6, power);
      const sx = x + Math.cos(angle) * r0;
      const sy = y + Math.sin(angle) * r0;
      this.spawn(sx, sy, Math.cos(angle) * speed, Math.sin(angle) * speed - 140 * power, {
        life: 0.7 + Math.random() * 0.9,
        size: (14 + Math.random() * 30) * Math.min(1.6, 0.7 + power * 0.3),
        tint: PALETTE[Math.floor(Math.random() * PALETTE.length)],
        drag: 1.6,
        gravity: 380,
      });
    }
    // A soft central flash sells the "detonation".
    this.spawn(x, y, 0, 0, {
      life: 0.3,
      size: 150 * Math.min(1.6, power),
      tint: 0xffe6fb,
      drag: 0,
      gravity: 0,
      tex: 'glow',
    });
  }

  /** Fast comet streaks radiating from a point (big tiers). */
  streaks(x: number, y: number, count = 24, power = 1): void {
    for (let i = 0; i < count; i++) {
      const angle = Math.random() * Math.PI * 2;
      const speed = (700 + Math.random() * 700) * power;
      this.spawn(x, y, Math.cos(angle) * speed, Math.sin(angle) * speed, {
        life: 0.45 + Math.random() * 0.35,
        size: 10 + Math.random() * 10,
        tint: Math.random() < 0.5 ? 0xffffff : 0x7df9ff,
        drag: 2.4,
        gravity: 0,
        orient: true,
        tex: 'streak',
      });
    }
  }

  /**
   * Start a sustained gold fountain across `width` px centred on `x`, erupting
   * upward from `y` for `seconds`.
   */
  fountain(x: number, y: number, width: number, seconds: number, power = 1): void {
    this.emitters.push({ x, y, width, rate: 90 * power, remaining: seconds, power, carry: 0 });
  }

  /** Stop every sustained emitter (sparks already in flight finish). */
  stopFountains(): void {
    this.emitters.length = 0;
  }

  /** Advance emitters and particles. Driven by the stage ticker. */
  update(ticker: Ticker): void {
    const dt = Math.min(0.05, ticker.deltaMS / 1000);

    for (let i = this.emitters.length - 1; i >= 0; i--) {
      const e = this.emitters[i];
      e.remaining -= dt;
      if (e.remaining <= 0) {
        this.emitters.splice(i, 1);
        continue;
      }
      e.carry += e.rate * dt;
      while (e.carry >= 1) {
        e.carry -= 1;
        const sx = e.x + (Math.random() - 0.5) * e.width;
        const spread = (Math.random() - 0.5) * 260;
        const up = -(620 + Math.random() * 520) * Math.min(1.5, 0.75 + e.power * 0.25);
        const shard = Math.random() < 0.7;
        this.spawn(sx, e.y, spread, up, {
          life: 1.3 + Math.random() * 0.8,
          size: shard ? 16 + Math.random() * 22 : 8 + Math.random() * 10,
          tint: shard
            ? GOLD[Math.floor(Math.random() * GOLD.length)]
            : PALETTE[Math.floor(Math.random() * PALETTE.length)],
          drag: 0.5,
          gravity: 900,
        });
      }
    }

    for (const p of this.pool) {
      if (!p.active) continue;
      p.life -= dt;
      if (p.life <= 0) {
        p.active = false;
        p.view.visible = false;
        continue;
      }
      const damp = Math.exp(-p.drag * dt);
      p.vx *= damp;
      p.vy = p.vy * damp + p.gravity * dt;
      p.view.x += p.vx * dt;
      p.view.y += p.vy * dt;
      const k = p.life / p.maxLife;
      if (p.orient) {
        p.view.rotation = Math.atan2(p.vy, p.vx) - Math.PI / 2;
      } else {
        p.view.rotation += p.spin * dt;
      }
      // Fade out over the last 40% with a little twinkle.
      p.flicker += dt * 30;
      const tw = 0.8 + 0.2 * Math.sin(p.flicker);
      p.view.alpha = Math.min(1, k / 0.4) * tw;
      const grow = p.drag === 0 && p.gravity === 0 && !p.orient ? 1 + (1 - k) * 0.6 : 1;
      p.view.width = p.size * grow;
      p.view.height = (p.orient ? p.size * 3.2 : p.size) * grow;
    }
  }

  /** Tear down resources. */
  destroy(): void {
    this.emitters.length = 0;
    this.view.destroy({ children: true });
  }
}
