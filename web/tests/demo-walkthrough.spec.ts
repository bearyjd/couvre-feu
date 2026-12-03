import { test, expect, KID_PHONE_MAC, NEW_DEVICE_MAC, NEW_DEVICE_HOSTNAME, NTFY_TOKEN } from './walkthrough-fixture.ts';
import type { Seen } from './walkthrough-fixture.ts';
import { latestDigestSlot } from '../../service/src/digest.ts';
import { dispatchPending, signIn } from './bulk-fixture.ts';
import { browserAPI, openTab } from './browser-fixture.ts';

/*
 * Unattended demo walkthrough (loop item 0): the story a parent sees, end to end, with fictional data only and loopback-only networking.
 *
 * WHAT RUNS: the real service routes, policy/worker/inventory/push code and the real PWA, against the in-process router transport used by
 * the integration specs and a fake ntfy HTTP server on 127.0.0.1. The test plays the router dispatcher (dispatchPending).
 *
 * GAPS (steps left out or reduced; nothing in service or router behaviour was changed for this spec):
 *  - `npm run demo:start` + `demo:router` (the FakeRouter demo) cannot add a child or device, grant Extra time, edit schedules or preview the
 *    digest: those routes exist only on the real-router integration path, so this spec uses the integration stack, not demo-router.
 *  - One admin account ("Test operator") plays the parent: the digest preview and Notifications panel are admin-only.
 *  - The digest preview reports the last FULL week, so the spec moves step 3's pause into that week in the database and asserts pauses = 1.
 *  - The scheduled weekly digest push is not run (it needs a Sunday 18:00 New York slot); only the new-device alert push and the test push are.
 *  - The new-device alert comes from a scripted inventory poll, not from a router observing a phone.
 *  - Nothing here proves a push reached a phone, or any behaviour on a real router.
 */
const CHILD = 'Robin Testfield';
test.setTimeout(120000);

// Header names a plain fetch (Node 22 locally, Node 26 in CI) and ntfy's own Title/Click/Authorization send. sec-fetch-* is matched by prefix and
// accept-language is listed because newer undici versions may add them; anything else (a Tags or X-* header, a cookie) must fail the check.
const ALLOWED_HEADERS = new Set(['accept', 'accept-encoding', 'accept-language', 'authorization', 'click', 'connection', 'content-length', 'content-type', 'host', 'title', 'user-agent']);
const MAC_ANY_FORM = /[0-9a-f]{2}([:-]?)[0-9a-f]{2}(\1[0-9a-f]{2}){4}/i;

/** Everything the push server saw must be content-free: fixed link, only known headers, no identifier in any form, the token only in Authorization. */
function expectContentFree(push: Seen, origin: string) {
  expect(push.click).toBe(`${origin}/`);
  const stray = Object.keys(push.headers).filter((name) => !ALLOWED_HEADERS.has(name) && !/^sec-fetch-[a-z]+$/.test(name));
  expect(stray).toEqual([]);
  expect(push.headers.authorization).toBe(`Bearer ${NTFY_TOKEN}`);
  const { authorization, ...rest } = push.headers;
  void authorization;
  const wire = JSON.stringify({ ...push, headers: rest });
  expect(wire).not.toContain(NTFY_TOKEN);
  expect(wire).not.toMatch(MAC_ANY_FORM);
  expect(wire).not.toMatch(/robin/i);
  expect(wire).not.toContain('192.0.2.');
  for (const forbidden of [NEW_DEVICE_HOSTNAME, 'guest-gadget', 'testfield', 'new_device', 'Explicit test']) expect(wire.toLowerCase()).not.toContain(forbidden.toLowerCase());
}

test('a parent sets up a child, controls time, and is alerted to a new device', async ({ page, walk }, testInfo) => {
  const f = walk.world;
  const shot = (name: string) => page.screenshot({ path: testInfo.outputPath(name + '.png') });
  const refresh = () => page.getByRole('button', { name: 'Refresh status' }).click();
  const queued = () => expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  const MAC_LIKE = /[0-9a-f]{2}(?::[0-9a-f]{2}){5}/i;

  await test.step('1 bootstrap a fictional parent with a passkey', async () => {
    await signIn(page, f, 'operator');
    await expect(page.locator('#status-view')).toBeVisible();
    await shot('01-signed-in');
  });

  const panel = page.locator('#children-panel');
  let card = page.locator('[data-person]').filter({ hasText: CHILD });
  await test.step('2 add a child and one device', async () => {
    await openTab(page, 'kids');
    await panel.getByLabel('New name').fill(CHILD);
    await panel.getByRole('button', { name: 'Add', exact: true }).click();
    const child = panel.locator('[data-entry]').filter({ hasText: CHILD });
    await expect(child).toContainText('Child · 0 devices');
    await child.getByRole('button', { name: `Add device to ${CHILD}` }).click();
    await child.getByLabel(`New device name for ${CHILD}`).fill('Robin phone');
    await child.getByLabel(`Wi-Fi address (MAC) for ${CHILD}`).fill(KID_PHONE_MAC);
    await child.getByRole('button', { name: 'Add device', exact: true }).click();
    await queued();
    await dispatchPending(f);
    await refresh();
    await expect(child).toContainText('Child · 1 device');
    await expect(child.locator('[data-device]').filter({ hasText: 'Robin phone' }).locator('[data-status="on_router"]')).toHaveText('On the router');
    expect(await child.innerText()).not.toMatch(MAC_LIKE);
    await shot('02-child-and-device');
  });

  await test.step('3 pause, then resume', async () => {
    await openTab(page, 'home');
    await expect(card).toContainText('Router confirmed');
    await expect(card.locator('.reasons')).toContainText('No manual pause');
    await card.getByRole('button', { name: `Pause ${CHILD}`, exact: true }).click();
    await queued();
    await expect(page.locator('#notice')).toContainText('Pause pending');
    await dispatchPending(f);
    await refresh();
    await expect(card.locator('.reasons')).toContainText('Paused until you resume');
    await shot('03-paused');
    await card.getByRole('button', { name: `Resume ${CHILD} manual pause` }).click();
    await queued();
    await dispatchPending(f);
    await refresh();
    await expect(card.locator('.reasons')).toContainText('No manual pause');
    await shot('04-resumed');
  });

  await test.step('4 grant extra time', async () => {
    await card.getByRole('button', { name: `Add 15 minutes of extra time for ${CHILD}` }).click();
    await queued();
    await expect(card.locator('[data-reward-status]')).toContainText('No extra time yet');
    await dispatchPending(f);
    await refresh();
    await expect(card.locator('[data-reward-status]')).toContainText(/^Extra time until .+ \(unverified on this router\)\.$/);
    await shot('05-extra-time');
  });

  await test.step('5 apply an age-band template schedule', async () => {
    await openTab(page, 'more');
    const editor = page.locator('#schedule-editor');
    await editor.getByRole('button', { name: `Add a schedule for ${CHILD}`, exact: true }).click();
    await editor.getByLabel('Age band (optional)').selectOption('13to15:schoolNight');
    await expect(editor.locator('[data-template-note]')).toHaveText('Filled from 13 to 15, school nights. Nothing is saved until you press Save.');
    await expect(editor.locator('[data-preview]')).toContainText('Sun 21:30 → Mon 07:00');
    await shot('06-template-filled');
    await editor.getByRole('button', { name: 'Save schedule' }).click();
    await queued();
    await dispatchPending(f);
    const row = editor.locator('[data-schedule-id="window_1"]');
    await expect(row).toContainText('Mon, Tue, Wed, Thu, Sun · 21:30 → 07:00 (next day)');
    await shot('07-schedule-saved');
  });

  await test.step('6 weekly digest preview (admin)', async () => {
    // The preview counts the last FULL week, so move step 3's pause into the middle of that window (DST-aware slots from the service).
    const end = latestDigestSlot(f.now()), start = latestDigestSlot(end - 1);
    f.store.run("UPDATE operations SET created_at=? WHERE action='pause'", Math.floor((start + end) / 2));
    await page.reload();
    await openTab(page, 'more');
    const digest = page.locator('#digest-preview-panel');
    await expect(digest.getByRole('heading', { name: 'Weekly digest preview' })).toBeVisible();
    await expect(digest.locator('[data-period]')).toContainText('Last full week:');
    await expect(digest.locator('[data-count="pauses"]')).toHaveText('1');
    for (const name of ['requests', 'grants']) await expect(digest.locator(`[data-count="${name}"]`)).toHaveText('0');
    await digest.scrollIntoViewIfNeeded();
    await shot('08-digest-preview');
  });

  await test.step('7 a new device raises a content-free push', async () => {
    expect(walk.ntfy.seen).toHaveLength(0);
    const at = f.now();
    const poll = (devices: { mac: string; ipv4: string[]; hostname: string | null; source: 'both' }[], time: number) =>
      f.worker.inventory.ingest({ inventory_version: 1, generation: f.config.router.generation, routerTime: time, devices, truncated: false, errors: [] }, time);
    const known = { mac: KID_PHONE_MAC, ipv4: ['192.0.2.20'], hostname: 'robin-phone', source: 'both' as const };
    poll([known], at - 120);
    poll([known, { mac: NEW_DEVICE_MAC, ipv4: ['192.0.2.77'], hostname: NEW_DEVICE_HOSTNAME, source: 'both' }], at);
    await walk.notifications.tick();
    expect(walk.ntfy.seen).toHaveLength(1);
    const [push] = walk.ntfy.seen;
    expect(push.method).toBe('POST');
    expect(push.url).toBe('/couvre_demo_topic_000000001');
    expect(push.title).toBe('Couvre-feu');
    expect(push.body).toBe('New alert. Open the app to see it.');
    expectContentFree(push, walk.origin);
    await walk.notifications.tick();
    expect(walk.ntfy.seen).toHaveLength(1);
    await openTab(page, 'alerts');
    const feed = page.locator('#parent-alert-feed');
    await page.getByRole('button', { name: 'Refresh status' }).click();
    await expect(feed).toContainText('New device on the network');
    await expect(feed).toContainText('1 new device appeared on the network.');
    const text = await feed.innerText();
    expect(text).not.toMatch(MAC_LIKE);
    expect(text).not.toContain(NEW_DEVICE_HOSTNAME);
    await shot('09-new-device-alert');
  });

  await test.step('8 Notifications panel and the service-side test push', async () => {
    await openTab(page, 'more');
    const notify = page.locator('#push-settings-panel');
    await expect(notify.locator('[data-provider]')).toHaveText('ntfy: set up');
    await expect(notify.getByRole('button', { name: 'Send test push' })).toBeEnabled();
    await notify.scrollIntoViewIfNeeded();
    await shot('10-notifications-panel');
    // The button itself is the gap below, so the same route is driven the way the service accepts it (JSON body, CSRF header).
    const sent = await browserAPI(page, '/push/test', {});
    expect(sent.status).toBe(200);
    expect(sent.body.result).toBe('sent_to_push_service');
    expect(walk.ntfy.seen).toHaveLength(2);
    expect(walk.ntfy.seen[1].body).toBe('Test notification. Nothing needs your attention.');
    expectContentFree(walk.ntfy.seen[1], walk.origin);
  });
  expect(walk.logs).toEqual([]);
});

// KNOWN PRODUCT BUG (not fixed here): the PWA's "Send test push" button POSTs without Content-Type: application/json (web/public/push-settings.js
// call()), and the service answers 415 json_required (service/src/http.ts body()), so the panel says "The test could not be sent" on the real
// service. push-settings.spec.ts mocks the route and cannot see it. This test pins today's behaviour and turns red when the button is fixed;
// the fix PR then switches it to the success assertions (200 sent_to_push_service, "Sent to push service", one content-free ntfy request).
test('BUG PIN: the Send test push button gets 415 json_required and nothing reaches ntfy', async ({ page, walk }) => {
  await signIn(page, walk.world, 'operator');
  await openTab(page, 'more');
  const notify = page.locator('#push-settings-panel');
  const [response] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith('/push/test') && r.request().method() === 'POST'),
    notify.getByRole('button', { name: 'Send test push' }).click(),
  ]);
  expect(response.status()).toBe(415);
  expect((await response.json()).error).toMatchObject({ code: 'json_required' });
  await expect(notify.locator('[data-test-status]')).toHaveText('The test could not be sent');
  expect(walk.ntfy.seen).toHaveLength(0);
});
