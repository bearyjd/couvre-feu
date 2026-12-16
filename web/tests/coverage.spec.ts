// Per-child device coverage counts under More (ROADMAP item 13): flag deviceCoverage, counts only, never an address.
import { test, expect, signIn, noHorizontalScroll, bumpVersion, NAMES, K2, SEED } from './bulk-fixture.ts';
import type { World } from './bulk-fixture.ts';
import type { Page } from '@playwright/test';

const MAC_PATTERN = /[0-9a-f]{2}([:-][0-9a-f]{2}){5}/i;
const LIMITS = "Counts only devices added to a child. Mobile data, hotspots, guest Wi-Fi and VPNs are not covered. Download counting is IPv4 only and can undercount. In the router's rules is what the router reports, not a test of blocking. Unverified on this router.";
const panel = (page: Page) => page.locator('#coverage-panel');
const jump = (page: Page) => page.locator('#more-jump a[data-target="#coverage-panel"]');
const child = (page: Page, id: string) => panel(page).locator(`[data-person="${id}"]`);
const rows = (page: Page, id: string) => child(page, id).locator('[data-row]');

/** A fourth child with no device, visible to the operator only. */
function addEmptyChild(f: World) {
  f.store.run("INSERT INTO people(id,name,kind,active,created_at) VALUES('kid4',?,'child',1,?)", 'Kid with a very long name that has to wrap on a narrow phone screen', f.now());
  f.store.run('UPDATE accounts SET person_ids=? WHERE id=?', JSON.stringify(['pilot', 'kid2', 'kid3', 'kid4']), 'operator');
}
function sample(f: World, person: string, mac: string, at: number, bytes: number | null = 500) {
  const valid = bytes !== null;
  f.store.run("INSERT INTO activity_samples(person_id,mac,sampled_at,router_epoch,counter_epoch,offload,tx_bytes,rx_bytes,blocked_packets,delta_state,interval_seconds,delta_bytes,delta_blocked) VALUES(?,?,?,?,1,'off',1,1,0,?,?,?,?)",
    person, mac, at, at, valid ? 'valid' : 'gap', valid ? 30 : null, bytes, valid ? 0 : null);
}
async function openMore(page: Page) { await page.locator('#tab-more').click(); }

test('flag off: no request, no panel, no jump link', async ({ page, integration: f }) => {
  const paths: string[] = [];
  page.on('request', (r) => paths.push(new URL(r.url()).pathname));
  await signIn(page, f, 'operator');
  await openMore(page);
  await expect(panel(page)).toBeHidden();
  await expect(jump(page)).toBeHidden();
  expect(paths).not.toContain('/coverage');
  expect((await page.request.get(`${f.origin}/coverage`)).status()).toBe(404);
});

test('flag off: the once-a-second tick leaves the hidden panel alone', async ({ page, integration: f }) => {
  await page.clock.install();
  await signIn(page, f, 'operator');
  await openMore(page);
  // The tabs observe `hidden`, and writing an unchanged value still queues a record.
  await panel(page).evaluate((root) => {
    const seen = window as unknown as { writes: number };
    seen.writes = 0;
    new MutationObserver((records) => { seen.writes += records.length; }).observe(root, { attributes: true, childList: true });
  });
  await page.clock.runFor(5000);
  expect(await page.evaluate(() => (window as unknown as { writes: number }).writes)).toBe(0);
});

test('admin sees each child as counts, with no addresses and no horizontal scroll', async ({ page, integration: f }) => {
  f.config.deviceCoverage = { enabled: true };
  addEmptyChild(f);
  await signIn(page, f, 'operator');
  await openMore(page);
  await expect(panel(page).getByRole('heading', { name: 'Device coverage' })).toBeVisible();
  await expect(jump(page)).toBeVisible();
  await expect(rows(page, 'pilot')).toHaveText(['1 device', "In the router's rules: 1 of 1", 'Using a changing Wi-Fi address: 1']);
  await expect(child(page, 'pilot').getByRole('heading')).toHaveText(NAMES.pilot);
  await expect(rows(page, 'kid3')).toHaveText(['1 device', "In the router's rules: 1 of 1", 'Using a changing Wi-Fi address: 1']);
  await expect(rows(page, 'kid4')).toHaveText(['No device added']);
  await expect(panel(page).locator('[data-counters]')).toHaveText('Traffic counters have not been read');
  await expect(panel(page).locator('[data-limits]')).toHaveText(LIMITS);
  const text = await panel(page).innerText();
  expect(text).not.toMatch(MAC_PATTERN);
  expect(text).not.toMatch(/protected|all clear|bypass/i);
  expect(await panel(page).innerHTML()).not.toMatch(MAC_PATTERN);
  expect(await noHorizontalScroll(page)).toBe(true);
  await page.setViewportSize({ width: 320, height: 640 });
  expect(await noHorizontalScroll(page)).toBe(true);
});

test('a parent sees only their children, with counted traffic and devices outside the rules', async ({ page, integration: f }) => {
  f.config.deviceCoverage = { enabled: true };
  f.store.run("INSERT INTO devices(id,person_id,label,identifier_kind,identifier,state,created_at) VALUES('d_extra','kid2','Extra','mac','00:10:20:30:40:52','active',?)", f.now());
  sample(f, 'pilot', SEED, f.now() - 60);
  sample(f, 'kid2', K2, f.now() - 60, 0);
  await signIn(page, f, 'parent');
  await openMore(page);
  await expect(rows(page, 'pilot')).toHaveText(['1 device', "In the router's rules: 1 of 1", 'Traffic counted between reads in the last day: 1 of 1', 'Using a changing Wi-Fi address: 1']);
  await expect(rows(page, 'kid2')).toHaveText(['2 devices', "In the router's rules: 1 of 2", 'Traffic counted between reads in the last day: 0 of 2', 'Traffic could not be measured: 1', "Not in the router's rules: 1", 'Using a changing Wi-Fi address: 1']);
  await expect(child(page, 'kid3')).toHaveCount(0);
  await expect(panel(page)).not.toContainText(NAMES.kid3);
  await expect(panel(page).locator('[data-counters]')).toContainText('Traffic counters last read');
  expect(await panel(page).innerText()).not.toMatch(MAC_PATTERN);
  expect(await noHorizontalScroll(page)).toBe(true);
});

test('counters read without a measurable interval say so, never that they were not read or 0 of N', async ({ page, integration: f }) => {
  f.config.deviceCoverage = { enabled: true };
  sample(f, 'pilot', SEED, f.now() - 60, null);
  await signIn(page, f, 'parent');
  await openMore(page);
  await expect(panel(page).locator('[data-counters]')).toContainText('Traffic counters last read');
  await expect(rows(page, 'pilot')).toHaveText(['1 device', "In the router's rules: 1 of 1", 'Traffic in the last day could not be measured', 'Using a changing Wi-Fi address: 1']);
});

test('an unhealthy router shows unknown, and a later status read updates the counts', async ({ page, integration: f }) => {
  f.config.deviceCoverage = { enabled: true };
  await signIn(page, f, 'operator');
  await openMore(page);
  await expect(rows(page, 'pilot')).toContainText(["In the router's rules: 1 of 1"]);
  f.store.run("UPDATE integration_state SET observation_error='ssh_timeout' WHERE singleton=1");
  await page.locator('#tab-home').click();
  await bumpVersion(page);
  await openMore(page);
  await expect(rows(page, 'pilot')).toHaveText(['1 device', "In the router's rules: 0 of 1", 'Router status unknown: 1', 'Using a changing Wi-Fi address: 1']);
});

test('the panel is emptied offline and on sign-out', async ({ page, context, integration: f }) => {
  f.config.deviceCoverage = { enabled: true };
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
  f.config.deviceCoverage = { enabled: true };
  await page.route('**/coverage', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'service_unavailable' } }) }));
  await signIn(page, f, 'operator');
  await openMore(page);
  await expect(panel(page).getByRole('status')).toHaveText('Device coverage could not be loaded.');
  await expect(panel(page).locator('[data-person]')).toHaveCount(0);
});

test('once the status goes stale the router rules read unknown, until a new read answers', async ({ page, integration: f }) => {
  f.config.deviceCoverage = { enabled: true };
  await page.clock.install();
  await signIn(page, f, 'operator');
  await openMore(page);
  const fresh = ['1 device', "In the router's rules: 1 of 1", 'Using a changing Wi-Fi address: 1'];
  const unknown = ['1 device', 'Router status unknown: 1', 'Using a changing Wi-Fi address: 1'];
  const note = panel(page).locator('[data-stale]');
  await expect(rows(page, 'pilot')).toHaveText(fresh);
  await expect(note).toHaveCount(0);
  // Only tick() may redraw while the status passes 30 seconds. A poll answered late would redraw the panel through render() and
  // hide a missing tick(), so none is answered, and the paused clock never reaches the request's own timeout.
  let answer = () => {};
  const unanswered = new Promise<void>((resolve) => { answer = resolve; });
  await page.route('**/auth/session', async (route) => { await unanswered; await route.continue(); });
  await page.clock.pauseAt(Date.now() + 35000);
  await expect(rows(page, 'pilot')).toHaveText(unknown);
  await expect(rows(page, 'kid2')).toHaveText(unknown);
  await expect(note).toContainText('Out of date');
  await expect(panel(page)).not.toContainText("In the router's rules:");
  // A newer status alone does not bring the old counts back: the coverage read for it has to answer first.
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/coverage', async (route) => { await held; await route.continue(); });
  f.advance(35); await f.observe();
  answer();
  const asked = page.waitForRequest((r) => new URL(r.url()).pathname === '/coverage');
  await page.locator('[data-refresh]:visible').click();
  await asked;
  await expect(rows(page, 'pilot')).toHaveText(unknown);
  release();
  await expect(rows(page, 'pilot')).toHaveText(fresh);
  await expect(note).toHaveCount(0);
});

// The version the panel compares is the status on screen, to the second: a status that comes back within it looks unchanged.
test('a status that is current again gets its own read, even with an unchanged version', async ({ page, integration: f }) => {
  f.config.deviceCoverage = { enabled: true };
  await page.clock.install();
  await signIn(page, f, 'operator');
  await openMore(page);
  await expect(rows(page, 'pilot')).toContainText(["In the router's rules: 1 of 1"]);
  await page.clock.pauseAt(Date.now() + 1000);
  const refresh = page.locator('[data-refresh]:visible');
  const read = page.waitForResponse((r) => new URL(r.url()).pathname === '/coverage');
  await refresh.click();
  await read;
  await page.route('**/people', (route) => route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: { code: 'revision_conflict' } }) }));
  await refresh.click();
  await expect(rows(page, 'pilot')).toContainText(['Router status unknown: 1']);
  await page.unroute('**/people');
  await refresh.click();
  await expect(rows(page, 'pilot')).toContainText(["In the router's rules: 1 of 1"]);
  await expect(panel(page).locator('[data-stale]')).toHaveCount(0);
});

// A status that becomes current while a read is in flight leaves nothing marked as asked once that read answers, so the reset on
// going offline cannot go by the requests alone: what is on screen has to be forgotten too.
test('a panel drawn by a read that outlived a stale status is still emptied offline', async ({ page, context, integration: f }) => {
  f.config.deviceCoverage = { enabled: true };
  await page.clock.install();
  await signIn(page, f, 'operator');
  await openMore(page);
  const fresh = "In the router's rules: 1 of 1";
  await expect(rows(page, 'pilot')).toContainText([fresh]);
  // No tick() may run after the held read answers: the next one would ask again and hide the case.
  await page.clock.pauseAt(Date.now() + 1000);
  const refresh = page.locator('[data-refresh]:visible');
  let release = () => {};
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/coverage', async (route) => { await held; await route.continue(); });
  const asked = page.waitForRequest((r) => new URL(r.url()).pathname === '/coverage');
  await refresh.click();
  await asked;
  await page.route('**/people', (route) => route.fulfill({ status: 409, contentType: 'application/json', body: JSON.stringify({ error: { code: 'revision_conflict' } }) }));
  await refresh.click();
  await expect(rows(page, 'pilot')).toContainText(['Router status unknown: 1']);
  await page.unroute('**/people');
  await refresh.click();
  await expect(page.locator('#connection')).toContainText('Connected');
  await expect(page.locator('#connection')).not.toHaveClass(/stale|offline/);
  release();
  await expect(rows(page, 'pilot')).toContainText([fresh]);
  await context.setOffline(true);
  await page.clock.runFor(5000);
  await expect(panel(page)).toBeHidden();
  await expect(panel(page)).toBeEmpty();
});
