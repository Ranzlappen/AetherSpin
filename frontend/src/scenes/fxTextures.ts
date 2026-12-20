/**
 * Procedural FX textures shared by the scenes: soft radial glows, hot spark
 * cores, shockwave rings and vertical light beams. Drawn once with Canvas 2D
 * (true gradients — far softer than stacked Graphics fills) and cached for the
 * session. Every sprite that uses them is tinted, so all are authored white.
 */
import { Texture } from 'pixi.js';

export type FxTextureName = 'glow' | 'spark' | 'ring' | 'beam' | 'streak';

const cache = new Map<FxTextureName, Texture>();

function canvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] | null {
  if (typeof document === 'undefined') return null;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d');
  return ctx ? [c, ctx] : null;
}

function draw(name: FxTextureName): Texture {
  const size = 128;
  const made = name === 'beam' ? canvas(64, 256) : name === 'streak' ? canvas(32, 128) : canvas(size, size);
  if (!made) return Texture.WHITE;
  const [c, ctx] = made;
  const r = size / 2;
  switch (name) {
    case 'glow': {
      const g = ctx.createRadialGradient(r, r, 0, r, r, r);
      g.addColorStop(0, 'rgba(255,255,255,1)');
      g.addColorStop(0.18, 'rgba(255,255,255,0.55)');
      g.addColorStop(0.45, 'rgba(255,255,255,0.16)');
      g.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, size, size);
      break;
    }
    case 'spark': {
      const g = ctx.createRadialGradient(r, r, 0, r, r, r);
      g.addColorStop(0, 'rgba(255,255,255,1)');
      g.addColorStop(0.08, 'rgba(255,255,255,0.95)');
      g.addColorStop(0.22, 'rgba(255,255,255,0.3)');
      g.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, size, size);
      // Four-point lens flare.
      ctx.globalCompositeOperation = 'lighter';
      for (const [w, h] of [
        [size, 3],
        [3, size],
      ]) {
        const lg = ctx.createLinearGradient(r - w / 2, r - h / 2, r + w / 2, r + h / 2);
        lg.addColorStop(0, 'rgba(255,255,255,0)');
        lg.addColorStop(0.5, 'rgba(255,255,255,0.8)');
        lg.addColorStop(1, 'rgba(255,255,255,0)');
        ctx.fillStyle = lg;
        ctx.fillRect(r - w / 2, r - h / 2, w, h);
      }
      break;
    }
    case 'ring': {
      const g = ctx.createRadialGradient(r, r, r * 0.62, r, r, r);
      g.addColorStop(0, 'rgba(255,255,255,0)');
      g.addColorStop(0.55, 'rgba(255,255,255,1)');
      g.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, size, size);
      break;
    }
    case 'beam': {
      // Vertical light column: bright core fading to the sides and ends.
      const gx = ctx.createLinearGradient(0, 0, 64, 0);
      gx.addColorStop(0, 'rgba(255,255,255,0)');
      gx.addColorStop(0.35, 'rgba(255,255,255,0.45)');
      gx.addColorStop(0.5, 'rgba(255,255,255,1)');
      gx.addColorStop(0.65, 'rgba(255,255,255,0.45)');
      gx.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = gx;
      ctx.fillRect(0, 0, 64, 256);
      ctx.globalCompositeOperation = 'destination-in';
      const gy = ctx.createLinearGradient(0, 0, 0, 256);
      gy.addColorStop(0, 'rgba(0,0,0,0)');
      gy.addColorStop(0.15, 'rgba(0,0,0,1)');
      gy.addColorStop(0.85, 'rgba(0,0,0,1)');
      gy.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = gy;
      ctx.fillRect(0, 0, 64, 256);
      break;
    }
    case 'streak': {
      // Ember/comet streak: hot head at the top, fading tail.
      const gy = ctx.createLinearGradient(0, 0, 0, 128);
      gy.addColorStop(0, 'rgba(255,255,255,1)');
      gy.addColorStop(0.2, 'rgba(255,255,255,0.6)');
      gy.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = gy;
      ctx.beginPath();
      ctx.moveTo(16, 0);
      ctx.quadraticCurveTo(32, 12, 18, 128);
      ctx.lineTo(14, 128);
      ctx.quadraticCurveTo(0, 12, 16, 0);
      ctx.fill();
      break;
    }
  }
  return Texture.from(c);
}

/** A cached white FX texture (tint it per use). */
export function fxTexture(name: FxTextureName): Texture {
  let tex = cache.get(name);
  if (!tex) {
    tex = draw(name);
    cache.set(name, tex);
  }
  return tex;
}

/** Destroy every cached FX texture (stage teardown). */
export function destroyFxTextures(): void {
  for (const tex of cache.values()) if (tex !== Texture.WHITE) tex.destroy(true);
  cache.clear();
}
