import { test, expect, enroll } from './browser-fixture.ts';
import type { Page, Browser } from '@playwright/test';
import { randomUUID } from 'node:crypto';
import { INITIAL_POLICY } from '../../service/src/fixtures.ts';
import { policyJSON, normalizePolicy } from '../../shared/src/router-schema.ts';

test.use({ serviceWorkers: 'block' });
test.setTimeout(60000); // child and parent poll every 5 seconds
const bryn = { id: 'bryn', displayName: 'Bryn (fictional)', role: 'parent' as const, personIds: ['alex'], permissionVersion: '1' };

/** Removes the fixture's always-active schedule so only manual pauses can block Alex. */
function clearSchedules(demo: Parameters<Parameters<typeof test>[2]>[0]['demo']) {
  const open = policyJSON(normalizePolicy({ ...INITIAL_POLICY, schedules: [] }));
  demo.store.run('UPDATE service_state SET desired_json=? WHERE singleton=1', open);
  demo.router.store.run('UPDATE fake_state SET policy=? WHERE singleton=1', open);
  demo.router.tick();
}
async function childPage(browser: Browser) {
  // A separate context: no cookies, no passkey, no account.
  const context = await browser.newContext({ serviceWorkers: 'block' });
  return { page: await context.newPage(), context };
}
async function createLink(page: Page) {
  await page.getByRole('button', { name: 'Create request link for Alex (fictional)' }).click();
  const input = page.locator('.request-link input');
  await expect(input).toBeVisible();
  return input.inputValue();
}

test('child asks for time, parent approves, the pause ends, and the child sees the approval', async ({ page, browser, demo }) => {
  clearSchedules(demo);
  await enroll(page, demo, 'bryn');
  const pauseOp = demo.policy.mutate(bryn, 'alex', 'pause', { until: 0 }, demo.policy.people(bryn).revisionToken!, randomUUID());
  expect(pauseOp.status).toBeLessThan(400);
  await expect.poll(() => demo.router.observe().policy.pauses.length).toBe(1);

  const url = await createLink(page);
  expect(url).toMatch(/\/request\.html#[A-Za-z0-9_-]{43}$/);
  const { page: child, context } = await childPage(browser);
  try {
    await child.goto(url);
    await expect(child.getByRole('heading', { name: 'Ask for more time' })).toBeVisible();
    await child.getByLabel('30 minutes').check();
    await child.getByLabel(/Why\?/).fill('<b>homework</b>');
    await child.getByRole('button', { name: 'Send request' }).click();
    await expect(child.locator('#child-state')).toContainText('Waiting for a parent');
    expect(await context.cookies()).toEqual([]);

    const card = page.locator('.time-request');
    await expect(card).toContainText('Alex (fictional) asks for 30 minutes');
    await expect(card).toContainText('<b>homework</b>');
    expect(await card.locator('b').count()).toBe(0);
    await page.getByRole('button', { name: 'Grant 30 minutes for Alex (fictional)' }).click();
    await expect(page.locator('.time-request-history')).toContainText('Granted until');
    await expect(page.locator('.time-request')).toHaveCount(0);

    await expect(child.locator('#child-state')).toContainText('Approved: 30 minutes', { timeout: 15000 });
    await expect.poll(() => demo.router.observe().policy.pauses.length).toBe(0);
    await expect(child.locator('#child-form')).toBeHidden();
  } finally { await context.close(); }
});

test('approval during a schedule block says it is not supported yet on both sides', async ({ page, browser, demo }) => {
  await enroll(page, demo, 'bryn');
  const url = await createLink(page);
  const { page: child, context } = await childPage(browser);
  try {
    await child.goto(url);
    await child.getByRole('button', { name: 'Send request' }).click();
    await expect(page.locator('.time-request')).toContainText('asks for 15 minutes');
    await page.getByRole('button', { name: 'Grant 15 minutes for Alex (fictional)' }).click();
    await expect(page.locator('#time-requests .notice')).toContainText('Not supported yet: schedules cannot be overridden');
    await expect(child.locator('#child-state')).toContainText('Not supported yet', { timeout: 15000 });
    expect(demo.router.observe().policy.pauses).toEqual([]);
  } finally { await context.close(); }
});

test('turning a link off invalidates it for the child', async ({ page, browser, demo }) => {
  await enroll(page, demo, 'bryn');
  const url = await createLink(page);
  const { page: child, context } = await childPage(browser);
  try {
    await child.goto(url);
    await expect(child.locator('#child-form')).toBeVisible();
    await page.getByRole('button', { name: 'Turn off request link for Alex (fictional)' }).click();
    await expect(page.locator('.request-link')).toContainText('no link');
    await expect(child.locator('#child-state')).toContainText('not active', { timeout: 15000 });
    await expect(child.locator('#child-form')).toBeHidden();
  } finally { await context.close(); }
});

test('an approved request whose grant was ended by a pause says the time has ended on both sides', async ({ page, browser, demo }) => {
  clearSchedules(demo);
  await enroll(page, demo, 'bryn');
  const url = await createLink(page);
  const { page: child, context } = await childPage(browser);
  try {
    await child.goto(url);
    await child.getByRole('button', { name: 'Send request' }).click();
    await page.getByRole('button', { name: 'Grant 15 minutes for Alex (fictional)' }).click();
    await expect(page.locator('.time-request-history')).toContainText('Granted until');
    await expect(child.locator('#child-state')).toContainText('Approved: 15 minutes', { timeout: 15000 });
    // A pause during a router grant keeps the request approved but with code grant_ended.
    demo.store.run("UPDATE time_requests SET decision_code='grant_ended' WHERE state='approved'");
    await expect(child.locator('#child-state')).toHaveText(/^A parent paused access, so the extra time has ended\./, { timeout: 15000 });
    await expect(child.locator('#child-state')).not.toContainText('Approved');
    await expect(page.locator('.time-request-history')).toContainText('the extra time has ended', { timeout: 15000 });
    await expect(page.locator('.time-request-history')).not.toContainText('Granted until');
  } finally { await context.close(); }
});

// The child page shows remaining time from the server's Date header and the deadline fields, never from this device's clock.
async function mockStatus(child: Page, status: Record<string, unknown>, serverNow: number) {
  await child.route('**/child/status', (route) => route.fulfill({
    status: 200, contentType: 'application/json', headers: { Date: new Date(serverNow * 1000).toUTCString() },
    body: JSON.stringify({ state: 'none', minutes: null, grantedMinutes: null, allowanceUntil: null, createdAt: null, expiresAt: null, code: null, canRequest: false, retryAfter: 0, ...status }),
  }));
}
const TOKEN = 'A'.repeat(43);

test('child page counts remaining time from server time, not the device clock', async ({ browser, demo }) => {
  const { page: child, context } = await childPage(browser);
  try {
    // The device clock is a year off; the text must follow the server's Date header.
    await child.clock.install({ time: new Date('2030-01-01T00:00:00Z') });
    const base = 1_800_000_000;
    await mockStatus(child, { state: 'pending', minutes: 30, expiresAt: base + 600 }, base);
    await child.goto(`${demo.origin}/request.html#${TOKEN}`);
    await expect(child.locator('#child-state')).toContainText('A parent will see this');
    await expect(child.locator('#child-state')).toContainText('stays open for about 10 minutes more');
    if (process.env.CF_SHOTS) await child.screenshot({ path: `${process.env.CF_SHOTS}/pending.png` });
    await child.unroute('**/child/status');
    await mockStatus(child, { state: 'approved', grantedMinutes: 30, allowanceUntil: base + 1500 }, base);
    await child.clock.fastForward(6000);
    await expect(child.locator('#child-state')).toContainText('Approved: 30 minutes');
    await expect(child.locator('#child-state')).toContainText('About 25 minutes left.');
    if (process.env.CF_SHOTS) await child.screenshot({ path: `${process.env.CF_SHOTS}/approved.png` });
    await child.unroute('**/child/status');
    await mockStatus(child, { state: 'approved', grantedMinutes: 30, allowanceUntil: base - 5 }, base);
    await child.clock.fastForward(6000);
    await expect(child.locator('#child-state')).toContainText('The extra time is about to end.');
  } finally { await context.close(); }
});

test('child page shows the focus notice in place of "Not supported" and ignores a missing, bad or past end time', async ({ browser, demo }) => {
  const { page: child, context } = await childPage(browser);
  try {
    await child.clock.install({ time: new Date('2030-01-01T00:00:00Z') });
    const base = 1_800_000_000, state = child.locator('#child-state');
    const NOTICE = /^Paused for focus until \d{1,2}:\d{2}(\s?[AP]M)?, a parent decides\./;
    await mockStatus(child, { state: 'unsupported', code: 'schedule_override_unsupported', focusUntil: base + 1800, canRequest: true }, base);
    await child.goto(`${demo.origin}/request.html#${TOKEN}`);
    await expect(state).toHaveText(NOTICE);
    await expect(state).not.toContainText('Not supported');
    await expect(child.locator('#child-form')).toBeVisible();
    const next = async (status: Record<string, unknown>) => {
      await child.unroute('**/child/status');
      await mockStatus(child, status, base);
      await child.clock.fastForward(6000);
    };
    await next({ state: 'pending', minutes: 30, expiresAt: base + 600, focusUntil: base + 1800 });
    await expect(state).toContainText('Waiting for a parent');
    await expect(state).toHaveText(NOTICE);
    if (process.env.CF_SHOTS) await child.screenshot({ path: `${process.env.CF_SHOTS}/focus-pending.png` });
    await next({ focusUntil: base + 1800, canRequest: true });
    await expect(state).toContainText('Choose how much time');
    await expect(state).toHaveText(NOTICE);
    if (process.env.CF_SHOTS) await child.screenshot({ path: `${process.env.CF_SHOTS}/focus-ask.png` });
    // An earlier grant that is over must not sit next to the notice as if it still applied.
    await next({ state: 'approved', grantedMinutes: 15, allowanceUntil: base - 60, focusUntil: base + 1800 });
    // The previous render also matches the checks below; the form hides only once this status is drawn.
    await expect(child.locator('#child-form')).toBeHidden();
    await expect(state).not.toContainText('Approved');
    await expect(state).toHaveText(NOTICE);
    // Missing (older service), malformed or past: the page reads as before.
    let minutes = 10;
    for (const extra of [{}, { focusUntil: null }, { focusUntil: 'soon' }, { focusUntil: base }]) {
      await next({ state: 'pending', minutes: 30, expiresAt: base + 60 * ++minutes, ...extra });
      await expect(state).toContainText(`about ${minutes} minutes more`);
      await expect(state).not.toContainText('Paused for focus');
    }
    await next({ state: 'unsupported', code: 'schedule_override_unsupported' });
    await expect(state).toContainText('Not supported yet');
  } finally { await context.close(); }
});

test('at night the child page promises no answer and says to ask in the morning once a request expired; the daytime text is unchanged', async ({ browser, demo }) => {
  const { page: child, context } = await childPage(browser);
  try {
    // The device clock says noon: only the field from the service makes it night.
    await child.clock.install({ time: new Date('2030-01-01T17:00:00Z') });
    const base = 1_800_000_000, state = child.locator('#child-state');
    const next = async (status: Record<string, unknown>) => {
      await child.unroute('**/child/status');
      await mockStatus(child, status, base);
      await child.clock.fastForward(6000);
    };
    await mockStatus(child, { state: 'pending', minutes: 30, expiresAt: base + 600, quietHours: true }, base);
    await child.goto(`${demo.origin}/request.html#${TOKEN}`);
    await expect(state).toHaveText('Waiting for a parent. It is night-time, so a parent may not see this in time. You asked for 30 minutes. This request stays open for about 10 minutes more.');
    if (process.env.CF_SHOTS) await child.screenshot({ path: `${process.env.CF_SHOTS}/night-pending.png` });
    await next({ state: 'expired', minutes: 30, canRequest: true, quietHours: true });
    await expect(state).toHaveText('Nobody answered. Please ask a parent in the morning.');
    await expect(child.locator('#child-form')).toBeVisible();
    if (process.env.CF_SHOTS) await child.screenshot({ path: `${process.env.CF_SHOTS}/night-expired.png` });
    // Missing (older service, or daytime) or malformed: the page reads as before.
    for (const extra of [{}, { quietHours: null }, { quietHours: 'yes' }, { quietHours: false }]) {
      await next({ state: 'pending', minutes: 30, expiresAt: base + 600, ...extra });
      await expect(state).toHaveText('Waiting for a parent. A parent will see this. You asked for 30 minutes. This request stays open for about 10 minutes more.');
      await next({ state: 'expired', minutes: 30, canRequest: true, ...extra });
      await expect(state).toHaveText('Nobody answered in time. You can ask again.');
    }
  } finally { await context.close(); }
});

test('when nobody can decide, the child page says to ask a parent directly, offers no form, and recovers by itself', async ({ browser, demo }) => {
  const { page: child, context } = await childPage(browser);
  try {
    await child.clock.install({ time: new Date('2030-01-01T17:00:00Z') });
    const base = 1_800_000_000, state = child.locator('#child-state'), form = child.locator('#child-form');
    const DIRECT = 'Requests cannot be answered here right now. Ask a parent directly.';
    const next = async (status: Record<string, unknown>) => {
      await child.unroute('**/child/status');
      await mockStatus(child, status, base);
      await child.clock.fastForward(6000);
    };
    await mockStatus(child, { canRequest: true, askDirectly: true }, base);
    await child.goto(`${demo.origin}/request.html#${TOKEN}`);
    await expect(state).toHaveText(DIRECT);
    await expect(form).toBeHidden();
    if (process.env.CF_SHOTS) await child.screenshot({ path: `${process.env.CF_SHOTS}/ask-directly.png` });
    for (const [status, text] of [
      [{ state: 'declined', canRequest: true }, `Not this time. A parent said no. ${DIRECT}`],
      [{ state: 'pending', minutes: 15, expiresAt: base + 600, quietHours: true }, DIRECT],
      [{ state: 'apply_failed', canRequest: true }, 'A parent approved, but the change could not be applied. Please ask a parent directly.'],
      [{ state: 'expired', canRequest: true, quietHours: true }, DIRECT],
      [{ state: 'cancelled', retryAfter: 200 }, DIRECT],
    ] as const) {
      // Several rows expect the same text. Draw a different one first, so no row can pass on what the row before it left.
      await next({ canRequest: true });
      await expect(state).toHaveText('Choose how much time you would like to ask for.');
      await expect(form).toBeVisible();
      await next({ ...status, askDirectly: true });
      await expect(state).toHaveText(text);
      await expect(form).toBeHidden();
    }
    await next({ state: 'approved', grantedMinutes: 30, allowanceUntil: base + 1500, canRequest: true, askDirectly: true });
    await expect(state).toHaveText(new RegExp(`^Approved: 30 minutes, .*${DIRECT}$`));
    await next({ focusUntil: base + 1800, canRequest: true, askDirectly: true });
    await expect(state).toHaveText(/^Paused for focus until .* a parent decides\. Requests cannot be answered here right now\. Ask a parent directly\.$/);
    await next({ canRequest: true });
    await expect(state).toHaveText('Choose how much time you would like to ask for.');
    await expect(form).toBeVisible();
  } finally { await context.close(); }
});

test('a real request made at night by the service clock expires with the morning text', async ({ page, browser, demo }) => {
  await enroll(page, demo, 'bryn');
  const url = await createLink(page);
  // 07:00 UTC is 02:00 or 03:00 in New York all year.
  const now = Date.now() / 1000;
  demo.advanceRouterClock(Math.ceil(((7 * 3600 - now % 86400) + 86400) % 86400));
  const { page: child, context } = await childPage(browser);
  try {
    await child.goto(url);
    await child.getByRole('button', { name: 'Send request' }).click();
    await expect(child.locator('#child-state')).toContainText('a parent may not see this in time');
    demo.advanceRouterClock(901);
    await expect(child.locator('#child-state')).toHaveText('Nobody answered. Please ask a parent in the morning.', { timeout: 15000 });
  } finally { await context.close(); }
});
