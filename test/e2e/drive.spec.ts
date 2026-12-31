import { test, expect, type Page } from '@playwright/test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

// Uses the dev-only refresh token from tools/drive-auth.mjs (drive.file scope, sees only files
// granted to this app). Skipped when it is not available (e.g. in CI).
const ROOT = join(import.meta.dirname, '..', '..');
const TOKEN_FILE = join(ROOT, '.secrets', 'drive-token.json');

async function videoTime(page: Page): Promise<number> {
  return page.evaluate(() => document.querySelector('video')?.currentTime ?? 0);
}

test.describe('Google Drive', () => {
  test.skip(!existsSync(TOKEN_FILE), 'no .secrets/drive-token.json');

  test('lists granted episodes and streams one from Drive', async ({ page }) => {
    const { getAccessToken } = await import(join(ROOT, 'tools', 'drive-auth.mjs').replace(/\\/g, '/').replace(/^([A-Za-z]):/, 'file:///$1:'));
    const token: string = await getAccessToken();
    await page.addInitScript((t) => {
      localStorage.setItem('m2ts.token', JSON.stringify({ token: t, expires: Date.now() + 3500e3, scope: 'https://www.googleapis.com/auth/drive.file' }));
      localStorage.removeItem('m2ts.driveMode');
    }, token);
    const errors: string[] = [];
    page.on('console', (m) => {
      if (m.text().startsWith('ERROR')) errors.push(m.text());
      if (process.env.DRIVE_DEBUG) console.log('[page]', m.type(), m.text());
    });
    page.on('pageerror', (e) => errors.push(`pageerror ${e.message}`));
    page.on('dialog', (d) => { errors.push(`dialog ${d.message()}`); void d.dismiss(); });

    await page.goto('./');
    const item = page.locator('.list li', { hasText: '.m2ts' }).first();
    await expect(item).toBeVisible({ timeout: 20_000 });
    await expect(item).toHaveClass(/focused/);
    await page.keyboard.press('Enter');

    await expect.poll(() => videoTime(page), { timeout: 60_000 }).toBeGreaterThan(3);
    await page.evaluate(() => (document.querySelector('video')!.currentTime = 600));
    await expect.poll(() => videoTime(page), { timeout: 60_000 }).toBeGreaterThan(602);
    const stats = await page.evaluate(() => (window as any).__player.engine.stats);
    console.log('drive stats', JSON.stringify(stats));
    expect(errors).toEqual([]);
  });
});
