import { test, expect } from '@playwright/test';
import { existsSync } from 'node:fs';
import { join } from 'node:path';

const SAMPLE = join(import.meta.dirname, '..', '..', 'samples', 'EP1.m2ts');

test.describe('local Blu-ray sample', () => {
  test.skip(!existsSync(SAMPLE), 'samples/EP1.m2ts not present');

  // Regression: every timestamp probe landed just after the target, and the seek restarted
  // from byte 0 and never played.
  test('resumes from a saved position near the end', async ({ page }) => {
    await page.addInitScript(() => {
      if (sessionStorage.getItem('seeded')) return;
      sessionStorage.setItem('seeded', '1');
      localStorage.setItem('m2ts.positions', JSON.stringify({ 'url:/samples/EP1.m2ts': { t: 1153.36, d: 1416, at: Date.now() } }));
    });
    await page.goto('/?src=/samples/EP1.m2ts');
    await expect.poll(() => page.evaluate(() => document.querySelector('video')!.currentTime), { timeout: 20_000 }).toBeGreaterThan(1155);
  });
});
