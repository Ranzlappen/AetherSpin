# Asset specification — art & audio

Everything a designer needs to deliver or replace assets. The pipeline is live
(`config/assets.ts` + `core/assetLoader.ts` for textures, `core/sound.ts` for
audio), so most of this is a **drop-in file swap** — no code changes for
anything marked _wired_.

> **Status:** final ART and final SFX are integrated — symbols (WebP),
> background plate (`bg/nebula.webp`), reel frame (`ui/reel-frame.webp`), logo
> (`brand/novaforged-logo.webp`), big-win burst (`fx/win-plate.webp`),
> free-spins card (`fx/freespins-card.webp`), win-line glow
> (`fx/line-glow.webp`), app icons (`icon-192/512.png`), and the 7 SFX (§2).
> Still open: optional music loops (§3).

## How assets plug in (read first)

- **Where files live:** bundle-served assets go under `frontend/public/…` and
  ship at the site root (`/symbols/…`, `/audio/…`). For CDN delivery instead,
  set `VITE_ASSET_BASE` (+ `VITE_ASSET_VERSION` for cache-busting) and host the
  same paths there — the code resolves both via `assetUrl()`.
- **Stable keys:** the renderer asks for art by key (`symbol:<id>`) and audio by
  name (`spin`, `win`, …). Keep the **keys/filenames** and a swap needs no code.
- **Graceful fallback:** any symbol with no texture renders the procedural tile;
  any sound with no clip silently no-ops. You can deliver assets incrementally.
- **Guards (CI):** `assets.test.ts` and `sound.test.ts` fail the build if a
  declared asset is missing under `public/`; `e2e/assets.spec.ts` asserts every
  symbol texture loads and every audio clip is served. So a typo or missing file
  is caught automatically.
- **Shared vs per-game:** all three games (NovaForge · lines, Cosmic Ways ·
  ways, Stellar Clusters · cluster) currently **share one symbol set** (same
  ids, same neon-cosmic theme). The per-game theming seam is already built — see
  _Per-game art_ below to give each title its own look (drop-in, no code change).
- **Design resolution:** the scene is laid out against **1280×800**; a symbol
  tile renders at **132×132 px** on a 5×3 grid (8 px gap → board **700×420**).
  Render resolution is capped at 2×, so author raster art at 2× for crispness.
- **Formats:** not SVG-only. Textures load via Pixi `Assets.load` (parser by
  extension): **SVG, WebP, PNG, AVIF, JPG**, and GPU-compressed **KTX2/Basis**.
  SVG for symbols/logos/icons; WebP for raster plates/FX; PNG for lossless alpha.

---

## 1. Symbols — DELIVERED (final art, 512² WebP)

11 tiles, one per symbol id, shipped in `frontend/public/symbols/<id>.webp`.
To revise one, replace the file; keep the name. (The procedural fallback and
`scripts/gen-placeholder-art.mjs` remain for scaffolded new games.)

| Key (manifest) | File                     | Depicts (name) | Accent  | Kind    | Notes                                                  |
| -------------- | ------------------------ | -------------- | ------- | ------- | ------------------------------------------------------ |
| `symbol:W`     | `public/symbols/W.webp`  | Aether Crystal | #7df9ff | wild    | Substitutes for all pays; reads as premium/iconic.     |
| `symbol:S`     | `public/symbols/S.webp`  | Nova Sigil     | #ff45e0 | scatter | Triggers free spins; should pop against any reel cell. |
| `symbol:H1`    | `public/symbols/H1.webp` | Nova Core      | #ffd166 | high    | Top high-pay.                                          |
| `symbol:H2`    | `public/symbols/H2.webp` | Starforge      | #ff7b54 | high    |                                                        |
| `symbol:H3`    | `public/symbols/H3.webp` | Pulsar         | #b388ff | high    |                                                        |
| `symbol:H4`    | `public/symbols/H4.webp` | Comet          | #4dd0e1 | high    |                                                        |
| `symbol:L1`    | `public/symbols/L1.webp` | Cyan Shard     | #26c6da | low     | Low-pays read as gem/rune; keep them visually quieter. |
| `symbol:L2`    | `public/symbols/L2.webp` | Violet Shard   | #7e57c2 | low     |                                                        |
| `symbol:L3`    | `public/symbols/L3.webp` | Amber Shard    | #ffb300 | low     |                                                        |
| `symbol:L4`    | `public/symbols/L4.webp` | Rose Shard     | #ec407a | low     |                                                        |
| `symbol:L5`    | `public/symbols/L5.webp` | Lime Shard     | #9ccc65 | low     |                                                        |

**Per-symbol spec**

- **Format:** SVG (preferred — resolution-independent) _or_ WebP/PNG at **512×512**
  (≥ 264×264 minimum for 2× of the 132 px tile).
- **Canvas:** square, transparent or self-contained tile; art should sit within a
  ~10% safe margin (the board adds its own cell spacing of 8 px).
- **Readability:** distinct silhouette per symbol at 132 px; highs visually richer
  than lows; wild and scatter the most distinctive (players track them).
- **Theme:** neon-cosmic — luminous edges/glow on dark, using each symbol's accent
  color as the dominant hue so wins read at a glance.

> The procedural glyph letter is auto-hidden once a symbol texture loads, so your
> art is the whole tile — no letter overlay to design around.

### Per-game art (wired — drop-in, no code change)

The per-game theming seam is built: `config/assets.ts` resolves each symbol via
`symbolAssetPath(id, game)`, which prefers a per-game override and otherwise falls
back to the shared set (the renderer still asks for the same `symbol:<id>` key).
To give a title its own symbols:

1. Drop files under `frontend/public/games/<game>/symbols/<id>.{svg|webp|png}`
   (same ids, same size/format targets as §1).
2. Add the entries to `THEMED_SYMBOL_SETS` in `config/assets.ts`, e.g.
   `cosmicways: { H1: 'games/cosmicways/symbols/H1.svg', … }`.

Any id you don't override keeps the shared placeholder, so theming is incremental.
Themes to target: **NovaForge** neon-cosmic (lines), **Cosmic Ways**
ways-cosmic (brighter/expansive), **Stellar Clusters** cluster-cosmic
(gem/constellation).

---

## 2. Audio — DELIVERED (designed SFX + music)

19 SFX cues and 2 music loops ship in `frontend/public/audio/` as **WebM/Vorbis +
MP3 fallback** (`<name>.webm` / `<name>.mp3`; loops under `audio/music/`). They
are synthesized, mixed and mastered offline by `scripts/gen-audio.mjs`
(deterministic, `node scripts/gen-audio.mjs [names…]`, needs `ffmpeg`). Cue
names and the per-cue mix live in `src/core/sound.ts`; which game event plays
which cue is decided by `src/core/audioDirector.ts`. A sound designer's final
files are a pure drop-in: keep the names, ship both formats.

| Cue                                | Plays when…                                                                           |
| ---------------------------------- | ------------------------------------------------------------------------------------- |
| `spin` / `spinLoop`                | spin pressed / seamless bed while reels turn (stopped on last landing)                |
| `reelStop`                         | each reel lands (pitch + pan step per reel)                                           |
| `scatterLand` / `anticipation`     | a scatter lands (rising pitch) / near-miss riser on the pending reel                  |
| `scatter` / `freeSpinStart`        | free spins triggered / bonus intro                                                    |
| `freeSpinEnd` / `ladderStep`       | bonus summary / multiplier-ladder step                                                |
| `expandWild` / `multiplierWild`    | expanding wild beam / multiplier badge ignites                                        |
| `win` / `winMedium` / `bigWin`     | small, medium and big tier wins                                                       |
| `tierUp` / `coinTick` / `countEnd` | celebration tier escalation / rollup ticks / rollup lands                             |
| `winCap` / `buttonClick`           | max win reached / UI button                                                           |
| music `base` / `freespins`         | 88 BPM ambient loop / 124 BPM driving bonus loop (cross-faded, ducked under fanfares) |

**Audio spec**

- **Format:** `webm` (Vorbis or Opus) **+** `mp3` fallback for every cue — Howler
  picks the first the browser can play; `e2e/assets.spec.ts` checks both are served.
- **Loudness:** RMS-normalized per cue, peaks ≤ −0.7 dBFS after encoding, no
  DC/clipping; music sits under SFX (`MUSIC_VOLUME`) and is ducked for fanfares.
- **Mono** for tactile cues (`reelStop`, `coinTick`, `buttonClick`, `spinLoop`),
  stereo for everything with space. Loops are sample-seamless.
- Sounds with no file simply don't play; Howler itself is loaded on demand so it
  never weighs on the boot bundle.

---

## 3. Additional plates & FX — delivered items marked, the rest optional

Rows marked **DELIVERED, wired** shipped with the final art drop and are live in
the client (each with a fallback, so a missing file never breaks the game). The
remaining rows are optional polish; each needs a small, well-scoped hook when
its art exists.

Sizes give **on-screen (design px) → deliver @2× (optimal)**; SVG = any size.

| Asset                         | Suggested file(s)                                            | Format                       | On-screen → deliver @2× (optimal)       | Where it lands                                                                                                                               |
| ----------------------------- | ------------------------------------------------------------ | ---------------------------- | --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| **Background plate**          | `public/bg/<theme>.webp` (+ optional layers)                 | WebP                         | 1280×800 → **2560×1600**                | Replaces the procedural nebula in `scenes/Background.ts`. One per theme; still or parallax.                                                  |
| **Board frame / housing**     | `public/ui/reel-frame.webp` (9-slice ok)                     | WebP/PNG, transparent        | ~760×480 → **~1520×960** (or 9-slice)   | The decorative frame around the 5×3 board (`ReelEngine` draws a plain neon frame today).                                                     |
| **Game logo / wordmark**      | `public/brand/<game>-logo.webp`                              | WebP/PNG/SVG, transparent    | ~600 w → **~1200 w** (SVG any)          | For the loading screen and/or header; one per title.                                                                                         |
| **Loading screen**            | `public/brand/loading-bg.webp`                               | WebP                         | 1280×800 → **2560×1600**                | Shown during boot (currently a CSS color + spinner).                                                                                         |
| **Win-line / shape overlays** | `public/fx/line-glow.webp`, `public/fx/cluster-glow.webp`    | WebP, transparent            | ~256×256 → **~512×512**                 | Highlight art for paylines (NovaForge), ways, and cluster blobs (today glow strokes).                                                        |
| **Big-win celebration**       | `public/fx/burst.webp` (+ sprite sheet)                      | WebP/PNG or sprite atlas     | frames ~256² → **512²** (sheet ≤ 2048²) | Coin/star burst for big/mega/wincap tiers (today a procedural burst in `scenes/Particles.ts`).                                               |
| **Win-tier overlay plates**   | `public/fx/win-<tier>.webp` (optional per-tier variants)     | WebP/PNG, transparent        | ~640×360 → **~1280×720**                | One shared burst (`fx/win-plate.webp`) is wired for all tiers; the `data-tier` hook on `WinCelebration.svelte` allows per-tier plates later. |
| **Free-spins intro card**     | `public/fx/freespins-card.webp`                              | WebP, transparent            | 1280×800 → **2560×1600**                | Full-screen "Free Spins!" splash when the feature triggers.                                                                                  |
| **Symbol win animations**     | `public/symbols/anim/<id>.json` (+ atlas)                    | Spine/Lottie or sprite sheet | 132² → author **512²** (2×)             | Optional per-symbol win animation; needs an animation runtime hook.                                                                          |
| **UI button skins**           | `public/ui/btn-spin.webp`, `btn-buybonus.webp`, …            | WebP/PNG, transparent        | ~128² → **~256²** per state             | The HUD is DOM/CSS today; skinning buttons needs CSS background swaps (no engine change).                                                    |
| **App icon / favicon**        | `public/favicon.svg`, `public/icon-192.png`, `icon-512.png`  | SVG + PNG                    | n/a → **192²** + **512²** (SVG any)     | Replaces the placeholder `favicon.svg`; PNGs for PWA/home-screen.                                                                            |
| **Ambient music**             | `public/audio/music/base-loop.webm`, `freespins-loop.webm`   | webm+mp3, seamless loop      | n/a (streamed)                          | Background music for base and free-spin modes; needs a small loop manager in `sound.ts`.                                                     |
| **Extra SFX**                 | `public/audio/anticipation.*`, `coinTick.*`, `scatterLand.*` | webm+mp3                     | n/a                                     | Anticipation riser (near-miss scatter), win-count ticking, per-scatter land — new triggers.                                                  |

---

## 4. Delivery checklist

- **Color:** sRGB; design for a **dark** stage (background is near-black `#05010f`).
- **Transparency:** symbols/overlays/frames on transparent backgrounds (PNG/WebP
  alpha or SVG).
- **Resolution:** author at 2× the on-screen size; symbols ideally vector (SVG).
- **Naming:** exactly match the keys/filenames in §1–§2 for a zero-code swap;
  for additions in §3 we'll confirm the final names when we wire them.
- **Weight:** symbols + UI load at boot — keep each symbol ≲ 60 KB (WebP) and the
  background ≲ 400 KB; music can stream. There's a bundle-size budget in CI.
- **Audio:** provide `webm` + `mp3` for each clip if possible; consistent loudness;
  no clipping; trimmed silence.

## 5. How to drop assets in

1. Replace the file(s) under `frontend/public/…` (same path/name as §1–§2).
2. Run `pnpm --filter @aetherspin/frontend test` — the missing-asset guards and
   key checks confirm everything resolves.
3. `pnpm --filter @aetherspin/frontend build && pnpm --filter @aetherspin/frontend preview`
   to see them in the running game; the `e2e/assets.spec.ts` check verifies they
   load/serve in CI.
4. For anything in §3, tell us which and we'll add the (small) code hook in the
   same PR as the art.
