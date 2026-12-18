import { test, expect, enroll } from './browser-fixture.ts';

test.use({ serviceWorkers: 'block' });

test('an issued request link offers copy, share and home-screen guidance but no QR', async ({ page, context, demo }, testInfo) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.addInitScript(() => {
    (window as unknown as { __shared: unknown[] }).__shared = [];
    Object.defineProperty(navigator, 'share', { configurable: true, value: async (data: unknown) => { (window as unknown as { __shared: unknown[] }).__shared.push(data); } });
  });
  await enroll(page, demo, 'bryn');
  await page.getByRole('button', { name: 'Create request link for Alex (fictional)' }).click();
  const issued = page.locator('.request-link-issued');
  await expect(issued).toBeVisible();
  const url = await issued.locator('input').inputValue();
  expect(url).toMatch(/\/request\.html#[A-Za-z0-9_-]{43}$/);

  await page.getByRole('button', { name: 'Copy request link for Alex (fictional)' }).click();
  await expect(page.locator('#time-requests .notice')).toContainText('Link copied');
  expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(url);

  await page.getByRole('button', { name: 'Share request link for Alex (fictional)' }).click();
  const shared = await page.evaluate(() => (window as unknown as { __shared: Array<{ url: string; text: string }> }).__shared);
  expect(shared).toHaveLength(1);
  expect(shared[0].url).toBe(url);
  expect(shared[0].text).toBe('Link for Alex (fictional) to ask for more time');

  await issued.getByText('Put it on the child').click();
  await expect(issued).toContainText('Add to Home Screen');
  await expect(issued).toContainText('Android');
  await expect(issued.locator('canvas, svg, img')).toHaveCount(0);
  await page.screenshot({ path: testInfo.outputPath('request-link-issued.png'), fullPage: true });
});

test('the share button is absent when the browser cannot share, and a copy failure is reported', async ({ page, demo }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'share', { configurable: true, value: undefined });
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async () => { throw new Error('denied'); } } });
  });
  await enroll(page, demo, 'bryn');
  await page.getByRole('button', { name: 'Create request link for Alex (fictional)' }).click();
  await expect(page.locator('.request-link-issued')).toBeVisible();
  await expect(page.locator('[data-link-share]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Copy request link for Alex (fictional)' }).click();
  await expect(page.locator('#time-requests .notice')).toContainText('Could not copy');
  await expect(page.locator('.request-link-issued input')).toBeVisible();
});

test('turning the link off removes the issued panel', async ({ page, demo }) => {
  await enroll(page, demo, 'bryn');
  await page.getByRole('button', { name: 'Create request link for Alex (fictional)' }).click();
  await expect(page.locator('.request-link-issued')).toBeVisible();
  await page.getByRole('button', { name: 'Turn off request link for Alex (fictional)' }).click();
  await expect(page.locator('.request-link-issued')).toHaveCount(0);
});

test('copy and a failed share keep keyboard focus on the same button and leave the home-screen steps open', async ({ page, context, demo }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'share', { configurable: true, value: async () => { throw new Error('share broke'); } });
  });
  await enroll(page, demo, 'bryn');
  await page.getByRole('button', { name: 'Create request link for Alex (fictional)' }).click();
  const issued = page.locator('.request-link-issued');
  await issued.getByText('Put it on the child').click();
  await expect(issued.locator('details')).toHaveJSProperty('open', true);

  const copy = page.getByRole('button', { name: 'Copy request link for Alex (fictional)' });
  await copy.focus();
  await page.keyboard.press('Enter');
  await expect(page.locator('#time-requests .notice')).toContainText('Link copied');
  await expect(page.getByRole('button', { name: 'Copy request link for Alex (fictional)' })).toBeFocused();
  await expect(issued.locator('details')).toHaveJSProperty('open', true);

  await page.keyboard.press('Tab');
  await expect(page.getByRole('button', { name: 'Share request link for Alex (fictional)' })).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#time-requests .notice')).toContainText('Could not open sharing');
  await expect(page.getByRole('button', { name: 'Share request link for Alex (fictional)' })).toBeFocused();
  await expect(issued.locator('details')).toHaveJSProperty('open', true);
});
