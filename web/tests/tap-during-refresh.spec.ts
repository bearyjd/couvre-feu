import type { Locator, Page, Route } from '@playwright/test';
import { enroll, holdRefresh, openTab, pressAcross, tap, test as demoTest } from './browser-fixture.ts';
import { dispatchPending, expect, signIn, test, type World } from './bulk-fixture.ts';
import { normalizePolicy } from '../../shared/src/router-schema.ts';

// A tap on a control that changes access, made while the page's own status refresh is under way: sent once, or refused in words.
// The Reward, Focus and time request routes do not exist in the demo, so those answers come from the test (MOCK); the rest is the real demo service.
demoTest.use({ serviceWorkers: 'block' });
demoTest.setTimeout(60000);
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'wait' }); });
demoTest.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'wait' }); });

const ALEX = 'Alex (fictional)', CHANGE = /^\/(people|bulk)\/|^\/step-up\//;
type Body = { revisionToken: string; people: Array<Record<string, unknown> & { id: string }> };

function changes(page: Page) {
  const sent: string[] = [];
  page.on('request', (request) => { const { pathname } = new URL(request.url()); if (request.method() === 'POST' && CHANGE.test(pathname)) sent.push(pathname); });
  return sent;
}

/** MOCK: turns on the Reward and Focus buttons and one grant in force; `patch` edits each status answer. */
async function offerAll(page: Page) {
  const world: { patch: (body: Body) => void; grant: Record<string, unknown> } = { patch: () => {}, grant: {} };
  const now = Math.floor(Date.now() / 1000);
  await page.route((url) => url.pathname === '/people', async (route) => {
    const response = await route.fetch(), body = await response.json();
    body.rewardTime = true; body.focusWindow = true;
    world.patch(body);
    await route.fulfill({ response, json: body });
  });
  await page.route((url) => url.pathname === '/time-requests', (route) => route.fulfill({ json: { links: [], requests: [{
    id: '11111111-1111-4111-8111-111111111111', personId: 'alex', minutes: 30, reason: null, state: 'approved', createdAt: now - 60, expiresAt: now + 800, decidedBy: 'bryn',
    decidedAt: now - 10, grantedMinutes: 30, allowanceUntil: now + 1800, code: null, repause: 'none', repauseOverdue: false, repauseError: null, ...world.grant }] } }));
  await page.route(/\/people\/alex\/(reward|focus)$/, (route: Route) => route.fulfill({ status: 409, json: { error: { code: 'operation_in_progress', message: 'Busy.' } } }));
  return world;
}

const nextList = (page: Page) => page.waitForResponse((response) => new URL(response.url()).pathname === '/time-requests');

const CONTROLS = [
  ['Pause', `Pause ${ALEX}`, 'pause'],
  ['Quick pause', `Pause ${ALEX} for 15 minutes`, 'pause'],
  ['Resume', `Resume ${ALEX} manual pause`, 'resume'],
  ['Reward', `Add 15 minutes of extra time for ${ALEX}`, 'reward'],
  ['Focus', `Start a 15 minute focus window for ${ALEX}`, 'focus'],
  ['End extra time on the request card', `End extra time for ${ALEX}`, 'pause'],
] as const;

for (const [kind, name, action] of CONTROLS) {
  demoTest(`${kind}: a tap during a background refresh is sent once`, async ({ page, demo }) => {
    await offerAll(page);
    await enroll(page, demo);
    const sent = changes(page), control = page.getByRole('button', { name, exact: true });
    await expect(control).toBeVisible();
    const release = await holdRefresh(page);
    try {
      const again = await tap(page, control);
      await expect(control).toBeDisabled(); // the tap is seen at once
      await again();
      expect(sent).toEqual([]);
    } finally { release(); }
    await expect.poll(() => sent).toEqual([`/people/alex/${action}`]);
    await expect(page.locator('#refresh')).toBeEnabled();
    expect(sent).toHaveLength(1);
  });

  demoTest(`${kind}: a press that a finished refresh overlaps is sent once`, async ({ page, demo }) => {
    const world = await offerAll(page);
    await enroll(page, demo);
    const sent = changes(page), control = page.getByRole('button', { name, exact: true });
    await expect(control).toBeVisible();
    const isEnd = kind.startsWith('End');
    // The card reads its list every 5 seconds: press shortly before a read, so that it lands within the press.
    if (isEnd) { await nextList(page); await page.waitForTimeout(3500); }
    // Any new text in the status redraws the card; the revision stays the same.
    world.patch = (body) => { body.people[0].scheduleExplanation = 'Read again.'; };
    world.grant = { decidedBy: 'jd' };
    await pressAcross(page, control, async () => {
      const list = isEnd ? nextList(page) : undefined;
      const release = await holdRefresh(page);
      release();
      await expect(page.locator('#refresh')).toBeEnabled();
      await list;
      await page.waitForTimeout(100); // the page has handled the answers
    });
    await expect.poll(() => sent).toEqual([`/people/alex/${action}`]);
    await expect(page.locator('#people')).toContainText('Read again.'); // the redraw was only put off
  });
}

const CHANGED = 'The revision or your permissions changed. Nothing was sent.';
const pauseAlex = (page: Page) => page.getByRole('button', { name: `Pause ${ALEX}`, exact: true });
const note = (page: Page) => page.locator('[data-tap-note="alex"]');
/** Where the page says what became of the tap. */
const said = (page: Page, kind: string) => kind.startsWith('End') ? page.locator('#time-requests .notice')
  : kind === 'Reward' ? page.locator('[data-reward-status="alex"]') : kind === 'Focus' ? page.locator('[data-focus-status="alex"]') : note(page);

for (const [kind, name] of CONTROLS) {
  demoTest(`${kind}: a change by someone else during the wait sends nothing and says why`, async ({ page, demo }) => {
    await offerAll(page);
    await enroll(page, demo);
    const sent = changes(page), control = page.getByRole('button', { name, exact: true });
    await expect(control).toBeVisible();
    const release = await holdRefresh(page);
    try { await tap(page, control); demo.router.localAdvance(); } finally { release(); }
    await expect(said(page, kind)).toContainText(CHANGED);
    await expect(control).toBeEnabled();
    expect(sent).toEqual([]);
  });
}

/** Holds the control down while someone else makes a change and one refresh brings it to the page; `seconds` is how long the page thinks the hold lasts. */
async function holdAcrossChange(page: Page, control: Locator, seconds: number, change: () => unknown) {
  await pressAcross(page, control, async () => {
    await change();
    await page.evaluate((ms) => { const real = Date.now; Date.now = () => real() + ms; }, seconds * 1000);
    const release = await holdRefresh(page);
    release();
    await expect(page.locator('#refresh')).toBeEnabled();
  });
}

for (const [kind, name] of CONTROLS.filter(([kind]) => ['Pause', 'Reward', 'Focus'].includes(kind))) {
  demoTest(`${kind}: a change that arrives while the button is held down is not taken as seen`, async ({ page, demo }) => {
    await offerAll(page);
    await enroll(page, demo);
    const sent = changes(page), control = page.getByRole('button', { name, exact: true });
    await expect(control).toBeVisible();
    await holdAcrossChange(page, control, 0, () => demo.router.localAdvance());
    await expect(said(page, kind)).toContainText(CHANGED);
    expect(sent).toEqual([]);
  });
}

demoTest('Pause pressed with the space bar across a refresh is sent once, also when another key is released meanwhile', async ({ page, demo }) => {
  const world = await offerAll(page);
  await enroll(page, demo);
  const sent = changes(page);
  await pauseAlex(page).focus();
  await page.keyboard.down('Shift');
  await page.keyboard.down('Space');
  await page.keyboard.up('Shift');
  await page.waitForTimeout(500); // longer than the page waits for a click after a release
  world.patch = (body) => { body.people[0].scheduleExplanation = 'Read again.'; };
  (await holdRefresh(page))();
  await expect(page.locator('#refresh')).toBeEnabled();
  await page.keyboard.up('Space');
  await expect.poll(() => sent).toEqual(['/people/alex/pause']);
  await expect(page.locator('#people')).toContainText('Read again.');
});

demoTest('End extra time on the request card: a grant that changes during the wait is not ended', async ({ page, demo }) => {
  const world = await offerAll(page);
  await enroll(page, demo);
  const sent = changes(page), control = page.getByRole('button', { name: `End extra time for ${ALEX}`, exact: true });
  await expect(control).toBeVisible();
  const release = await holdRefresh(page);
  try { world.grant = { allowanceUntil: Math.floor(Date.now() / 1000) + 3000 }; await tap(page, control); } finally { release(); }
  await expect(page.locator('#time-requests .notice')).toContainText(`Extra time for ${ALEX} changed after your tap. Nothing was sent.`);
  expect(sent).toEqual([]);
});

// After 5 seconds a held panel may redraw, but these panels look the same, so the button stays and its click still comes.
for (const seconds of [0, 6]) {
  demoTest(`End extra time on the request card: a change while it is held down for ${seconds} s more is not taken as seen`, async ({ page, demo }) => {
    await offerAll(page);
    await enroll(page, demo);
    const sent = changes(page), control = page.getByRole('button', { name: `End extra time for ${ALEX}`, exact: true });
    await expect(control).toBeVisible();
    await holdAcrossChange(page, control, seconds, () => demo.router.localAdvance());
    await expect(page.locator('#time-requests .notice')).toContainText(CHANGED);
    await expect(control).toBeEnabled();
    expect(sent).toEqual([]);
  });

  for (const [name, before, after] of [['Block all kids', ['kid2', 'kid3'], []], ['Unblock all', [], ['kid2', 'kid3']]] as const) {
    test(`${name}: a change while Confirm is held down for ${seconds} s more is not taken as seen`, async ({ page, integration: f }) => {
      const pausesNow = (ids: readonly string[]) => changeElsewhere(f, { pauses: ids.map((person) => ({ person, until: 0 })) });
      await pausesNow(before);
      await signIn(page, f, 'operator');
      const sent = changes(page);
      await bulk(page).getByRole('button', { name }).click();
      // This test is about what the click carries, so the cards above keep their height; the tests below cover a page that moves.
      await page.locator('#people').evaluate((people) => { Object.assign((people as HTMLElement).style, { height: `${people.clientHeight}px`, overflow: 'hidden' }); });
      await holdAcrossChange(page, bulk(page).getByRole('button', { name: 'Confirm with passkey' }), seconds, () => pausesNow(after));
      await expect(bulk(page).locator('[data-bulk-status]')).toContainText(CHANGED);
      expect(sent).toEqual([]);
      expect(f.store.integrationState().active_operation_id).toBeNull();
      // The panel now shows the new status, so the same choice made again goes through.
      await bulk(page).getByRole('button', { name }).click();
      await bulk(page).getByRole('button', { name: 'Confirm with passkey' }).click();
      await expect(bulk(page).locator('[data-bulk-status]')).toContainText('Sent to the router');
    });
  }
}

/** Holds the page's own read of the time request list open until the returned function is called. */
async function holdList(page: Page) {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route((url) => url.pathname === '/time-requests', async (route) => { await held; await route.fallback(); });
  return release;
}
const endAlex = (page: Page) => page.getByRole('button', { name: `End extra time for ${ALEX}`, exact: true });
/** End was taken: its first wait, the list read, is under way. */
async function endWaits(page: Page, control: Locator) {
  const read = page.waitForRequest((request) => new URL(request.url()).pathname === '/time-requests');
  await tap(page, control);
  await read;
  await expect(control).toHaveText('Ending…');
}

for (const [kind, name] of CONTROLS.filter(([kind]) => !kind.startsWith('End'))) {
  demoTest(`End extra time on the request card: ${kind} tapped while the list is read sends nothing, and End is sent once`, async ({ page, demo }) => {
    await offerAll(page);
    await enroll(page, demo);
    const sent = changes(page), other = page.getByRole('button', { name, exact: true });
    await expect(endAlex(page)).toBeVisible();
    const release = await holdList(page);
    try {
      await endWaits(page, endAlex(page));
      await tap(page, other);
      await expect(other).toBeDisabled();
    } finally { release(); }
    await expect.poll(() => sent).toEqual(['/people/alex/pause']);
    await expect(page.locator('#time-requests .notice')).toContainText(`Pause requested for ${ALEX}.`);
    expect(sent).toHaveLength(1);
  });
}

demoTest('End extra time on the request card: Save schedule tapped while the list is read sends nothing and keeps the draft', async ({ page, demo }) => {
  await offerAll(page);
  await enroll(page, demo);
  const editor = page.locator('#schedule-editor');
  await openTab(page, 'more');
  await editor.getByRole('button', { name: `Add a schedule for ${ALEX}` }).click();
  await editor.getByLabel('Name', { exact: true }).fill('late');
  await editor.getByLabel('Mon', { exact: true }).check();
  await editor.getByLabel('Start').fill('22:00');
  await editor.getByLabel('Stop').fill('23:00');
  await editor.getByLabel('Stop').blur(); // the tab bar is hidden while a field has the focus
  await openTab(page, 'home');
  const sent = changes(page);
  const release = await holdList(page);
  try {
    await endWaits(page, endAlex(page));
    await openTab(page, 'more');
    await tap(page, editor.getByRole('button', { name: 'Save schedule' }));
  } finally { release(); }
  await expect(editor.locator('[data-error="form"]')).toContainText('Another change is being sent. Nothing was sent and your draft is kept.');
  await expect.poll(() => sent).toEqual(['/people/alex/pause']);
  await expect(editor.getByLabel('Name', { exact: true })).toHaveValue('late');
  expect(sent).toHaveLength(1);
});

demoTest('End extra time on the request card: tapped while a Pause waits, it sends nothing and says why', async ({ page, demo }) => {
  await offerAll(page);
  await enroll(page, demo);
  const sent = changes(page), release = await holdRefresh(page);
  try { await tap(page, pauseAlex(page)); await tap(page, endAlex(page)); } finally { release(); }
  await expect(page.locator('#time-requests .notice')).toContainText('Another change is being sent. Nothing was sent for this tap.');
  await expect.poll(() => sent).toEqual(['/people/alex/pause']);
  expect(sent).toHaveLength(1);
});

demoTest('End extra time on the request card: a sign-out while the list is read sends nothing', async ({ page, demo }) => {
  await offerAll(page);
  await enroll(page, demo);
  const sent = changes(page);
  await expect(endAlex(page)).toBeVisible();
  const release = await holdList(page);
  try {
    await endWaits(page, endAlex(page));
    await page.locator('#logout').click();
    await expect(page.locator('#notice')).toContainText('Signed out.');
  } finally { release(); }
  await page.waitForTimeout(500);
  await expect(page.locator('#auth-view')).toBeVisible();
  await expect(page.locator('#notice')).toContainText('Signed out.');
  expect(sent).toEqual([]);
});

test('End extra time on the request card: Confirm with passkey and End for another child, tapped while the list is read, send nothing', async ({ page, integration: f }) => {
  const now = Math.floor(Date.now() / 1000);
  const grant = (personId: string, digit: string) => ({ id: `${digit.repeat(8)}-1111-4111-8111-111111111111`, personId, minutes: 30, reason: null, state: 'approved', createdAt: now - 60, expiresAt: now + 800, decidedBy: 'operator',
    decidedAt: now - 10, grantedMinutes: 30, allowanceUntil: now + 1800, code: null, repause: 'none', repauseOverdue: false, repauseError: null });
  await page.route((url) => url.pathname === '/time-requests', (route) => route.fulfill({ json: { links: [], requests: [grant('kid2', '1'), grant('kid3', '2')] } }));
  await signIn(page, f, 'operator');
  const sent = changes(page), end = (id: string) => page.locator(`#time-requests [data-focus="end:${id}"]`);
  await bulk(page).getByRole('button', { name: 'Block all kids' }).click();
  const release = await holdList(page);
  try {
    await endWaits(page, end('kid2'));
    await tap(page, end('kid3'));
    await tap(page, bulk(page).getByRole('button', { name: 'Confirm with passkey' }));
  } finally { release(); }
  await expect(bulk(page).locator('[data-bulk-status]')).toContainText('Another change is being sent. Nothing was sent for this tap.');
  await expect.poll(() => sent).toEqual(['/people/kid2/pause']);
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  await dispatchPending(f);
  expect(f.router.policy.pauses.map((entry) => entry.person)).toEqual(['kid2']);
  expect(sent).toHaveLength(1);
});

const MOVED = 'The page changed while you were pressing. Nothing was sent. Choose the action again.';
/** The next status makes every Home card taller, and the browser does not scroll along to hide that (not every browser does). */
async function growCards(page: Page) {
  let taller = false;
  await page.route((url) => url.pathname === '/people', async (route) => {
    const response = await route.fetch(), body = await response.json() as Body;
    if (taller) for (const person of body.people) person.scheduleExplanation = 'Read again. '.repeat(40);
    await route.fulfill({ response, json: body });
  });
  return async () => {
    taller = true;
    await page.evaluate(() => { for (const element of [document.documentElement, document.body]) element.style.setProperty('overflow-anchor', 'none'); });
  };
}
const heightOf = async (control: Locator) => (await control.boundingBox())!.y;

test('Confirm with passkey: a press during which the cards above grow is sent once', async ({ page, integration: f }) => {
  const grow = await growCards(page);
  await signIn(page, f, 'operator');
  const sent = changes(page), confirm = bulk(page).getByRole('button', { name: 'Confirm with passkey' });
  await bulk(page).getByRole('button', { name: 'Block all kids' }).click();
  await holdAcrossChange(page, confirm, 0, grow);
  await expect(bulk(page).locator('[data-bulk-status]')).toContainText('Sent to the router');
  await expect(page.locator('#people')).toContainText('Read again.'); // the redraw was only put off
  expect(sent).toEqual(['/step-up/options', '/bulk/pause-all']);
});

test('Confirm with passkey: a long hold during which the button moves away sends nothing and says why', async ({ page, integration: f }) => {
  const grow = await growCards(page);
  await signIn(page, f, 'operator');
  const sent = changes(page), confirm = bulk(page).getByRole('button', { name: 'Confirm with passkey' });
  await bulk(page).getByRole('button', { name: 'Block all kids' }).click();
  await confirm.scrollIntoViewIfNeeded();
  const before = await heightOf(confirm);
  await holdAcrossChange(page, confirm, 6, grow);
  await expect(bulk(page).locator('[data-bulk-status]')).toHaveText(MOVED);
  expect(await heightOf(confirm)).toBeGreaterThan(before + 100);
  expect(sent).toEqual([]);
  // The confirmation is still open, so the same button works again.
  await confirm.click();
  await expect(bulk(page).locator('[data-bulk-status]')).toContainText('Sent to the router');
  expect(sent).toEqual(['/step-up/options', '/bulk/pause-all']);
});

for (const [kind, name, action] of CONTROLS.filter(([kind]) => kind.startsWith('Pause') || kind.startsWith('End'))) {
  demoTest(`${kind}: a long hold during which the button is moved or replaced sends nothing and says why`, async ({ page, demo }) => {
    const world = await offerAll(page);
    await enroll(page, demo);
    const sent = changes(page), control = page.getByRole('button', { name, exact: true });
    await expect(control).toBeVisible();
    await page.evaluate(() => { for (const element of [document.documentElement, document.body]) element.style.setProperty('overflow-anchor', 'none'); });
    await holdAcrossChange(page, control, 6, () => { world.patch = (body) => { body.people[0].scheduleExplanation = 'Read again. '.repeat(40); }; });
    await expect(said(page, kind)).toHaveText(MOVED);
    expect(sent).toEqual([]);
    await control.click();
    await expect.poll(() => sent).toEqual([`/people/alex/${action}`]);
  });
}

demoTest('sliding off a button cancels the tap without a message', async ({ page, demo }) => {
  await enroll(page, demo);
  const sent = changes(page), box = (await pauseAlex(page).boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2, box.y + box.height + 60);
  await page.mouse.up();
  await page.waitForTimeout(600); // longer than the page waits for a click
  await expect(note(page)).toBeHidden();
  expect(sent).toEqual([]);
});

demoTest('End now on a pause that runs out during the wait sends nothing', async ({ page, demo }) => {
  const world = await offerAll(page);
  let until: number | null = Math.floor(Date.now() / 1000) + 600;
  world.patch = (body) => { body.people[0].effectiveManualPause = until === null ? null : { until }; };
  await enroll(page, demo);
  const sent = changes(page), release = await holdRefresh(page);
  try { await tap(page, page.getByRole('button', { name: `End ${ALEX} timed pause now`, exact: true })); until = null; } finally { release(); }
  await expect(note(page)).toHaveText('The pause on this card has ended or changed. Nothing was sent.');
  await expect(page.getByRole('button', { name: `Resume ${ALEX} manual pause`, exact: true })).toBeFocused();
  expect(sent).toEqual([]);
});

for (const [name, during, text] of [
  ['the connection drops and comes back', (page: Page) => page.evaluate(() => { window.dispatchEvent(new Event('offline')); window.dispatchEvent(new Event('online')); }), 'Nothing was sent.'],
  ['more than ten seconds pass', (page: Page) => page.evaluate(() => { const real = Date.now; Date.now = () => real() + 11_000; }), 'Checking the status took too long. Nothing was sent.'],
  ['the session is replaced', (page: Page) => page.route('**/auth/session', async (route) => { const response = await route.fetch(); await route.fulfill({ response, json: { ...await response.json(), csrfToken: 'another-session' } }); }), CHANGED],
  ['the status read fails', (page: Page) => page.route('**/people', (route) => route.fulfill({ status: 500, json: { error: { code: 'boom', message: 'Down.' } } })), 'Nothing was sent.'],
] as const) {
  demoTest(`a waiting Pause is not sent when ${name}`, async ({ page, demo }) => {
    await enroll(page, demo);
    const sent = changes(page), release = await holdRefresh(page);
    try {
      await tap(page, pauseAlex(page));
      await expect(note(page)).toContainText('Tap received.');
      await during(page);
    } finally { release(); }
    await expect(note(page)).toContainText(text);
    await page.waitForTimeout(300);
    expect(sent).toEqual([]);
  });
}

demoTest('a waiting Pause is not sent after sign-out', async ({ page, demo }) => {
  await enroll(page, demo);
  const sent = changes(page), release = await holdRefresh(page);
  try {
    await tap(page, pauseAlex(page));
    await page.locator('#logout').click();
    await expect(page.locator('#auth-view')).toBeVisible();
  } finally { release(); }
  await expect(page.locator('#notice')).toContainText('Signed out.');
  await page.waitForTimeout(300);
  expect(sent).toEqual([]);
});

demoTest('a tap in the moment status goes out of date says so', async ({ page, demo }) => {
  await enroll(page, demo);
  const sent = changes(page);
  await pauseAlex(page).evaluate((element) => { const real = Date.now; Date.now = () => real() + 31_000; try { (element as HTMLButtonElement).click(); } finally { Date.now = real; } });
  await expect(note(page)).toHaveText('Status is out of date — refresh. Nothing was sent.');
  expect(sent).toEqual([]);
});

test('while a tap for one child waits, a tap for another child sends nothing', async ({ page, integration: f }) => {
  await signIn(page, f, 'operator');
  const sent = changes(page), pause = (id: string) => page.locator(`[data-person="${id}"] [data-control="pause"]`);
  const release = await holdRefresh(page);
  try { await tap(page, pause('kid2')); await tap(page, pause('kid3')); } finally { release(); }
  await expect.poll(() => sent).toEqual(['/people/kid2/pause']);
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull(); // the request is seen before the service has saved it
  await dispatchPending(f);
  expect(f.router.policy.pauses.map((entry) => entry.person)).toEqual(['kid2']);
  expect(sent).toHaveLength(1);
});

const bulk = (page: Page) => page.locator('#bulk-panel');
for (const [name, group] of [['Block all kids', 'Confirm block all kids'], ['Unblock all', 'Confirm unblock all']] as const) {
  test(`${name}: a tap during a background refresh opens the confirmation and sends nothing`, async ({ page, integration: f }) => {
    await signIn(page, f, 'operator');
    const sent = changes(page), control = bulk(page).getByRole('button', { name });
    await expect(control).toBeEnabled();
    const release = await holdRefresh(page);
    try {
      await tap(page, control);
      await expect(bulk(page).getByRole('group', { name: group })).toBeVisible({ timeout: 2000 });
    } finally { release(); }
    expect(sent).toEqual([]);
  });
}

test('Confirm with passkey: a tap during a background refresh asks for the passkey and sends one change', async ({ page, integration: f }) => {
  await signIn(page, f, 'operator');
  const sent = changes(page);
  await bulk(page).getByRole('button', { name: 'Block all kids' }).click();
  const confirm = bulk(page).getByRole('button', { name: 'Confirm with passkey' });
  const release = await holdRefresh(page);
  try {
    await tap(page, confirm);
    await expect(confirm).toBeHidden();
    await expect(bulk(page).locator('[data-bulk-status]')).toContainText('Checking the latest status');
    expect(sent).toEqual([]);
  } finally { release(); }
  await expect(bulk(page).locator('[data-bulk-status]')).toContainText('Sent to the router');
  expect(sent).toEqual(['/step-up/options', '/bulk/pause-all']);
  await dispatchPending(f);
  expect(f.router.policy.pauses.map((pause) => pause.person).sort()).toEqual(['kid2', 'kid3', 'pilot']);
});

test('Confirm with passkey: a press that starts before a refresh and ends during it still counts', async ({ page, integration: f }) => {
  await signIn(page, f, 'operator');
  await bulk(page).getByRole('button', { name: 'Block all kids' }).click();
  const sent = changes(page);
  let release = () => {};
  try {
    await pressAcross(page, bulk(page).getByRole('button', { name: 'Confirm with passkey' }), async () => { release = await holdRefresh(page); });
    await expect(bulk(page).getByRole('group', { name: 'Confirm block all kids' })).toBeHidden();
  } finally { release(); }
  await expect(bulk(page).locator('[data-bulk-status]')).toContainText('Sent to the router');
  expect(sent).toEqual(['/step-up/options', '/bulk/pause-all']);
});

/** The policy changes and the service has seen it, as after another parent's change. */
async function changeElsewhere(f: World, change: { pauses?: Array<{ person: string; until: number }> } = {}) {
  f.router.policy = normalizePolicy({ ...f.router.policy, ...change, revision: f.router.policy.revision + 1 }, f.config.protectedMacs);
  f.advance(1);
  await f.observe();
}

test('Block all: a change by someone else during the wait asks for no passkey and says why', async ({ page, integration: f }) => {
  await signIn(page, f, 'operator');
  const sent = changes(page);
  await bulk(page).getByRole('button', { name: 'Block all kids' }).click();
  const release = await holdRefresh(page);
  try { await tap(page, bulk(page).getByRole('button', { name: 'Confirm with passkey' })); await changeElsewhere(f); } finally { release(); }
  await expect(bulk(page).locator('[data-bulk-status]')).toContainText(CHANGED);
  await expect(bulk(page).getByRole('button', { name: 'Block all kids' })).toBeEnabled();
  expect(sent).toEqual([]);
});

const DROPPED = 'The connection was lost after your tap. Nothing was sent.', LONG = 'Sent to the router';
for (const [name, text] of [['a change by someone else', CHANGED], ['a sign-out', null], ['a connection that drops and comes back', DROPPED], ['more than ten seconds', LONG]] as const) {
  test(`Block all: ${name} during the passkey prompt sends ${text === LONG ? 'the change' : 'no change'}`, async ({ page, integration: f }) => {
    await signIn(page, f, 'operator');
    const sent = changes(page);
    await page.evaluate(() => {
      const original = navigator.credentials.get.bind(navigator.credentials);
      Object.defineProperty(navigator.credentials, 'get', { value: async (options: CredentialRequestOptions) => {
        await new Promise<void>((resolve) => { document.addEventListener('release-prompt', () => resolve(), { once: true }); document.documentElement.dataset.prompt = 'open'; });
        return original(options);
      } });
    });
    await bulk(page).getByRole('button', { name: 'Block all kids' }).click();
    await bulk(page).getByRole('button', { name: 'Confirm with passkey' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-prompt', 'open');
    if (text === CHANGED) await changeElsewhere(f);
    else if (text === DROPPED) await page.evaluate(() => { window.dispatchEvent(new Event('offline')); window.dispatchEvent(new Event('online')); });
    else if (text === LONG) await page.evaluate(() => { const real = Date.now; Date.now = () => real() + 12_000; }); // the 10 seconds do not run while the prompt is open
    else { await page.locator('#logout').click(); await expect(page.locator('#auth-view')).toBeVisible(); }
    await page.evaluate(() => document.dispatchEvent(new Event('release-prompt')));
    if (text) await expect(bulk(page).locator('[data-bulk-status]')).toContainText(text);
    await page.waitForTimeout(500);
    if (text === LONG) { expect(sent).toEqual(['/step-up/options', '/bulk/pause-all']); return; }
    expect(sent).toEqual(['/step-up/options']);
    expect(f.store.integrationState().active_operation_id).toBeNull();
  });
}

demoTest('MOCK: a press on Grant that a new list overlaps is sent once', async ({ page, demo }) => {
  await offerAll(page);
  let reason = 'homework', posts = 0;
  const now = Math.floor(Date.now() / 1000), id = '22222222-2222-4222-8222-222222222222';
  await page.route((url) => url.pathname === '/time-requests', (route) => route.fulfill({ json: { links: [], requests: [{ id, personId: 'alex', minutes: 30, reason, state: 'pending', createdAt: now, expiresAt: now + 800,
    decidedBy: null, decidedAt: null, grantedMinutes: null, allowanceUntil: null, code: null, repause: 'none', repauseOverdue: false, repauseError: null }] } }));
  await page.route(`**/time-requests/${id}/approve`, (route) => { posts++; return route.fulfill({ status: 409, json: { error: { code: 'request_not_pending', message: 'Already answered.' } } }); });
  await enroll(page, demo);
  const grant = page.getByRole('button', { name: `Grant 30 minutes for ${ALEX}` });
  await expect(grant).toBeVisible();
  await nextList(page);
  await page.waitForTimeout(3500);
  reason = 'more homework';
  await pressAcross(page, grant, async () => { await nextList(page); await page.waitForTimeout(100); });
  await expect(page.locator('#time-requests .notice')).toContainText('Already answered.');
  await expect(page.locator('#time-requests')).toContainText('more homework');
  expect(posts).toBe(1);
});
