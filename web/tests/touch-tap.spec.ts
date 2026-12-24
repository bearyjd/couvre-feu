import type { Locator, Page } from '@playwright/test';
import { enroll, openTab, test as demoTest } from './browser-fixture.ts';
import { expect, signIn, test, type World } from './bulk-fixture.ts';
import { DAYS, normalizePolicy } from '../../shared/src/router-schema.ts';

// On a touch screen the browser picks the click target when the finger lifts. When a banner moves the page during the press, the click
// lands on another button. Real touch input (CDP), and the page shows its own banner while its status read is still under way.
for (const each of [test, demoTest]) {
  each.use({ hasTouch: true, serviceWorkers: 'block' });
  each.setTimeout(60000);
}
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });
demoTest.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

const MOVED = 'The page changed while you were pressing. Nothing was sent. Choose the action again.';
const ALEX = 'Alex (fictional)';

/** Every request that is not a read, except sign-in. */
function posts(page: Page) {
  const sent: string[] = [];
  page.on('request', (request) => { const { pathname } = new URL(request.url()); if (request.method() !== 'GET' && !pathname.startsWith('/auth/')) sent.push(pathname); });
  return sent;
}

async function finger(page: Page) {
  const cdp = await page.context().newCDPSession(page);
  return {
    down: (x: number, y: number) => cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] }),
    up: () => cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }),
  };
}

type Banner = 'session-grace' | 'update-banner';
/** Starts the page's own refresh and holds the session answer: `show` lets it through with the change that shows the banner, `finish` lets the status read after it through. */
async function holdSession(page: Page, banner: Banner) {
  let release!: () => void, releaseStatus!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; }), heldStatus = new Promise<void>((resolve) => { releaseStatus = resolve; });
  await page.locator('#notice').evaluate((notice) => { (notice as HTMLElement).hidden = true; }); // the welcome text goes away by itself and would move the page too
  await page.route('**/auth/session', async (route) => {
    await held;
    const response = await route.fetch(), body = await response.json();
    await route.fulfill({ response, json: { ...body, ...(banner === 'session-grace' ? { expiresAt: Math.floor(Date.now() / 1000) + 50 } : { version: 'next-release' }) } });
  });
  await page.route('**/people', async (route) => { await heldStatus; await route.fallback(); });
  const asked = page.waitForRequest((request) => new URL(request.url()).pathname === '/auth/session');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await asked;
  return {
    show: async () => { release(); await expect(page.locator(`#${banner}`)).toBeVisible(); },
    finish: async () => { releaseStatus(); await expect(page.locator('#refresh')).toBeEnabled(); await page.waitForTimeout(500); }, // a tap that counts would be sent by now
  };
}

/** Presses `pressed` with a finger, lets the banner push `under` to the same place, and lifts the finger. */
async function pressWhileBannerMoves(page: Page, pressed: Locator, under: Locator, banner: Banner = 'session-grace') {
  await pressed.evaluate((element) => element.scrollIntoView({ block: 'center', behavior: 'instant' }));
  await page.evaluate(() => { for (const element of [document.documentElement, document.body]) element.style.setProperty('overflow-anchor', 'none'); });
  const { show, finish } = await holdSession(page, banner), touch = await finger(page);
  const from = (await pressed.boundingBox())!, to = (await under.boundingBox())!;
  const x = (Math.max(from.x, to.x) + Math.min(from.x + from.width, to.x + to.width)) / 2, y = from.y + from.height / 2, shift = y - (to.y + to.height / 2);
  expect(shift).toBeGreaterThan(20);
  await page.locator(`#${banner}`).evaluate((element, height) => { Object.assign((element as HTMLElement).style, { boxSizing: 'border-box', height: `${height}px`, margin: '0', padding: '0', overflow: 'hidden' }); }, shift);
  await touch.down(x, y);
  await show();
  expect(await under.evaluate((button, [x, y]) => button.contains(document.elementFromPoint(x, y)), [x, y])).toBe(true); // it is now under the finger
  await touch.up();
  return finish;
}

const homeNote = (page: Page, id: string) => page.locator(`[data-tap-note="${id}"]`);

/** MOCK: Reward, Focus and two waiting time requests do not exist in the demo service. */
async function offerRequests(page: Page) {
  const now = Math.floor(Date.now() / 1000);
  await page.route((url) => url.pathname === '/people', async (route) => {
    const response = await route.fetch(), body = await response.json();
    await route.fulfill({ response, json: { ...body, rewardTime: true, focusWindow: true } });
  });
  const request = (id: string, reason: string) => ({ id, personId: 'alex', minutes: 15, reason, state: 'pending', createdAt: now, expiresAt: now + 800, decidedBy: null, decidedAt: null, grantedMinutes: null,
    allowanceUntil: null, code: null, repause: 'none', repauseOverdue: false, repauseError: null });
  await page.route((url) => url.pathname === '/time-requests', (route) => route.fulfill({ json: { links: [], requests: [request(FIRST, 'first'), request(SECOND, 'second')] } }));
}
const FIRST = '11111111-1111-4111-8111-111111111111', SECOND = '22222222-2222-4222-8222-222222222222';
const inRequest = (page: Page, id: string, name: RegExp) => page.locator(`[data-request="${id}"]`).getByRole('button', { name });
const named = (page: Page, name: string) => page.getByRole('button', { name, exact: true });

for (const banner of ['session-grace', 'update-banner'] as const) {
  demoTest(`Home: ${banner} during a press does not turn Resume into a pause`, async ({ page, demo }) => {
    await enroll(page, demo);
    const sent = posts(page);
    const finish = await pressWhileBannerMoves(page, named(page, `Resume ${ALEX} manual pause`), named(page, `Pause ${ALEX} for 30 minutes`), banner);
    await expect(homeNote(page, 'alex')).toHaveText(MOVED);
    await finish();
    expect(sent).toEqual([]);
  });
}

for (const [kind, pressed, under, line] of [
  ['Reward', (page: Page) => named(page, `Add 15 minutes of extra time for ${ALEX}`), (page: Page) => named(page, `Pause ${ALEX} for 15 minutes`), '[data-tap-note="alex"]'],
  ['Focus', (page: Page) => named(page, `Start a 15 minute focus window for ${ALEX}`), (page: Page) => named(page, `Add 15 minutes of extra time for ${ALEX}`), '[data-tap-note="alex"]'],
  ['Grant', (page: Page) => inRequest(page, SECOND, /^Grant/), (page: Page) => inRequest(page, FIRST, /^Grant/), '#time-requests .notice'],
  ['Decline', (page: Page) => inRequest(page, SECOND, /^Decline/), (page: Page) => inRequest(page, FIRST, /^Decline/), '#time-requests .notice'],
] as const) {
  demoTest(`MOCK ${kind}: a press that a banner moves onto another button sends nothing and says why`, async ({ page, demo }) => {
    await offerRequests(page);
    await enroll(page, demo);
    await expect(pressed(page)).toBeVisible();
    const sent = posts(page);
    const finish = await pressWhileBannerMoves(page, pressed(page), under(page));
    await expect(page.locator(line)).toHaveText(MOVED);
    await finish();
    expect(sent).toEqual([]);
  });
}

test('Unblock all: a press that a banner moves onto a pause button sends nothing and says why', async ({ page, integration: f }) => {
  await signIn(page, f, 'operator');
  const sent = posts(page), bulk = page.locator('#bulk-panel');
  await expect(bulk.getByRole('button', { name: 'Unblock all' })).toBeEnabled();
  const finish = await pressWhileBannerMoves(page, bulk.getByRole('button', { name: 'Unblock all' }), page.locator('[data-person="kid3"] [data-quick-pause="1800"]'));
  await expect(bulk.locator('[data-bulk-status]')).toHaveText(MOVED);
  await finish();
  expect(sent).toEqual([]);
  await expect(bulk.locator('.bulk-confirm')).toHaveCount(0);
});

test('a press on plain text that a banner moves onto a button sends nothing and says why', async ({ page, integration: f }) => {
  await signIn(page, f, 'operator');
  const sent = posts(page), card = page.locator('[data-person="pilot"]');
  await expect(card.locator('[data-control="pause"]')).toBeEnabled();
  const finish = await pressWhileBannerMoves(page, card.locator('.confirmation'), card.locator('[data-control="pause"]'));
  await expect(homeNote(page, 'pilot')).toHaveText('The tap did not start on this button. Nothing was sent. Choose the action again.');
  await finish();
  expect(sent).toEqual([]);
});

/** An active window for the pilot, so that Extra time is offered. */
async function openSchedules(page: Page, f: World) {
  f.config.schedules = { editable: true };
  f.config.scheduleClock = { timezone: 'UTC' };
  const window = { person: 'pilot', id: 'bedtime', weekdays: [...DAYS], start: '00:00', stop: '23:59' };
  f.store.run('INSERT INTO schedule_windows(person_id,id,weekdays,start,stop) VALUES(?,?,?,?,?)', window.person, window.id, window.weekdays.join(','), window.start, window.stop);
  f.router.policy = normalizePolicy({ ...f.router.policy, revision: f.router.policy.revision + 1, schedules: [window] });
  f.advance(1);
  await f.observe();
  await signIn(page, f, 'parent');
  await openTab(page, 'more');
}

test('schedule editor: Save schedule that a banner moves onto another button saves nothing and says why', async ({ page, integration: f }) => {
  await openSchedules(page, f);
  const sent = posts(page), card = page.locator('[data-schedule-person="pilot"]');
  await card.getByRole('button', { name: /Edit schedule bedtime/ }).click();
  await card.getByLabel('Start').fill('01:00');
  await card.getByLabel('Start').blur();
  const finish = await pressWhileBannerMoves(page, card.getByRole('button', { name: 'Save schedule' }), card.getByRole('button', { name: /Edit schedule bedtime/ }));
  await expect(card.locator('[data-sched-status]')).toContainText(MOVED);
  await finish();
  await expect(card.getByLabel('Start')).toHaveValue('01:00'); // the form was not opened again over the draft
  expect(sent).toEqual([]);
});

test('schedule editor: a press on the status line that a banner moves onto Save schedule is not a Save', async ({ page, integration: f }) => {
  await openSchedules(page, f);
  const sent = posts(page), card = page.locator('[data-schedule-person="pilot"]');
  await card.getByRole('button', { name: /Edit schedule bedtime/ }).click();
  const line = card.locator('[data-sched-status]');
  const finish = await pressWhileBannerMoves(page, line, card.getByRole('button', { name: 'Save schedule' }));
  await expect(line).toContainText('Nothing was sent.');
  await finish();
  expect(sent).toEqual([]);
});

demoTest('a touch tap and a keyboard or script click are still sent once each', async ({ page, demo }) => {
  await enroll(page, demo);
  const sent = posts(page), pause = named(page, `Pause ${ALEX}`), ready = async (count: number) => { await expect.poll(() => sent.length).toBe(count); await expect(pause).toBeEnabled({ timeout: 20000 }); };
  await pause.tap();
  await ready(1);
  await pause.press('Enter');
  await ready(2);
  await pause.press('Space');
  await ready(3);
  // A press that ended without a click does not hold back a click that no press belongs to, as assistive technology sends it.
  const box = (await pause.boundingBox())!;
  await page.mouse.move(box.x + 5, box.y + 5); await page.mouse.down(); await page.mouse.move(2, box.y + box.height + 60); await page.mouse.up();
  await pause.evaluate((button) => (button as HTMLButtonElement).click());
  await ready(4);
  expect(sent).toEqual(Array(4).fill('/people/alex/pause'));
});

// A space that presses no button (typed text, scrolling), or one that ended without a click, must not hold back the next Enter.
test('Enter in a text field sends the form once after a space was typed in it', async ({ page, integration: f }) => {
  await signIn(page, f, 'operator');
  await openTab(page, 'kids');
  const sent = posts(page), name = page.getByLabel('New name');
  await name.pressSequentially('Sam Fictional');
  await page.waitForTimeout(500);
  await name.press('Enter');
  await expect.poll(() => sent.filter((path) => !path.startsWith('/step-up/'))).toEqual(['/admin/children']);
  await expect(page.locator('#notice')).not.toContainText('did not start on this button');
});

demoTest('Enter or a click without a press counts after a space that pressed no button or gave no click', async ({ page, demo }) => {
  await enroll(page, demo);
  const sent = posts(page), pause = named(page, `Pause ${ALEX}`), refresh = page.locator('#refresh');
  const ready = async (count: number) => { await expect.poll(() => sent.length).toBe(count); await expect(pause).toBeEnabled({ timeout: 20000 }); };
  const body = () => page.evaluate(() => (document.activeElement as HTMLElement)?.blur());
  await body(); await page.keyboard.press('Space');
  await pause.press('Enter');
  await ready(1);
  await body(); await page.keyboard.press('Space');
  await pause.evaluate((button) => (button as HTMLButtonElement).click());
  await ready(2);
  // As some assistive technology sends it: looks like a pointer click, but no press came before it.
  await body(); await page.keyboard.press('Space');
  await pause.evaluate((button) => button.dispatchEvent(new PointerEvent('click', { bubbles: true, cancelable: true, detail: 1, pointerType: 'mouse' })));
  await ready(3);
  // The space bar goes down on one button and focus leaves it, so no click follows; the release can also happen in another window.
  for (const released of [true, false]) {
    const count = sent.length;
    await refresh.focus(); await page.keyboard.down('Space'); await pause.focus();
    if (released) await page.keyboard.up('Space');
    await page.keyboard.press('Enter');
    await ready(count + 1);
    if (!released) await page.keyboard.up('Space');
  }
  expect(sent).toEqual(Array(5).fill('/people/alex/pause'));
});
