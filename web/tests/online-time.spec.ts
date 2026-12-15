// Per-child daily online-time estimate under More (ROADMAP item 8): flag quota, estimate only, minutes per day, never an address.
import { test, expect, signIn, noHorizontalScroll, NAMES, SEED } from './bulk-fixture.ts';
import type { World } from './bulk-fixture.ts';
import type { Page } from '@playwright/test';

test.use({ activityRoutes: true });
const MAC_PATTERN = /[0-9a-f]{2}([:-][0-9a-f]{2}){5}/i;
const DAY = 86400;
const panel = (page: Page) => page.locator('#online-time-panel');
const jump = (page: Page) => page.locator('#more-jump a[data-target="#online-time-panel"]');
const child = (page: Page, id: string) => panel(page).locator(`[data-person="${id}"]`);
const dayRow = (page: Page, id: string, daysAgo: number, f: World) => child(page, id).locator(`[data-date="${new Date((Math.floor(f.now() / DAY) * DAY - daysAgo * DAY) * 1000).toISOString().slice(0, 10)}"]`);
async function openMore(page: Page) { await page.locator('#tab-more').click(); }
/** `minutes` back-to-back valid 60 s samples that each move enough data to count as online. */
function active(f: World, person: string, mac: string, daysAgo: number, minutes: number, bytes = 100000) {
  const start = Math.floor(f.now() / DAY) * DAY - daysAgo * DAY + 36000;
  for (let i = 1; i <= minutes; i++) {
    f.store.run("INSERT INTO activity_samples(person_id,mac,sampled_at,router_epoch,counter_epoch,offload,tx_bytes,rx_bytes,blocked_packets,delta_state,interval_seconds,delta_bytes,delta_blocked) VALUES(?,?,?,?,1,'off',1,1,0,'valid',60,?,0)",
      person, mac, start + i * 60, start + i * 60, bytes);
  }
}

test('flag off: no request, no panel, no jump link', async ({ page, integration: f }) => {
  const paths: string[] = [];
  page.on('request', (r) => paths.push(new URL(r.url()).pathname));
  await signIn(page, f, 'operator');
  await openMore(page);
  await expect(panel(page)).toBeHidden();
  await expect(jump(page)).toBeHidden();
  expect(paths).not.toContain('/online-time');
  expect((await page.request.get(`${f.origin}/online-time`)).status()).toBe(404);
});

test('admin sees a labelled estimate: at least when partial, unknown when unmeasured, never a bare zero', async ({ page, integration: f }) => {
  f.config.quota = { enabled: true };
  active(f, 'pilot', SEED, 1, 95);
  await signIn(page, f, 'operator');
  await openMore(page);
  await expect(panel(page).getByRole('heading', { name: 'Online time (estimate)' })).toBeVisible();
  await expect(jump(page)).toBeVisible();
  await expect(panel(page).locator('[data-estimate]')).toContainText('Estimate');
  await expect(panel(page).locator('[data-limits]')).toContainText('Nothing is paused or limited');
  await expect(panel(page).locator('[data-limits]')).toContainText('Unverified on this router');
  await expect(child(page, 'pilot').getByRole('heading')).toHaveText(NAMES.pilot);
  await expect(dayRow(page, 'pilot', 1, f)).toContainText('At least 1 h 35 min online');
  await expect(dayRow(page, 'pilot', 2, f)).toContainText('Unknown');
  await expect(dayRow(page, 'pilot', 2, f)).not.toContainText(/\b0 min/);
  await expect(dayRow(page, 'kid2', 1, f)).toContainText('Unknown');
  const text = await panel(page).innerText();
  expect(text).not.toMatch(MAC_PATTERN);
  expect(await noHorizontalScroll(page)).toBe(true);
  await page.setViewportSize({ width: 320, height: 640 });
  expect(await noHorizontalScroll(page)).toBe(true);
});

test('only the last two weeks are open; the rest of the eight weeks sit under a disclosure', async ({ page, integration: f }) => {
  f.config.quota = { enabled: true };
  await signIn(page, f, 'operator');
  await openMore(page);
  await expect(child(page, 'pilot').locator('[data-date]')).toHaveCount(56);
  await expect(child(page, 'pilot').locator('details')).not.toHaveAttribute('open', '');
  await expect(child(page, 'pilot').locator(':scope > [data-date]')).toHaveCount(14);
});

test('a parent sees only their own children', async ({ page, integration: f }) => {
  f.config.quota = { enabled: true };
  active(f, 'pilot', SEED, 1, 10);
  await signIn(page, f, 'parent');
  await openMore(page);
  await expect(child(page, 'pilot')).toBeVisible();
  await expect(child(page, 'kid2')).toBeVisible();
  await expect(child(page, 'kid3')).toHaveCount(0);
  await expect(panel(page)).not.toContainText(NAMES.kid3);
});

test('the panel is emptied offline and on sign-out', async ({ page, context, integration: f }) => {
  f.config.quota = { enabled: true };
  await signIn(page, f, 'operator');
  await openMore(page);
  await expect(child(page, 'pilot')).toBeVisible();
  await context.setOffline(true);
  await expect(panel(page)).toBeHidden();
  await expect(panel(page)).toBeEmpty();
  await context.setOffline(false);
  await expect(child(page, 'pilot')).toBeVisible();
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.locator('#auth-view')).toBeVisible();
  await expect(panel(page)).toBeEmpty();
});

test('a failed read shows no numbers', async ({ page, integration: f }) => {
  f.config.quota = { enabled: true };
  await page.route('**/online-time', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'service_unavailable' } }) }));
  await signIn(page, f, 'operator');
  await openMore(page);
  await expect(panel(page).getByRole('status')).toHaveText('Online time could not be loaded.');
  await expect(panel(page).locator('[data-person]')).toHaveCount(0);
});
