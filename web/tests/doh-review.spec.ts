import { test, expect, signIn } from './bulk-fixture.ts';
import type { Page } from '@playwright/test';

const panel = (page: Page) => page.locator('#doh-review-panel');
const REVIEW = { verifiedOn: '2026-10-27', dueOn: '2027-01-27' };
/** The service decides when the reminder is due (service/tests/doh-list.test.ts); here the field is added to its real answer. */
const addReview = (page: Page, review: unknown) => page.route('**/people', async (route) => {
  const response = await route.fetch();
  await route.fulfill({ response, json: { ...await response.json(), dohListReview: review } });
});

test('absent by default: the real service sends no field and the reminder stays hidden', async ({ page, integration: f }) => {
  const answered = page.waitForResponse((r) => new URL(r.url()).pathname === '/people');
  await signIn(page, f, 'operator');
  expect(await (await answered).json()).not.toHaveProperty('dohListReview');
  await page.locator('#tab-alerts').click();
  await expect(panel(page)).toBeHidden();
});

test('due: the Alerts tab shows the fixed sentence with no control and no badge, and sign-out empties it', async ({ page, integration: f }) => {
  await addReview(page, REVIEW);
  await signIn(page, f, 'operator');
  const badge = await page.locator('#tab-alerts').getAttribute('aria-label');
  await page.locator('#tab-alerts').click();
  await expect(panel(page).locator('p')).toHaveText('The DNS resolver block list was last checked on 2026-10-27. A quarterly re-check is due. See docs/dns-hardening.md.');
  await expect(panel(page).locator('button, a, input')).toHaveCount(0);
  expect(badge).toBe('Alerts');
  await page.locator('#logout').click();
  await expect(panel(page)).toBeHidden();
  await expect(panel(page).locator('p')).toHaveText('');
});

test('a malformed date draws nothing', async ({ page, integration: f }) => {
  await addReview(page, { verifiedOn: '<img src=x>', dueOn: '2027-01-27' });
  await signIn(page, f, 'operator');
  await page.locator('#tab-alerts').click();
  await expect(panel(page)).toBeHidden();
});
