import { test, expect } from '@playwright/test';

test('capability probe reports FLAC playback', async ({ page }) => {
  await page.goto('./?probe');
  const pre = page.locator('.probe pre');
  await expect(pre).toContainText('koniec', { timeout: 20_000 });
  const text = await pre.textContent();
  console.log(text);
  expect(text).toMatch(/FLAC append: buffered 0\.00-1\.00s/);
});
