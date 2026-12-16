import { test, expect, signIn, noHorizontalScroll, K2 } from './bulk-fixture.ts';
import type { World } from './bulk-fixture.ts';
import { actor } from '../../service/tests/fixtures/integration.ts';
import type { Page } from '@playwright/test';

// Placeholder MACs only. 45 devices: one belongs to a child already, 44 are new since the baseline scan.
const mac = (n: number) => `00:00:5e:00:01:${n.toString(16).padStart(2, '0')}`;
const MAC_PATTERN = /[0-9a-f]{2}(:[0-9a-f]{2}){5}/i;
const name = (n: number) => `device-${n}`;
const dev = (m: string, hostname: string | null, last: number) => ({ mac: m, ipv4: [`192.0.2.${last}`], hostname, source: 'both' as const });

function poll(f: World, devices: ReturnType<typeof dev>[], at: number) {
  f.worker.inventory.ingest({ inventory_version: 1, generation: f.config.router.generation, routerTime: at, devices, truncated: false, errors: [] }, at);
}
function seed45(f: World) {
  const t = f.now(), kid = dev(K2, 'kid2-phone', 20), many = Array.from({ length: 44 }, (_, i) => dev(mac(i + 1), name(i + 1), 100 + i));
  poll(f, [kid], t - 120);
  poll(f, [kid, ...many], t);
}
const rowId = (f: World, n: number) => f.store.get<{ id: number }>('SELECT rowid id FROM inventory_devices WHERE mac=?', mac(n))!.id;
const triageOn = (f: World) => { f.config.inventoryUi = { triage: true, wizard: false, installReadiness: false }; };
const panel = (page: Page) => page.locator('#inventory-panel');
const chip = (page: Page, label: string) => panel(page).locator('[data-filter]').filter({ hasText: label });
const rows = (page: Page) => panel(page).locator('li.inventory-row');
async function openDevices(page: Page, f: World) {
  await signIn(page, f, 'operator');
  await page.locator('#tab-devices').click();
}
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'wait' }); });

test('flag off: the current panel is unchanged (no filter chips, no role chips)', async ({ page, integration: f }) => {
  seed45(f);
  await openDevices(page, f);
  await expect(panel(page).getByRole('heading', { name: 'Devices on the network' })).toBeVisible();
  await expect(panel(page).locator('[data-filter]')).toHaveCount(0);
  await expect(panel(page).locator('[data-role]')).toHaveCount(0);
});

test('45-device seed: To sort is the default and shrinks on tap; Undo brings it back; Hidden shows hidden devices', async ({ page, integration: f }) => {
  triageOn(f); seed45(f);
  await openDevices(page, f);
  await expect(chip(page, 'To sort')).toContainText('44');
  await expect(chip(page, 'To sort')).toHaveAttribute('aria-pressed', 'true');
  await expect(chip(page, 'Kids')).toContainText('1');
  await expect(rows(page)).toHaveCount(44);
  expect(await panel(page).innerText()).not.toMatch(MAC_PATTERN);
  expect(await noHorizontalScroll(page)).toBe(true);
  // Adult: classifies at once, the row leaves To sort, Undo is offered
  const first = rows(page).first(), firstName = (await first.locator('[data-name]').innerText());
  await first.locator('[data-role="adult"]').click();
  await expect(chip(page, 'To sort')).toContainText('43');
  await expect(chip(page, 'Adults')).toContainText('1');
  await expect(rows(page)).toHaveCount(43);
  await expect(panel(page).locator('[data-undo]')).toContainText(firstName);
  await panel(page).locator('[data-undo] button').click();
  await expect(chip(page, 'To sort')).toContainText('44');
  await expect(chip(page, 'Adults')).toContainText('0');
  // Hide: shows under Hidden
  const hiddenName = await rows(page).first().locator('[data-name]').innerText();
  await rows(page).first().locator('[data-role="ignored"]').click();
  await expect(chip(page, 'Hidden')).toContainText('1');
  await expect(chip(page, 'To sort')).toContainText('43');
  await chip(page, 'Hidden').click();
  await expect(rows(page)).toHaveCount(1);
  await expect(rows(page).first().locator('[data-name]')).toHaveText(hiddenName);
  await chip(page, 'Home').click();
  await expect(rows(page)).toHaveCount(0);
  await expect(panel(page)).toContainText('Nothing here');
  expect(await panel(page).innerText()).not.toMatch(MAC_PATTERN);
});

test('rows are compact: 44 px tap targets, three lines at most, vendor and kind hints, no sideways scroll at 390 px', async ({ page, integration: f }) => {
  triageOn(f); seed45(f);
  await openDevices(page, f);
  const first = rows(page).first();
  for (const b of await first.locator('button').all()) expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  for (const b of await panel(page).locator('[data-filter]').all()) expect((await b.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await expect(first.locator('[data-presence]')).toHaveCount(1);
  expect(await first.locator('.triage-line').count()).toBeLessThanOrEqual(3);
  expect(await noHorizontalScroll(page)).toBe(true);
  expect(await panel(page).innerHTML()).not.toMatch(MAC_PATTERN);
});

test('a child chip opens the existing prefilled add form; the address is only in the form', async ({ page, integration: f }) => {
  triageOn(f); seed45(f);
  await openDevices(page, f);
  await rows(page).first().locator('[data-child]').first().click();
  await expect(page.locator('#children-panel').getByRole('textbox').first()).toBeVisible();
  expect(await panel(page).innerText()).not.toMatch(MAC_PATTERN);
});

test('502 on reload shows plain copy with Retry, and Retry recovers', async ({ page, integration: f }) => {
  triageOn(f); seed45(f);
  let fail = false;
  await page.route('**/admin/inventory', async (route) => {
    if (fail) await route.fulfill({ status: 502, contentType: 'text/html', body: '<html>Bad gateway</html>' });
    else await route.continue();
  });
  await openDevices(page, f);
  await expect(rows(page)).toHaveCount(44);
  fail = true;
  await panel(page).getByRole('button', { name: 'Refresh' }).click();
  const failed = panel(page).locator('[data-load-failed]');
  await expect(failed).toContainText("Couldn't load the device list");
  await expect(panel(page)).not.toContainText(/connection returns|saved list/i);
  fail = false;
  await failed.getByRole('button', { name: 'Retry' }).click();
  await expect(failed).toHaveCount(0);
  await expect(rows(page)).toHaveCount(44);
});

test('stalled scan says how long and who to tell; never an all-clear', async ({ page, integration: f }) => {
  triageOn(f); seed45(f);
  f.store.run('UPDATE inventory_state SET last_error=NULL, last_ok_at=?', f.now() - 48 * 60);
  await openDevices(page, f);
  await expect(panel(page).locator('[data-inventory-status]')).toContainText('Scan stalled 48 min. Tell JD.');
  await expect(panel(page)).not.toContainText(/check the router|no new devices/i);
});

test('link suggestion: "Same device" links the new row to the one that went quiet', async ({ page, integration: f }) => {
  triageOn(f);
  const t = f.now(), kid = dev(K2, 'kid2-phone', 20);
  const oldMac = '02:aa:bb:cc:dd:01', newMac = '02:aa:bb:cc:dd:02'; // randomized (locally administered) addresses, same hostname
  poll(f, [kid, dev(oldMac, 'Penns-iPhone', 40)], t - 7200);
  poll(f, [kid], t - 3600);
  poll(f, [kid, dev(newMac, 'Penns-iPhone', 41)], t);
  await openDevices(page, f);
  const suggestion = panel(page).locator('[data-suggestion]');
  await expect(suggestion).toContainText('Penns-iPhone');
  await suggestion.getByRole('button', { name: 'Same device' }).click();
  await expect(panel(page).locator('[data-suggestion]')).toHaveCount(0);
  await expect(chip(page, 'To sort')).toContainText('1');
});

// Keep as guest (inventoryUi.guest): a label only. Nothing here may read as a restriction, and there is no Block button.
const guestOn = (f: World) => { f.config.inventoryUi = { triage: true, wizard: false, installReadiness: false, guest: true }; };
const DAY = 86400;
const goQuiet = (f: World, n: number) => f.store.run('UPDATE inventory_devices SET last_seen=? WHERE mac=?', f.now() - 15 * DAY, mac(n));
const rowOf = (page: Page, n: number) => rows(page).filter({ has: page.getByText(name(n), { exact: true }) });
const quietButton = (page: Page) => panel(page).locator('[data-quiet-guests]');
const BLOCK_LINE = 'There is no one-tap block yet. To block a device now, add it to a child or a device group, then use Pause on that entry. Pause blocks every device in the entry.';
const GUEST_LINE = 'Guest is a label only. The router gives these devices the same access as before. Guest limits (internet only, no home network) need a router update.';

test('guest flag off: no Guest chip, filter or block wording, and a guest device stays under Home', async ({ page, integration: f }) => {
  triageOn(f); seed45(f);
  f.worker.inventory.classify(actor, rowId(f, 1), 'guest');
  await openDevices(page, f);
  await expect(rows(page)).toHaveCount(43);
  await expect(panel(page).locator('[data-role="guest"]')).toHaveCount(0);
  await expect(panel(page).locator('[data-filter]')).toHaveText(['To sort 43', 'Kids 1', 'Adults 0', 'Home 1', 'Infra 0', 'Hidden 0']);
  await expect(panel(page)).not.toContainText(/guest|one-tap block/i);
  await chip(page, 'Home').click();
  await expect(rows(page)).toHaveCount(1);
  await expect(quietButton(page)).toHaveCount(0);
});

test('guest flag on: keep as guest, undo, count, and honest wording with no Block button', async ({ page, integration: f }) => {
  guestOn(f); seed45(f);
  await openDevices(page, f);
  await expect(chip(page, 'Guests')).toContainText('0');
  await expect(panel(page).locator('[data-block-note]')).toContainText(BLOCK_LINE);
  await expect(panel(page).locator('[data-block-note]')).toContainText('The router must allow the device first');
  await expect(panel(page).locator('[data-block-note]')).toContainText('On the router');
  await expect(panel(page).getByRole('button', { name: /block/i })).toHaveCount(0);
  const keep = rowOf(page, 1).locator('[data-role="guest"]');
  await expect(keep).toHaveText('Keep as guest');
  expect((await keep.boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await keep.click();
  await expect(panel(page).locator('[data-undo]')).toContainText('Marked as guest. This does not limit it.');
  await expect(chip(page, 'Guests')).toContainText('1');
  await expect(chip(page, 'Home')).toContainText('0');
  await expect(chip(page, 'To sort')).toContainText('43');
  await panel(page).locator('[data-undo] button').click();
  await expect(chip(page, 'Guests')).toContainText('0');
  await expect(chip(page, 'To sort')).toContainText('44');
  await rowOf(page, 1).locator('[data-role="guest"]').click();
  await chip(page, 'Guests').click();
  await expect(rows(page)).toHaveCount(1);
  await expect(panel(page).locator('[data-guest-note]')).toHaveText(GUEST_LINE);
  await expect(panel(page).locator('[data-block-note]')).toHaveCount(0);
  await expect(quietButton(page)).toHaveCount(0);
  await expect(panel(page).getByRole('button', { name: /block/i })).toHaveCount(0);
  expect(await panel(page).innerText()).not.toMatch(MAC_PATTERN);
  expect(await noHorizontalScroll(page)).toBe(true);
});

test('quiet guests can be shown and hidden again, the choice survives a refresh, and the counts stay right', async ({ page, integration: f }) => {
  guestOn(f); seed45(f);
  for (const n of [1, 2]) f.worker.inventory.classify(actor, rowId(f, n), 'guest');
  goQuiet(f, 1);
  const reads: string[] = [];
  page.on('request', (r) => { const path = new URL(r.url()).pathname; if (r.method() === 'GET' && path.startsWith('/admin/inventory')) reads.push(path); });
  await openDevices(page, f);
  await chip(page, 'Guests').click();
  await expect(chip(page, 'Guests')).toContainText('1');
  await expect(rows(page)).toHaveCount(1);
  await expect(quietButton(page)).toHaveText('Show 1 quiet guest');
  await quietButton(page).click();
  await expect(rows(page)).toHaveCount(2);
  await expect(chip(page, 'Guests')).toContainText('2');
  await expect(quietButton(page)).toHaveText('Hide quiet guests');
  const before = reads.length;
  await panel(page).getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect.poll(() => reads.length).toBeGreaterThan(before);
  expect(reads.slice(before)).toContain('/admin/inventory/hidden');
  expect(reads.slice(before)).not.toContain('/admin/inventory');
  await expect(rows(page)).toHaveCount(2);
  // Sorting the quiet guest elsewhere and undoing it, with the quiet ones shown
  await rowOf(page, 1).locator('[data-role="adult"]').click();
  await expect(chip(page, 'Guests')).toContainText('1');
  await expect(quietButton(page)).toHaveCount(0);
  await panel(page).locator('[data-undo] button').click();
  await expect(chip(page, 'Guests')).toContainText('2');
  await expect(quietButton(page)).toHaveText('Hide quiet guests');
  await quietButton(page).click();
  await expect(rows(page)).toHaveCount(1);
  await expect(chip(page, 'Guests')).toContainText('1');
  await expect(quietButton(page)).toHaveText('Show 1 quiet guest');
  expect(await panel(page).innerText()).not.toMatch(MAC_PATTERN);
  expect(await noHorizontalScroll(page)).toBe(true);
});

test('marking a long-quiet device as guest moves it behind "Show quiet guests" at once, and Undo brings it back', async ({ page, integration: f }) => {
  guestOn(f); seed45(f);
  goQuiet(f, 3);
  await openDevices(page, f);
  await rowOf(page, 3).locator('[data-role="guest"]').click();
  await expect(chip(page, 'Guests')).toContainText('0');
  await chip(page, 'Guests').click();
  await expect(rows(page)).toHaveCount(0);
  await expect(quietButton(page)).toHaveText('Show 1 quiet guest');
  await panel(page).locator('[data-undo] button').click();
  await expect(quietButton(page)).toHaveCount(0);
  await expect(chip(page, 'To sort')).toContainText('44');
  await chip(page, 'To sort').click();
  await expect(rowOf(page, 3)).toHaveCount(1);
});

// Guards in createInventory.load()/update() for the quiet-guest view.
async function showQuiet(page: Page, f: World) {
  guestOn(f); seed45(f);
  for (const n of [1, 2]) f.worker.inventory.classify(actor, rowId(f, n), 'guest');
  goQuiet(f, 1);
  await openDevices(page, f);
  await chip(page, 'Guests').click();
  await quietButton(page).click();
  await expect(rows(page)).toHaveCount(2);
  await expect(quietButton(page)).toHaveText('Hide quiet guests');
}

test('quiet guests: a plain list answered after the choice changed is dropped', async ({ page, integration: f }) => {
  guestOn(f); seed45(f);
  for (const n of [1, 2]) f.worker.inventory.classify(actor, rowId(f, n), 'guest');
  goQuiet(f, 1);
  await openDevices(page, f);
  await chip(page, 'Guests').click();
  await expect(rows(page)).toHaveCount(1);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  let heldOne = false;
  await page.route('**/admin/inventory', async (route) => {
    if (heldOne) { await route.continue(); return; }
    heldOne = true;
    try { const response = await route.fetch(); await held; await route.fulfill({ response }); } catch { /* the page is closing */ }
  });
  await panel(page).getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect.poll(() => heldOne).toBe(true);
  await quietButton(page).click(); // the choice changes while the plain read is still out
  await expect(rows(page)).toHaveCount(2);
  release();
  await page.waitForTimeout(300);
  await expect(rows(page)).toHaveCount(2);
  await expect(quietButton(page)).toHaveText('Hide quiet guests');
});

test('quiet guests: when the guest flag goes off while they are shown, the next read returns to the plain list', async ({ page, integration: f }) => {
  await showQuiet(page, f);
  f.config.inventoryUi = { triage: true, wizard: false, installReadiness: false };
  const reads: string[] = [];
  page.on('request', (r) => { const path = new URL(r.url()).pathname; if (r.method() === 'GET' && path.startsWith('/admin/inventory')) reads.push(path); });
  await panel(page).getByRole('button', { name: 'Refresh', exact: true }).click();
  await expect.poll(() => reads).toContain('/admin/inventory');
  await expect(quietButton(page)).toHaveCount(0);
  await expect(chip(page, 'Guests')).toHaveCount(0);
  await expect(panel(page)).not.toContainText(/guest/i);
  await expect(chip(page, 'To sort')).toBeVisible();
  const settled = reads.length;
  await page.waitForTimeout(300);
  expect(reads.length, 'the fallback is one plain read, not a loop').toBe(settled);
});

test('quiet guests: a new session starts with them hidden', async ({ page, integration: f }) => {
  await showQuiet(page, f);
  await page.locator('#logout').click();
  await expect(page.locator('#status-view')).toBeHidden();
  await page.getByRole('button', { name: 'Sign in with a passkey' }).click();
  await expect(page.locator('#status-view')).toBeVisible();
  await page.locator('#tab-devices').click();
  await expect(chip(page, 'To sort')).toHaveAttribute('aria-pressed', 'true');
  await chip(page, 'Guests').click();
  await expect(rows(page)).toHaveCount(1);
  await expect(quietButton(page)).toHaveText('Show 1 quiet guest');
});
