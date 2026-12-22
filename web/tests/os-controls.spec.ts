// OS controls recorded by hand under More (ROADMAP item 13): flag osControls, counts only, and a form that never claims to show saved values.
import { test, expect, signIn, noHorizontalScroll, bumpVersion, NAMES, OUTSIDE } from './bulk-fixture.ts';
import type { World } from './bulk-fixture.ts';
import type { Page } from '@playwright/test';

const MAC_PATTERN = /[0-9a-f]{2}([:-][0-9a-f]{2}){5}/i;
const panel = (page: Page) => page.locator('#os-controls-panel');
const jump = (page: Page) => page.locator('#more-jump a[data-target="#os-controls-panel"]');
const child = (page: Page, id: string) => panel(page).locator(`[data-person="${id}"]`);
const rows = (page: Page, id: string) => child(page, id).locator('[data-row]');
const field = (page: Page, name: string) => panel(page).getByLabel(name, { exact: true });
const message = (page: Page) => panel(page).locator('[data-os-controls-status]');
const save = (page: Page) => panel(page).getByRole('button', { name: 'Save record' });
const FIELDS = ['Device', 'Platform', 'OS control', 'Install approval', 'DNS lock'];
const openMore = (page: Page) => page.locator('#tab-more').click();

async function fill(page: Page, device: string, values = { platform: 'android', osControl: 'family_link', approval: 'true', dns: 'false' }) {
  await field(page, 'Device').selectOption(device);
  await field(page, 'Platform').selectOption(values.platform);
  await field(page, 'OS control').selectOption(values.osControl);
  await field(page, 'Install approval').selectOption(values.approval);
  await field(page, 'DNS lock').selectOption(values.dns);
}
const stored = (f: World) => f.store.all<Record<string, unknown>>('SELECT device_id,platform,os_control,install_approval,dns_locked FROM device_os_controls').map((r) => ({ ...r }));

test('flag off: no request, no panel, no jump link', async ({ page, integration: f }) => {
  const paths: string[] = [];
  page.on('request', (r) => paths.push(new URL(r.url()).pathname));
  await signIn(page, f, 'operator');
  await openMore(page);
  await expect(page.locator('#about-panel')).toBeVisible();
  await expect(panel(page)).toBeHidden();
  await expect(jump(page)).toBeHidden();
  expect(paths).not.toContain('/coverage/os-controls');
});

test('nothing recorded reads as unknown, never as zero or protected; the form starts empty and says why', async ({ page, integration: f }) => {
  f.config.osControls = { enabled: true };
  await signIn(page, f, 'operator');
  await openMore(page);
  await expect(panel(page).getByRole('heading', { name: 'OS controls (entered by hand)' })).toBeVisible();
  await expect(jump(page)).toBeVisible();
  await expect(rows(page, 'pilot')).toHaveText(['1 device', 'Not recorded, so unknown: 1']);
  await expect(child(page, 'pilot').getByRole('heading')).toHaveText(NAMES.pilot);
  await expect(panel(page)).toContainText('not checked against the device');
  await expect(panel(page)).toContainText('does not show what is already recorded');
  for (const name of FIELDS) await expect(field(page, name)).toHaveValue('');
  const text = await panel(page).innerText();
  expect(text).not.toMatch(MAC_PATTERN);
  expect(text).not.toMatch(/protected|all clear|: 0\b|\b0 of/i);
  await page.setViewportSize({ width: 320, height: 640 });
  expect(await noHorizontalScroll(page)).toBe(true);
});

test('a parent records a device in their scope: counts update, the form empties, and the audit log names action and child only', async ({ page, integration: f }) => {
  f.config.osControls = { enabled: true };
  f.config.auditLog = { enabled: true };
  await signIn(page, f, 'parent');
  await openMore(page);
  await expect(rows(page, 'kid2')).toHaveText(['1 device', 'Not recorded, so unknown: 1']);
  await expect(child(page, 'kid3')).toHaveCount(0);
  await expect(field(page, 'Device').locator('option')).toHaveCount(3); // the prompt and one device for each of the two children
  await fill(page, 'd_kid2');
  await save(page).click();
  await expect(message(page)).toHaveText('Record saved for Device kid2. It is what you entered, not checked against the device.');
  await expect(rows(page, 'kid2')).toHaveText(['1 device', 'Recorded by hand: 1 of 1', 'Google Family Link: 1', 'Install approval recorded as on: 1 of 1 recorded', 'DNS lock recorded as on: 0 of 1 recorded']);
  for (const name of FIELDS) await expect(field(page, name)).toHaveValue('');
  expect(stored(f)).toEqual([{ device_id: 'd_kid2', platform: 'android', os_control: 'family_link', install_approval: 1, dns_locked: 0 }]);
  await page.reload();
  const entry = page.locator('#audit-panel li.audit-row');
  await expect(entry).toHaveCount(1);
  await expect(entry.locator('[data-what]')).toHaveText('Recorded a device OS control by hand');
  await expect(entry.locator('[data-child]')).toHaveText(NAMES.kid2);
  await expect(entry.locator('[data-result]')).toHaveText('Saved');
  await expect(entry).not.toContainText('router');
  await expect(entry).not.toContainText('Device kid2');
});

test('no control, an old record and approval off are listed as needing a look', async ({ page, integration: f }) => {
  f.config.osControls = { enabled: true };
  await signIn(page, f, 'operator');
  await openMore(page);
  await fill(page, 'd_kid2', { platform: 'ios', osControl: 'none', approval: 'false', dns: 'false' });
  await save(page).click();
  await expect(message(page)).toContainText('Record saved');
  f.store.run('UPDATE device_os_controls SET checked_at=checked_at-91*86400');
  await bumpVersion(page);
  await openMore(page);
  await expect(rows(page, 'kid2')).toHaveText(['1 device', 'Recorded by hand: 1 of 1', 'No OS control: 1', 'Install approval recorded as on: 0 of 1 recorded', 'DNS lock recorded as on: 0 of 1 recorded', 'Recorded more than 90 days ago: 1', 'Needs a look: 1']);
});

test('an incomplete form sends nothing', async ({ page, integration: f }) => {
  f.config.osControls = { enabled: true };
  const writes: string[] = [];
  page.on('request', (r) => { if (r.method() === 'PUT') writes.push(r.url()); });
  await signIn(page, f, 'operator');
  await openMore(page);
  await fill(page, 'd_kid2');
  await field(page, 'DNS lock').selectOption('');
  await save(page).click();
  await expect(field(page, 'DNS lock')).toBeFocused();
  expect(writes).toEqual([]);
});

test('a status read leaves a half-filled form alone; a device being removed is not offered', async ({ page, integration: f }) => {
  f.config.osControls = { enabled: true };
  f.store.run("INSERT INTO devices(id,person_id,label,identifier_kind,identifier,state,created_at) VALUES('d_extra','kid2','Extra','mac',?,'active',?)", OUTSIDE, f.now());
  await signIn(page, f, 'operator');
  await openMore(page);
  await field(page, 'Device').selectOption('d_kid2');
  await field(page, 'Platform').selectOption('ios');
  f.store.run("UPDATE devices SET state='removing' WHERE id='d_extra'");
  await page.evaluate(() => { document.querySelector<HTMLElement>('#os-controls-panel select')!.dataset.same = 'yes'; });
  await bumpVersion(page);
  await expect(panel(page).locator('option[value="d_extra"]')).toHaveCount(0);
  await expect(rows(page, 'kid2').first()).toHaveText('1 device');
  await expect(field(page, 'Device')).toHaveValue('d_kid2');
  await expect(field(page, 'Device')).toHaveAttribute('data-same', 'yes');
  await expect(field(page, 'Platform')).toHaveValue('ios');
});

test('refused and unanswered saves say so, keep the entries and never claim a record', async ({ page, integration: f }) => {
  f.config.osControls = { enabled: true };
  await signIn(page, f, 'operator');
  await openMore(page);
  await fill(page, 'd_kid2');
  const put = '**/coverage/os-controls/*';
  await page.route(put, (route) => route.fulfill({ status: 404, contentType: 'application/json', body: JSON.stringify({ error: { code: 'device_not_found' } }) }));
  await save(page).click();
  await expect(message(page)).toHaveText('Not saved: this device can no longer be recorded here.');
  await page.unroute(put);
  await page.route(put, (route) => route.abort());
  await save(page).click();
  await expect(message(page)).toHaveText('The service gave no clear answer, so it is not known whether the record was saved. Check the counts, or save it again.');
  await expect(message(page)).not.toContainText('device_not_found');
  await expect(field(page, 'Device')).toHaveValue('d_kid2');
  await expect(rows(page, 'kid2')).toHaveText(['1 device', 'Not recorded, so unknown: 1']);
});

test('a double click saves once, and an answer that arrives in a later session is dropped', async ({ page, integration: f }) => {
  f.config.osControls = { enabled: true };
  await signIn(page, f, 'operator');
  await openMore(page);
  await fill(page, 'd_kid2');
  let release = () => {}, writes = 0;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/coverage/os-controls/*', async (route) => { writes++; await held; await route.fulfill({ json: { ok: true } }); });
  await save(page).dblclick();
  await expect(message(page)).toHaveText('Saving...');
  expect(writes).toBe(1);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.locator('#auth-view')).toBeVisible();
  await expect(panel(page)).toBeEmpty();
  await expect(panel(page)).toBeHidden();
  // The same page signs in again, so a late answer has a new form it could wrongly empty and a new status line it could wrongly fill.
  await page.getByRole('button', { name: 'Sign in with a passkey' }).click();
  await expect(page.locator('#status-view')).toBeVisible();
  await openMore(page);
  await fill(page, 'd_kid3', { platform: 'ios', osControl: 'screen_time', approval: 'false', dns: 'true' });
  const before = await panel(page).textContent(), reads: string[] = [];
  page.on('request', (r) => { if (new URL(r.url()).pathname === '/coverage/os-controls') reads.push(r.url()); });
  const answered = page.waitForResponse('**/coverage/os-controls/*');
  release();
  expect(await (await answered).finished()).toBeNull();
  await page.waitForTimeout(500); // nothing may happen, so there is nothing to wait for: give the page time to act on the answer
  await expect(message(page)).toHaveText('');
  expect(await panel(page).textContent()).toBe(before);
  const entered = ['d_kid3', 'ios', 'screen_time', 'false', 'true'];
  for (const [i, name] of FIELDS.entries()) await expect(field(page, name)).toHaveValue(entered[i]!);
  expect(reads).toEqual([]);
});

test('the panel is emptied offline, entries included', async ({ page, context, integration: f }) => {
  f.config.osControls = { enabled: true };
  await signIn(page, f, 'operator');
  await openMore(page);
  await field(page, 'Platform').selectOption('ios');
  await context.setOffline(true);
  await expect(panel(page)).toBeHidden();
  await expect(panel(page)).toBeEmpty();
  await context.setOffline(false);
  await expect(child(page, 'pilot')).toBeVisible();
  await expect(field(page, 'Platform')).toHaveValue('');
});

test('a failed read shows no numbers', async ({ page, integration: f }) => {
  f.config.osControls = { enabled: true };
  await page.route('**/coverage/os-controls', (route) => route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { code: 'service_unavailable' } }) }));
  await signIn(page, f, 'operator');
  await openMore(page);
  await expect(panel(page)).toContainText('The records could not be loaded, so what is recorded is unknown.');
  await expect(panel(page).locator('[data-person]')).toHaveCount(0);
});
