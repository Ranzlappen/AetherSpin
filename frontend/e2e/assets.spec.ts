import { test, expect } from '@playwright/test';

/**
 * Asset-pipeline check: the final art must actually load and decode in a real
 * browser. Unit tests cover the loader logic with a fake loader (jsdom can't
 * decode images), so this is the only place that proves the committed
 * `public/symbols/*.webp` tiles plus the scene plates (`bg:main`, `ui:frame`)
 * become textures.
 *
 * The loader emits one `[assets] ready: <loaded>/<total> loaded` marker at boot
 * and a `[assets] failed to load ...` warning per failure; we assert every
 * declared asset loaded and none failed.
 */
test('asset pipeline: every declared texture loads in the browser', async ({ page }) => {
  test.slow(); // boot + decoding 14 textures under the software renderer

  const logs: string[] = [];
  page.on('console', (msg) => logs.push(msg.text()));

  await page.goto('/');
  // Mock-RGS boot finished → Stage.init (and its preload phase) has run.
  await expect(page.getByText(/mock RGS/i)).toBeVisible({ timeout: 30_000 });

  // The readiness marker reports all declared assets loaded (loaded === total).
  await expect
    .poll(() => logs.find((m) => m.includes('[assets] ready:')) ?? '', { timeout: 30_000 })
    .toMatch(/\[assets\] ready: 15\/15 loaded/);

  // No asset failed to fetch/decode in Chromium.
  expect(logs.filter((m) => m.includes('[assets] failed to load'))).toEqual([]);
});

/**
 * Audio delivery check. Playback needs a real audio device + a user gesture
 * (autoplay policy), which CI lacks — but we can still prove every cue and
 * music loop actually ships, in both formats, at the URLs `sound.ts` requests.
 */
const CLIPS = [
  'spin',
  'spinLoop',
  'reelStop',
  'scatterLand',
  'anticipation',
  'scatter',
  'win',
  'winMedium',
  'bigWin',
  'coinTick',
  'countEnd',
  'tierUp',
  'freeSpinStart',
  'freeSpinEnd',
  'ladderStep',
  'expandWild',
  'multiplierWild',
  'winCap',
  'buttonClick',
].map((n) => `audio/${n}`);
const LOOPS = ['audio/music/base-loop', 'audio/music/freespins-loop'];
test('asset pipeline: every audio cue and music loop is served (webm + mp3)', async ({ page }) => {
  for (const path of [...CLIPS, ...LOOPS]) {
    const webm = await page.request.get(`/${path}.webm`);
    expect(webm.status(), `GET /${path}.webm`).toBe(200);
    // EBML magic — a real WebM container, not an HTML fallback page.
    expect((await webm.body()).subarray(0, 4).toString('hex')).toBe('1a45dfa3');
    const mp3 = await page.request.get(`/${path}.mp3`);
    expect(mp3.status(), `GET /${path}.mp3`).toBe(200);
    const head = (await mp3.body()).subarray(0, 3);
    // ID3 tag or a raw MPEG frame sync.
    expect(head.toString('latin1') === 'ID3' || (head[0] === 0xff && (head[1] & 0xe0) === 0xe0)).toBe(true);
  }
});
