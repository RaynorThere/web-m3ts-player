import { test, expect, type Page } from '@playwright/test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';

const ROOT = join(import.meta.dirname, '..', '..');
const FIXTURE = join(ROOT, 'test', 'fixtures', 'synthetic.m2ts');
const FIXTURE_AAC = join(ROOT, 'test', 'fixtures', 'synthetic [240p].m2ts');
const SAMPLE = join(ROOT, 'samples', 'EP1.m2ts');

test.beforeAll(() => {
  if (!existsSync(FIXTURE) || !existsSync(FIXTURE_AAC)) execFileSync('node', [join(ROOT, 'tools', 'make-fixtures.mjs')], { stdio: 'inherit' });
});

/** Sends a key with an explicit keyCode (needed for TV remote codes such as 405). */
async function press(page: Page, keyCode: number): Promise<void> {
  await page.evaluate((code) => {
    const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true });
    Object.defineProperty(e, 'keyCode', { get: () => code });
    document.dispatchEvent(e);
  }, keyCode);
}

const KEY = { left: 37, up: 38, right: 39, down: 40, ok: 13, back: 461, red: 403, yellow: 405, green: 404 };

const SRC_ORIGINAL = `src=${encodeURIComponent('/fixtures/synthetic.m2ts')}`;
const SRC_240P = `src=${encodeURIComponent('/fixtures/synthetic [240p].m2ts')}`;

/** Buffered ranges per SourceBuffer, as the engine reports them. */
async function bufferInfo(page: Page): Promise<string> {
  return page.evaluate(() => (window as unknown as { __player: { engine: { bufferInfo(): string } } }).__player.engine.bufferInfo());
}

async function videoState(page: Page) {
  return page.evaluate(() => {
    const v = document.querySelector('video')!;
    return { t: v.currentTime, paused: v.paused, error: v.error?.message ?? null, rs: v.readyState };
  });
}

async function waitForTime(page: Page, min: number, timeout = 30_000): Promise<void> {
  await expect.poll(async () => (await videoState(page)).t, { timeout }).toBeGreaterThan(min);
}

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => {
    if (m.type() === 'error' || m.text().startsWith('ERROR')) errors.push(m.text());
  });
  return errors;
}

/** Fraction of non-transparent pixels in the subtitle canvas. */
async function subtitleCoverage(page: Page): Promise<number> {
  return page.evaluate(() => {
    const c = document.querySelector('canvas.subs') as HTMLCanvasElement;
    if (!c.width) return 0;
    const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 3; i < d.length; i += 4) if (d[i]) n++;
    return n / (c.width * c.height);
  });
}

test.describe('synthetic fixture', () => {
  test('plays, seeks and switches audio', async ({ page }) => {
    const errors = collectErrors(page);
    await page.goto('/?src=/fixtures/synthetic.m2ts');
    await waitForTime(page, 1.5);

    // Seek forward with the remote: 'right' while OSD hidden = +10 s is past the end, so use the API-free path:
    await page.evaluate(() => (document.querySelector('video')!.currentTime = 7));
    await waitForTime(page, 7.5);

    // Open audio menu (yellow), pick the second track.
    await press(page, KEY.yellow);
    await expect(page.locator('.menu li')).toHaveCount(2);
    await press(page, KEY.down);
    await press(page, KEY.ok);
    await expect(page.locator('.toast')).toContainText('Audio 2');
    const before = (await videoState(page)).t;
    await waitForTime(page, before + 1);

    expect((await videoState(page)).error).toBeNull();
    expect(errors).toEqual([]);
  });

  test('browser Back (the webOS remote) closes the menu instead of leaving the page', async ({ page }) => {
    await page.goto('/?probe'); // some earlier page to go back to
    await page.goto('/?src=/fixtures/synthetic.m2ts');
    await waitForTime(page, 1);
    await press(page, KEY.green);
    await expect(page.locator('.menu')).not.toHaveClass(/hidden/);
    // History entries are only added on real user input (Chrome skips others on Back).
    await page.keyboard.press('x');

    await page.evaluate(() => history.back());
    await expect(page.locator('.menu')).toHaveClass(/hidden/);
    expect(page.url()).toContain('?src=');

    // Again, with nothing open: the player (no list to return to) keeps playing.
    await page.evaluate(() => history.back());
    await page.waitForTimeout(500);
    expect(page.url()).toContain('?src=');
    const t = (await videoState(page)).t;
    await waitForTime(page, t + 0.5);
  });

  test('plays a variant with AAC audio', async ({ page }) => {
    const errors = collectErrors(page);
    await page.goto(`/?${SRC_240P}`);
    await waitForTime(page, 2);
    expect(await page.evaluate(() => document.querySelector('video')!.videoHeight)).toBe(240);
    expect(await bufferInfo(page)).toMatch(/a=\[\d/);
    // Second AAC track.
    await press(page, KEY.yellow);
    await expect(page.locator('.menu li')).toHaveCount(2);
    await expect(page.locator('.menu li').first()).toContainText('AAC stereo 48 kHz');
    await press(page, KEY.down);
    await press(page, KEY.ok);
    await expect(page.locator('.toast')).toContainText('Audio 2');
    const before = (await videoState(page)).t;
    await waitForTime(page, before + 1);
    expect(errors).toEqual([]);
  });

  test('switches quality with the red key and remembers it', async ({ page }) => {
    const errors = collectErrors(page);
    await page.goto(`/?${SRC_ORIGINAL}&${SRC_240P}`);
    await waitForTime(page, 3);
    expect(await page.evaluate(() => document.querySelector('video')!.videoHeight)).toBe(360);
    await press(page, KEY.red);
    await expect(page.locator('.menu li')).toHaveText(['● Oryginał', '240p']);
    const before = (await videoState(page)).t;
    await press(page, KEY.down);
    await press(page, KEY.ok);
    await expect(page.locator('.toast')).toContainText('Jakość: 240p');
    await expect.poll(() => page.evaluate(() => document.querySelector('video')!.videoHeight)).toBe(240);
    // Continues where it was, not from the start.
    await waitForTime(page, before + 0.5);
    expect(await page.evaluate(() => localStorage.getItem('m2ts.quality'))).toBe('"240p"');

    // The next start picks the remembered quality.
    await page.reload();
    await expect.poll(() => page.evaluate(() => document.querySelector('video')?.videoHeight ?? 0), { timeout: 30_000 }).toBe(240);
    expect(errors).toEqual([]);
  });

  test('browser Back on the top-level list leaves the page', async ({ page }) => {
    await page.goto('/?probe');
    await page.goto('/');
    await expect(page.locator('.home')).toBeVisible();
    await page.keyboard.press('x');
    await page.evaluate(() => history.back());
    await expect(page).toHaveURL(/\?probe/);
  });
});

test.describe('local Blu-ray sample', () => {
  test.skip(!existsSync(SAMPLE), 'samples/EP1.m2ts not present');

  test('plays from start, shows PGS subtitles, seeks far and switches audio', async ({ page }) => {
    const errors = collectErrors(page);
    await page.goto('/?src=/samples/EP1.m2ts');
    await waitForTime(page, 1);

    // Subtitles: track 2 has a subtitle at ~4.4 s.
    await press(page, KEY.green);
    await expect(page.locator('.menu li')).toHaveCount(4);
    await press(page, KEY.down);
    await press(page, KEY.down);
    await press(page, KEY.ok);
    await waitForTime(page, 5);
    await expect.poll(() => subtitleCoverage(page), { timeout: 10_000 }).toBeGreaterThan(0.001);
    await page.locator('.stage').screenshot({ path: 'test-results/e2e-sample-subs.png' });

    // Long seek into the middle of the file (requires locating the byte offset).
    await page.evaluate(() => (document.querySelector('video')!.currentTime = 700));
    await waitForTime(page, 701, 45_000);

    // Switch audio.
    await press(page, KEY.yellow);
    await press(page, KEY.down);
    await press(page, KEY.ok);
    await expect(page.locator('.toast')).toContainText('Audio 2');
    const t = (await videoState(page)).t;
    await waitForTime(page, t + 1.5, 45_000);
    expect(Math.abs((await videoState(page)).t - 702)).toBeLessThan(15);

    // Seek backwards near the start.
    await page.evaluate(() => (document.querySelector('video')!.currentTime = 30));
    await expect.poll(async () => (await videoState(page)).t, { timeout: 45_000 }).toBeLessThan(60);
    await waitForTime(page, 31, 45_000);

    expect((await videoState(page)).error).toBeNull();
    expect(errors).toEqual([]);
  });

  test('quality variants made by make-variants.mjs: switch mid-episode, subtitles, far seek', async ({ page }) => {
    const v1080 = join(ROOT, 'samples', 'EP1 [1080p].m2ts');
    const v720 = join(ROOT, 'samples', 'EP1 [720p].m2ts');
    test.skip(!existsSync(v1080) || !existsSync(v720), 'run: node tools/make-variants.mjs samples/EP1.m2ts');
    const errors = collectErrors(page);
    const src = ['/samples/EP1.m2ts', '/samples/EP1 [1080p].m2ts', '/samples/EP1 [720p].m2ts'].map((s) => `src=${encodeURIComponent(s)}`).join('&');
    await page.goto(`/?${src}`);
    await waitForTime(page, 1);
    await page.evaluate(() => (document.querySelector('video')!.currentTime = 600));
    await waitForTime(page, 601, 45_000);

    await press(page, KEY.red);
    await expect(page.locator('.menu li')).toHaveCount(3);
    await expect(page.locator('.menu li')).toHaveText(['● Oryginał', '1080p', '720p']);
    await press(page, KEY.down);
    await press(page, KEY.down);
    await press(page, KEY.ok);
    await expect.poll(() => page.evaluate(() => document.querySelector('video')!.videoHeight), { timeout: 30_000 }).toBe(720);
    await waitForTime(page, 602, 45_000);
    expect((await videoState(page)).t).toBeLessThan(620);

    // PGS subtitles survive the re-encode (track 2 has one at ~4.4 s).
    await press(page, KEY.green);
    await press(page, KEY.down);
    await press(page, KEY.down);
    await press(page, KEY.ok);
    await page.evaluate(() => (document.querySelector('video')!.currentTime = 2));
    await waitForTime(page, 5, 45_000);
    await expect.poll(() => subtitleCoverage(page), { timeout: 10_000 }).toBeGreaterThan(0.001);

    // Far seek and audio switch on AAC.
    await page.evaluate(() => (document.querySelector('video')!.currentTime = 1200));
    await waitForTime(page, 1201, 45_000);
    await press(page, KEY.yellow);
    await expect(page.locator('.menu li').first()).toContainText('AAC stereo 48 kHz');
    await press(page, KEY.down);
    await press(page, KEY.ok);
    await expect(page.locator('.toast')).toContainText('Audio 2');
    const t = (await videoState(page)).t;
    await waitForTime(page, t + 1.5, 45_000);

    // Back to 1080p.
    await press(page, KEY.red);
    await press(page, KEY.up);
    await press(page, KEY.ok);
    await expect.poll(() => page.evaluate(() => document.querySelector('video')!.videoHeight), { timeout: 30_000 }).toBe(1080);
    await waitForTime(page, t + 2, 45_000);
    expect((await videoState(page)).error).toBeNull();
    expect(errors).toEqual([]);
  });
});
