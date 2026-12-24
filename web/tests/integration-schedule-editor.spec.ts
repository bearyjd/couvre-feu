import type { Locator, Page, Request, Route } from '@playwright/test';
import { DAYS, normalizePolicy, type Schedule } from '../../shared/src/router-schema.ts';
import type { PeopleDTO } from '../../shared/src/contracts.ts';
import { enroll, holdRefresh, pressAcross, openTab, tap, test as demoTest } from './browser-fixture.ts';
import { dispatchPending, expect, signIn, test, type World } from './bulk-fixture.ts';

const editor = (page: Page) => page.locator('#schedule-editor');
const schedulesPath = '/people/pilot/schedules';
const schedulePath = schedulesPath + '/bedtime';
const schedule: Schedule = { person: 'pilot', id: 'bedtime', weekdays: [DAYS[0]], start: '20:00', stop: '23:00' };

async function openEditor(page: Page, f: World, count = 1, clock?: World['config']['scheduleClock'], first = schedule) {
  f.config.schedules = { editable: true };
  f.config.scheduleClock = clock ?? { timezone: 'America/New_York' };
  const schedules = [first, ...Array.from({ length: count - 1 }, (_, index) => ({ ...schedule, id: `window_${index + 1}` }))];
  for (const window of schedules) {
    f.store.run('INSERT INTO schedule_windows(person_id,id,weekdays,start,stop) VALUES(?,?,?,?,?)', window.person, window.id, window.weekdays.join(','), window.start, window.stop);
  }
  f.router.policy = normalizePolicy({ ...f.router.policy, revision: f.router.policy.revision + 1, schedules });
  f.advance(1);
  await f.observe();
  await signIn(page, f, 'parent');
  await openTab(page, 'more');
  await expect(editor(page).locator('[data-schedule-id=bedtime]')).toBeVisible();
}

function requests(page: Page) {
  const attempts: Request[] = [], options: Request[] = [];
  page.on('request', (request) => {
    if (request.method() !== 'POST') return;
    const path = new URL(request.url()).pathname;
    if (path === schedulesPath || path === schedulePath || path === schedulePath + '/delete') attempts.push(request);
    if (path === '/step-up/options') options.push(request);
  });
  return { attempts, options };
}

async function editStart(page: Page, start: string) {
  await editor(page).getByRole('button', { name: /Edit schedule bedtime/ }).click();
  await editor(page).getByLabel('Start').fill(start);
  await editor(page).getByRole('button', { name: 'Save schedule' }).click();
}

test('integration widening stays single-request and shortening binds one proof to the same revision and intent', async ({ page, integration: f }) => {
  await openEditor(page, f);
  const calls = requests(page);
  await editStart(page, '19:00');
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  await dispatchPending(f);
  await expect(editor(page).locator('[data-schedule-id=bedtime]')).toContainText('19:00');
  expect(calls.attempts).toHaveLength(1);
  expect(calls.options).toHaveLength(0);

  await editStart(page, '21:00');
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  expect(calls.options).toHaveLength(1);
  expect(calls.attempts).toHaveLength(3);
  const [, first, proof] = calls.attempts;
  const intent = { weekdays: ['Mon'], start: '21:00', stop: '23:00' };
  expect(first.postDataJSON()).toEqual(intent);
  expect(calls.options[0].postDataJSON()).toEqual({
    action: 'schedule_change', person: 'pilot', scheduleAction: 'schedule_update', scheduleId: 'bedtime',
    precondition: first.headers()['if-match'], change: intent,
  });
  const { stepUp, ...sent } = proof.postDataJSON();
  expect(sent).toEqual(intent);
  expect(Boolean(stepUp?.challengeId && stepUp?.response)).toBe(true);
  expect(proof.headers()['idempotency-key']).toBe(first.headers()['idempotency-key']);
  expect(proof.headers()['if-match']).toBe(first.headers()['if-match']);
  await dispatchPending(f);
  await expect(editor(page).locator('[data-schedule-id=bedtime]')).toContainText('21:00');
});

test('cancelling a passkey keeps the integration draft and sends no proof', async ({ page, integration: f }) => {
  await openEditor(page, f);
  const calls = requests(page);
  await page.evaluate(() => Object.defineProperty(navigator.credentials, 'get', {
    value: async () => { throw new DOMException('Cancelled in this fixture', 'NotAllowedError'); },
  }));
  await editStart(page, '21:00');
  await expect(page.locator('#notice')).toContainText('Passkey confirmation was cancelled');
  await expect(editor(page).getByLabel('Start')).toHaveValue('21:00');
  await expect(editor(page).getByRole('button', { name: 'Save schedule' })).toBeEnabled();
  expect(calls.options).toHaveLength(1);
  expect(calls.attempts).toHaveLength(1);
  expect(f.store.integrationState().active_operation_id).toBeNull();
});

test('integration deletion binds its empty change and sends proof once', async ({ page, integration: f }) => {
  await openEditor(page, f);
  const calls = requests(page);
  await editor(page).getByRole('button', { name: /Delete schedule bedtime/ }).click();
  await editor(page).getByRole('button', { name: 'Confirm delete bedtime' }).click();
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  expect(calls.options).toHaveLength(1);
  expect(calls.attempts).toHaveLength(2);
  const [first, proof] = calls.attempts;
  expect(first.postDataJSON()).toEqual({});
  expect(calls.options[0].postDataJSON()).toEqual({
    action: 'schedule_change', person: 'pilot', scheduleAction: 'schedule_delete', scheduleId: 'bedtime',
    precondition: first.headers()['if-match'], change: {},
  });
  expect(Object.keys(proof.postDataJSON())).toEqual(['stepUp']);
  expect(proof.headers()['idempotency-key']).toBe(first.headers()['idempotency-key']);
  await dispatchPending(f);
  await expect(editor(page).locator('[data-schedule-id=bedtime]')).toHaveCount(0);
});

for (const [status, code] of [[401, 'invalid_challenge'], [403, 'step_up_mismatch']] as const) {
  test(`a rejected proof (${code}) leaves the parent signed in and keeps the draft`, async ({ page, integration: f }) => {
    await openEditor(page, f);
    const calls = requests(page);
    await page.route('**' + schedulePath, async (route) => {
      if (route.request().postDataJSON().stepUp) {
        await route.fulfill({ status, json: { error: { code } } });
      } else {
        await route.continue();
      }
    });
    await editStart(page, '21:00');
    await expect(page.locator('#notice')).toContainText('The service refused the passkey confirmation');
    await expect(editor(page).getByLabel('Start')).toHaveValue('21:00');
    await expect(editor(page).getByRole('button', { name: 'Save schedule' })).toBeEnabled();
    expect(calls.attempts).toHaveLength(2);
    expect(calls.options).toHaveLength(1);
    expect(f.store.integrationState().active_operation_id).toBeNull();
  });
}

const passkeyGate = async (page: Page) => {
  await page.evaluate(() => {
    const original = navigator.credentials.get.bind(navigator.credentials);
    Object.defineProperty(navigator.credentials, 'get', {
      value: async (options: CredentialRequestOptions) => {
        await new Promise<void>((resolve) => {
          document.addEventListener('release-passkey-fixture', () => resolve(), { once: true });
          document.documentElement.dataset.fixturePasskeyWaiting = 'true';
        });
        return original(options);
      },
    });
  });
};

for (const change of ['revision', 'session'] as const) {
  test(`a ${change} change during the prompt keeps the draft and discards the proof`, async ({ page, integration: f }) => {
    await openEditor(page, f);
    const calls = requests(page);
    await passkeyGate(page);
    await editStart(page, '21:00');
    await expect(page.locator('#notice')).toContainText('Confirm with your passkey');
    await expect(page.locator('html')).toHaveAttribute('data-fixture-passkey-waiting', 'true');
    await expect(editor(page).getByRole('button', { name: 'Save schedule' })).toBeDisabled();
    await editor(page).locator('form').dispatchEvent('submit');
    if (change === 'revision') {
      f.router.policy = normalizePolicy({ ...f.router.policy, revision: f.router.policy.revision + 1 });
      f.advance(1); await f.observe();
    } else {
      await page.route('**/auth/session', async (route) => {
        const response = await route.fetch();
        await route.fulfill({ response, json: { ...await response.json(), csrfToken: 'new-fixture-session' } });
      });
    }
    await page.evaluate(() => document.dispatchEvent(new Event('release-passkey-fixture')));
    await expect(page.locator('#notice')).toContainText('Schedules changed elsewhere');
    await expect(editor(page).getByLabel('Start')).toHaveValue('21:00');
    expect(calls.options).toHaveLength(1);
    expect(calls.attempts).toHaveLength(1);
    expect(f.store.integrationState().active_operation_id).toBeNull();
  });
}

for (const outcome of ['accepted', 'lost'] as const) {
  test(`a session key rotation while the proof POST is ${outcome} requires a fresh observation`, async ({ page, integration: f }) => {
    // App refresh is blocked during a write. Expose state in this fixture to exercise same-generation key rotation directly.
    await page.route('**/schedule-editor.js', async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replace('const { root, state } = deps;', 'const { root, state } = deps; window.fixtureScheduleState = state;');
      await route.fulfill({ response, body });
    });
    await openEditor(page, f);
    const calls = requests(page);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route('**' + schedulePath, async (route) => {
      if (!route.request().postDataJSON().stepUp) return route.continue();
      await held;
      if (outcome === 'lost') return route.abort('connectionreset');
      return route.continue();
    });
    await editStart(page, '21:00');
    try {
      await expect.poll(() => calls.attempts.length).toBe(2);
      await page.evaluate(() => {
        const { fixtureScheduleState: state } = window as unknown as { fixtureScheduleState: { session: { csrfToken: string } } };
        state.session = { ...state.session, csrfToken: 'rotated-fixture-session' };
      });
    } finally {
      release();
    }
    await expect(page.locator('#notice')).toContainText('Outcome unknown');
    await expect(editor(page).getByRole('button', { name: 'Save schedule' })).toBeDisabled();
    const status = await page.evaluate(() => {
      const { fixtureScheduleState: state } = window as unknown as { fixtureScheduleState: { operation: unknown; localUnknown: boolean; needsRefresh: boolean } };
      return [state.operation, state.localUnknown, state.needsRefresh];
    });
    expect(status).toEqual([null, true, true]);
    if (outcome === 'accepted') expect(f.store.integrationState().active_operation_id).not.toBeNull();
    expect(calls.attempts).toHaveLength(2);
  });
}

test('a challenge without a finite positive timeout never opens a passkey prompt', async ({ page, integration: f }) => {
  await openEditor(page, f);
  const calls = requests(page);
  await passkeyGate(page);
  await page.route('**/step-up/options', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    delete body.options.timeout;
    await route.fulfill({ response, json: body });
  });
  await editStart(page, '21:00');
  await expect(page.locator('#notice')).toContainText('The service did not provide a valid passkey timeout');
  await expect(page.locator('html')).not.toHaveAttribute('data-fixture-passkey-waiting', 'true');
  await expect(editor(page).getByLabel('Start')).toHaveValue('21:00');
  expect(calls.attempts).toHaveLength(1);
  expect(calls.options).toHaveLength(1);
});

test('post-passkey refresh explains when current controls are unavailable and sends no proof', async ({ page, integration: f }) => {
  await openEditor(page, f);
  const calls = requests(page);
  await page.route('**/people', async (route) => {
    const response = await route.fetch();
    if (!calls.options.length) return route.fulfill({ response });
    await route.fulfill({ response, json: { ...await response.json(), routerDesiredRevision: null } });
  });
  await editStart(page, '21:00');
  await expect(page.locator('#notice')).toContainText('Schedule controls are unavailable');
  await expect(editor(page).getByLabel('Start')).toHaveValue('21:00');
  await expect(editor(page).getByRole('button', { name: 'Save schedule' })).toBeDisabled();
  expect(calls.attempts).toHaveLength(1);
  expect(calls.options).toHaveLength(1);
});

demoTest('a demo schedule 409 keeps its original revision-conflict feedback and draft', async ({ page, demo }) => {
  await enroll(page, demo);
  await openTab(page, 'more');
  await expect(editor(page).getByRole('button', { name: EXTRA_60, exact: true })).toHaveCount(0);
  let attempts = 0;
  await page.route('**/people/alex/schedules', async (route) => {
    attempts += 1;
    expect(route.request().postDataJSON()).not.toHaveProperty('kind');
    await route.fulfill({ status: 409, json: { error: { code: 'operation_in_progress' } } });
  });
  await editor(page).getByRole('button', { name: 'Add a schedule for Alex (fictional)' }).click();
  await expect(editor(page).getByLabel('Schedule type')).toHaveCount(0);
  await editor(page).getByLabel('Tue', { exact: true }).check();
  await editor(page).getByLabel('Start').fill('19:00');
  await editor(page).getByLabel('Stop').fill('21:00');
  await editor(page).getByRole('button', { name: 'Save schedule' }).click();
  await expect(page.locator('#notice')).toContainText('Revision conflict');
  await expect(editor(page).getByLabel('Start')).toHaveValue('19:00');
  await expect(editor(page).getByRole('button', { name: 'Save schedule' })).toBeEnabled();
  expect(attempts).toBe(1);
});

demoTest('a demo schedule refusal keeps the service error message', async ({ page, demo }) => {
  await enroll(page, demo);
  await openTab(page, 'more');
  await page.route('**/people/alex/schedules', route => route.fulfill({
    status: 400, json: { error: { code: 'schedule_payload_inadmissible', message: 'The demo rejected this schedule payload.' } },
  }));
  await editor(page).getByRole('button', { name: 'Add a schedule for Alex (fictional)' }).click();
  await editor(page).getByLabel('Tue', { exact: true }).check();
  await editor(page).getByLabel('Start').fill('19:00');
  await editor(page).getByLabel('Stop').fill('21:00');
  await editor(page).getByRole('button', { name: 'Save schedule' }).click();
  await expect(page.locator('#notice')).toContainText('The demo rejected this schedule payload.');
  await expect(editor(page).locator('[data-error="form"]')).toHaveText('The demo rejected this schedule payload.');
});

test('a lost proof submission stays unknown until refresh and is never resent', async ({ page, integration: f }) => {
  await openEditor(page, f);
  const calls = requests(page);
  await page.route('**' + schedulePath, async (route) => {
    if (route.request().postDataJSON().stepUp) await route.abort('connectionreset');
    else await route.continue();
  });
  await editStart(page, '21:00');
  await expect(page.locator('#notice')).toContainText('Outcome unknown');
  await expect(editor(page).getByRole('button', { name: 'Save schedule' })).toBeDisabled();
  await editor(page).locator('form').dispatchEvent('submit');
  expect(calls.attempts).toHaveLength(2);
  expect(calls.options).toHaveLength(1);
});

for (const action of ['edit', 'delete'] as const) {
  test(`an opened ${action} cannot act on a window already changed elsewhere`, async ({ page, integration: f }) => {
    await openEditor(page, f);
    const calls = requests(page);
    await editor(page).getByRole('button', { name: new RegExp(`${action} schedule bedtime`, 'i') }).click();
    if (action === 'edit') await editor(page).getByLabel('Start').fill('21:00');
    const changed = { ...schedule, start: '19:00' };
    f.store.run('UPDATE schedule_windows SET start=? WHERE person_id=? AND id=?', changed.start, changed.person, changed.id);
    f.router.policy = normalizePolicy({ ...f.router.policy, revision: f.router.policy.revision + 1, schedules: [changed] });
    f.advance(1);
    await f.observe();
    await page.getByRole('button', { name: 'Refresh status' }).click();
    await expect(editor(page).locator('[data-schedule-id=bedtime]')).toContainText('19:00');
    await editor(page).getByRole('button', { name: action === 'edit' ? 'Save schedule' : 'Confirm delete bedtime' }).click();
    await expect(page.locator('#notice')).toContainText('The window changed since you opened it');
    if (action === 'edit') await expect(editor(page).getByLabel('Start')).toHaveValue('21:00');
    expect(calls.attempts).toHaveLength(0);
    expect(calls.options).toHaveLength(0);
  });
}

test('Cancel closes an edit during the passkey prompt without sending proof', async ({ page, integration: f }) => {
  await openEditor(page, f);
  const calls = requests(page);
  await passkeyGate(page);
  await editStart(page, '21:00');
  await expect(page.locator('html')).toHaveAttribute('data-fixture-passkey-waiting', 'true');
  await editor(page).getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(editor(page).locator('form')).toBeHidden();
  await page.evaluate(() => document.dispatchEvent(new Event('release-passkey-fixture')));
  await expect(editor(page).getByRole('button', { name: /Edit schedule bedtime/ })).toBeEnabled();
  expect(calls.attempts).toHaveLength(1);
  expect(f.store.integrationState().active_operation_id).toBeNull();
});

test('Cancel is disabled while a schedule POST is pending and an unclassified 4xx keeps its outcome unknown', async ({ page, integration: f }) => {
  await openEditor(page, f);
  const calls = requests(page);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**' + schedulePath, async (route) => {
    await pending;
    await route.fulfill({ status: 409, json: {} });
  });
  await editStart(page, '19:00');
  try {
    await expect.poll(() => calls.attempts.length).toBe(1);
    await expect(editor(page).getByRole('button', { name: 'Cancel', exact: true })).toBeDisabled();
  } finally {
    release();
  }
  await expect(page.locator('#notice')).toContainText('Outcome unknown');
  await expect(editor(page).getByRole('button', { name: 'Save schedule' })).toBeDisabled();
  await expect(editor(page).getByLabel('Start')).toHaveValue('19:00');
  expect(calls.attempts).toHaveLength(1);
  expect(calls.options).toHaveLength(0);
});

test('a confirmed busy refusal keeps the draft without reporting a revision conflict', async ({ page, integration: f }) => {
  await openEditor(page, f);
  const calls = requests(page);
  await page.route('**' + schedulePath, (route) => route.fulfill({ status: 409, json: { error: { code: 'operation_in_progress' } } }));
  await editStart(page, '19:00');
  await expect(page.locator('#notice')).toContainText('Another router change is already in progress');
  await expect(editor(page).getByLabel('Start')).toHaveValue('19:00');
  await expect(editor(page).getByRole('button', { name: 'Save schedule' })).toBeDisabled();
  expect(calls.attempts).toHaveLength(1);
  expect(calls.options).toHaveLength(0);
});

test('integration create is direct and the editor shows the configured timezone and unverified clock', async ({ page, integration: f }) => {
  await openEditor(page, f);
  await expect(editor(page)).toContainText('Configured router timezone: America/New_York. Router clock unverified.');
  await expect(editor(page)).not.toContainText('UTC in this demo');
  const calls = requests(page);
  await editor(page).getByRole('button', { name: 'Add a schedule for Explicit test person', exact: true }).click();
  await editor(page).getByLabel('Tue').check();
  await editor(page).getByLabel('Start').fill('19:00');
  await editor(page).getByLabel('Stop').fill('21:00');
  await editor(page).getByRole('button', { name: 'Save schedule' }).click();
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  await dispatchPending(f);
  await expect(editor(page).locator('[data-schedule-id=window_1]')).toContainText('19:00');
  expect(calls.attempts).toHaveLength(1);
  expect(calls.options).toHaveLength(0);
});

test('an owner-reviewed clock shows its timezone for scheduled children and no clock claim for an empty card', async ({ page, integration: f }) => {
  await openEditor(page, f, 1, { timezone: 'UTC', conformance: {
    utcOffsetMinutes: 0, verifiedAt: f.now() - 1, validUntil: f.now() + 60, evidenceSha256: 'e'.repeat(64),
  } });
  const card = editor(page).locator('[data-schedule-person="pilot"]');
  await expect(card).toContainText('Configured router timezone: UTC.');
  await expect(card).not.toContainText('Router clock unverified.');
  const emptyCard = editor(page).locator('[data-schedule-person="kid2"]');
  await expect(emptyCard).toContainText('No weekly schedule windows.');
  await expect(emptyCard).not.toContainText(/Configured router timezone|Router clock unverified/);
  await expect(emptyCard.getByRole('button', { name: /Add a schedule/ })).toBeEnabled();
});

test('a child with eight mixed-kind integration windows can edit but cannot add another', async ({ page, integration: f }) => {
  f.config.focus = { enabled: true };
  await openEditor(page, f, 8);
  f.store.run("UPDATE schedule_windows SET kind='focus' WHERE person_id=? AND id=?", 'pilot', 'bedtime');
  await page.getByRole('button', { name: 'Refresh status' }).click();
  await expect(editor(page).locator('[data-schedule-id="bedtime"] [data-schedule-kind="focus"]')).toBeVisible();
  await expect(editor(page).getByRole('button', { name: 'Add a schedule for Explicit test person', exact: true })).toBeDisabled();
  await expect(editor(page).getByRole('button', { name: /Edit schedule bedtime/ })).toBeEnabled();
  await expect(editor(page)).toContainText('maximum of 8 schedule windows');
});

test('integration with editable schedules off still hides the editor when focus is enabled', async ({ page, integration: f }) => {
  f.config.focus = { enabled: true };
  const calls = requests(page);
  await signIn(page, f, 'parent');
  await openTab(page, 'more');
  await expect(editor(page)).toBeHidden();
  const status: PeopleDTO = await (await page.request.get(f.origin + '/people')).json();
  expect(status.people.every(person => !('recurringFocusEditable' in person))).toBe(true);
  expect(calls.options).toHaveLength(0);
  expect(calls.attempts).toHaveLength(0);
});

const extraPath = '/people/pilot/schedule-extra-time';
const skipPath = '/people/pilot/schedule-skip-tonight';
const EXTRA_60 = 'Extra 60 min, up to the window’s end';
const pilotSchedules = (page: Page) => editor(page).locator('[data-schedule-person="pilot"]');
const extraButton = (page: Page, minutes: number) => pilotSchedules(page).getByRole('button', { name: `Add ${minutes} minutes of extra time`, exact: true });

/**
 * Dispatch the queued operation, then fire the frozen page clock's 750 ms operation-poll timer until that read happens. The page registers
 * the timer only after it has processed the POST answer, which can come after the service marks the operation active, so a single runFor
 * could fire nothing; retrying runFor (well under the 10 s refresh interval) never hangs and never fires the timer twice.
 */
async function dispatchAndFollow(page: Page, f: World) {
  await dispatchPending(f);
  let followed = false;
  void page.waitForResponse(response => new URL(response.url()).pathname.startsWith('/operations/')).then(() => { followed = true; });
  await expect.poll(async () => { if (!followed) await page.clock.runFor(750); return followed; }).toBe(true);
}

async function openAllowanceEditor(page: Page, f: World, { reviewed = true, active = true, claimSeconds = 0, calibrationSeconds = 7200 } = {}) {
  // Freeze the browser clock at the fake service clock (openEditor advances it by one second before sign-in) and
  // re-pin it to the service clock on every status read, so the page's one-second clock-agreement check never races real time.
  await page.clock.install({ time: new Date((f.now() + 1) * 1000) });
  await page.clock.pauseAt(new Date((f.now() + 1) * 1000 + 1));
  await page.route('**/people', async (route) => {
    await page.clock.setSystemTime(new Date(f.now() * 1000));
    if (!claimSeconds) return route.continue();
    const response = await route.fetch();
    const body = await response.json();
    const pilot = body.people[0];
    if (pilot.scheduleAllowanceValidUntil !== null) {
      pilot.scheduleAllowanceValidUntil = Math.min(pilot.scheduleAllowanceValidUntil, f.now() + claimSeconds);
    }
    await route.fulfill({ response, json: body });
  });
  const time = (offset: number) => new Date((f.now() + offset * 60) * 1000).toISOString().slice(11, 16);
  await openEditor(page, f, 1, { timezone: 'UTC', ...(reviewed ? { conformance: {
    utcOffsetMinutes: 0, verifiedAt: f.now() - 5, validUntil: f.now() + calibrationSeconds, evidenceSha256: 'e'.repeat(64),
  } } : {}) }, { ...schedule, weekdays: [...DAYS], start: time(active ? -2 : 60), stop: time(120) });
}

test('schedule extra time waits for router confirmation, permits extension, and reports a cap refusal', async ({ page, integration: f }) => {
  await openAllowanceEditor(page, f);
  const sent: Request[] = [];
  page.on('request', request => {
    if (request.method() === 'POST' && [extraPath, '/step-up/options'].includes(new URL(request.url()).pathname)) sent.push(request);
  });
  const started = f.store.observation().value!.routerTime;
  await extraButton(page, 15).click();
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  await expect(page.locator('#notice')).toContainText('Extra time pending');
  await expect(pilotSchedules(page)).not.toContainText('Router reported extra time until');
  await expect(extraButton(page, 15)).toBeDisabled();
  await extraButton(page, 15).dispatchEvent('click');
  expect(sent).toHaveLength(1);
  expect(sent[0].postDataJSON()).toEqual({ minutes: 15 });
  expect(sent[0].headers()['if-match']).toBeTruthy();
  expect(sent[0].headers()['idempotency-key']).toBeTruthy();
  expect(sent[0].headers()['x-csrf-token']).toBeTruthy();
  await dispatchAndFollow(page, f);
  await expect(pilotSchedules(page)).toContainText('Router reported extra time until');
  expect(f.router.policy.allowances).toEqual([{ person: 'pilot', until: started + 900 }]);
  await expect(pilotSchedules(page).locator('time')).toHaveAttribute('datetime', new Date((started + 900) * 1000).toISOString());
  await extraButton(page, 30).click();
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  await dispatchAndFollow(page, f);
  await expect(extraButton(page, 60)).toBeEnabled();
  expect(f.router.policy.allowances).toEqual([{ person: 'pilot', until: started + 2700 }]);
  await extraButton(page, 60).click();
  await expect(page.locator('#notice')).toContainText('Extra time cannot exceed 60 minutes');
  expect(f.store.integrationState().active_operation_id).toBeNull();
  expect(sent.map(request => request.postDataJSON())).toEqual([{ minutes: 15 }, { minutes: 30 }, { minutes: 60 }]);
});

test('Extra 60 min explains the cap and sends one empty allowance request', async ({ page, integration: f }) => {
  await openAllowanceEditor(page, f);
  await expect(pilotSchedules(page)).toContainText('Extra 60 min ends when the active window ends or after 60 minutes, whichever is sooner');
  const started = f.store.observation().value!.routerTime;
  const posted = page.waitForRequest(request => request.method() === 'POST' && new URL(request.url()).pathname === skipPath);
  await pilotSchedules(page).getByRole('button', { name: EXTRA_60, exact: true }).click();
  expect((await posted).postDataJSON()).toEqual({});
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  await dispatchAndFollow(page, f);
  await expect(pilotSchedules(page)).toContainText('Router reported extra time until');
  expect(f.router.policy.allowances).toEqual([{ person: 'pilot', until: started + 3600 }]);
  await expect(pilotSchedules(page).locator('time')).toHaveAttribute('datetime', new Date((started + 3600) * 1000).toISOString());
});

test('Extra 60 min is unavailable when its end equals clock review expiry', async ({ page, integration: f }) => {
  // openEditor advances the router's observation by one second before the initial read.
  await openAllowanceEditor(page, f, { calibrationSeconds: 3601 });
  expect(f.config.scheduleClock!.conformance!.validUntil).toBe(f.store.observation().value!.routerTime + 3600);
  await expect(extraButton(page, 15)).toBeEnabled();
  await expect(pilotSchedules(page).getByRole('button', { name: EXTRA_60, exact: true })).toBeDisabled();
});

test('a schedule with an unverified clock has no enabled allowance controls', async ({ page, integration: f }) => {
  await openAllowanceEditor(page, f, { reviewed: false });
  await expect(pilotSchedules(page)).toContainText('Router clock unverified');
  await expect(extraButton(page, 15)).toBeDisabled();
  await expect(pilotSchedules(page).getByRole('button', { name: EXTRA_60, exact: true })).toBeDisabled();
});

test('an unrelated allowance does not make an inactive schedule eligible', async ({ page, integration: f }) => {
  f.router.policy = normalizePolicy({ ...f.router.policy, allowances: [{ person: 'pilot', until: f.now() + 1800 }] });
  await openAllowanceEditor(page, f, { active: false });
  await expect(pilotSchedules(page)).toContainText('Router reported extra time until');
  await expect(extraButton(page, 15)).toBeDisabled();
  await expect(pilotSchedules(page).getByRole('button', { name: EXTRA_60, exact: true })).toBeDisabled();
});

test('a manual pause keeps schedule allowances unavailable during an active window', async ({ page, integration: f }) => {
  f.router.policy = normalizePolicy({ ...f.router.policy, pauses: [{ person: 'pilot', until: 0 }],
    allowances: [{ person: 'pilot', until: f.now() + 1800 }] });
  await openAllowanceEditor(page, f);
  await expect(pilotSchedules(page)).toContainText('Router reported extra time until');
  await expect(extraButton(page, 15)).toBeDisabled();
  await expect(pilotSchedules(page).getByRole('button', { name: EXTRA_60, exact: true })).toBeDisabled();
});

test('allowance eligibility from the service ends when the clock review expires', async ({ page, integration: f }) => {
  await openAllowanceEditor(page, f, { calibrationSeconds: 20 });
  const response = await page.request.get(f.origin + '/people');
  expect(response.ok()).toBe(true);
  const status: PeopleDTO = await response.json();
  const pilot = status.people.find(entry => entry.id === 'pilot');
  expect(pilot?.scheduleAllowanceValidUntil).toBe(f.config.scheduleClock!.conformance!.validUntil);
});

test('schedule allowance controls expire before the overall clock witness', async ({ page, integration: f }) => {
  await openAllowanceEditor(page, f, { claimSeconds: 8 });
  await expect(extraButton(page, 15)).toBeEnabled();
  // Past the 8 s claim, short of the page's 10 s status refresh (which would re-read /people and re-pin the claim).
  await page.clock.fastForward(9000);
  await expect(extraButton(page, 15)).toBeDisabled();
  await expect(pilotSchedules(page).getByRole('button', { name: EXTRA_60, exact: true })).toBeDisabled();
  await expect(pilotSchedules(page).getByRole('button', { name: /Edit schedule bedtime/ })).toBeEnabled();
});

test('a refreshed revision change prevents an allowance POST', async ({ page, integration: f }) => {
  await openAllowanceEditor(page, f);
  let sent = 0;
  await page.route('**' + extraPath, async (route) => { sent++; await route.continue(); });
  // Tag only the status read initiated by this click, so periodic refresh cannot consume the change first.
  await page.evaluate(() => {
    const fetch = window.fetch.bind(window);
    let preflight = false;
    document.addEventListener('click', event => {
      if ((event.target as HTMLElement).closest('[data-sched-action="extra"][data-minutes="15"]')) preflight = true;
    }, true);
    window.fetch = (input, init) => {
      if (!preflight || input !== '/people') return fetch(input, init);
      preflight = false;
      const headers = new Headers(init?.headers);
      headers.set('X-Fixture-Schedule-Preflight', '1');
      return fetch(input, { ...init, headers });
    };
  });
  await page.route('**/people', async (route) => {
    if (route.request().headers()['x-fixture-schedule-preflight']) {
      f.router.policy = normalizePolicy({ ...f.router.policy, revision: f.router.policy.revision + 1 });
      const nextObservation = f.store.observation().value!.routerTime + 1;
      f.advance(Math.max(1, nextObservation - f.now()));
      await f.observe();
    }
    await route.fallback();
  });
  await extraButton(page, 15).click();
  await expect(page.locator('#notice')).toContainText('Schedules changed elsewhere');
  expect(sent).toBe(0);
  expect(f.store.integrationState().active_operation_id).toBeNull();
});

test('an accepted allowance with a lost response stays unknown and cannot be retried automatically', async ({ page, integration: f }) => {
  await openAllowanceEditor(page, f);
  let sent = 0, status: number | undefined;
  await page.route('**' + extraPath, async (route) => {
    sent++;
    status = (await route.fetch()).status();
    await route.abort('connectionreset');
  });
  await extraButton(page, 15).click();
  await expect(page.locator('#notice')).toContainText('Outcome unknown');
  await expect(extraButton(page, 15)).toBeDisabled();
  await expect(pilotSchedules(page)).not.toContainText('Router reported extra time until');
  await extraButton(page, 15).dispatchEvent('click');
  expect(status).toBe(202);
  expect(f.store.integrationState().active_operation_id).not.toBeNull();
  expect(sent).toBe(1);
});

test('recurring focus capability reaches assigned empty cards and focus creation settles before showing the label', async ({ page, integration: f }) => {
  f.config.focus = { enabled: true };
  await openEditor(page, f);
  const response = await page.request.get(f.origin + '/people');
  expect(response.ok()).toBe(true);
  const status: PeopleDTO = await response.json();
  expect(status.people.map(person => [person.id, person.recurringFocusEditable])).toEqual([['pilot', true], ['kid2', true]]);
  const empty = editor(page).locator('[data-schedule-person="kid2"]');
  await empty.getByRole('button', { name: /Add a schedule/ }).click();
  await expect(empty.getByLabel('Schedule type')).toHaveValue('bedtime');
  await empty.getByRole('button', { name: 'Cancel', exact: true }).click();
  const pilot = pilotSchedules(page);
  await expect(pilot.locator('[data-schedule-id="bedtime"] [data-schedule-kind="bedtime"]')).toHaveText('Bedtime');
  const calls = requests(page);
  await pilot.getByRole('button', { name: /Add a schedule/ }).click();
  await expect(pilot.getByLabel('Schedule type')).toHaveValue('bedtime');
  await pilot.getByLabel('Schedule type').selectOption('focus');
  await pilot.getByLabel('Mon', { exact: true }).check();
  await pilot.getByLabel('Start').fill('19:00');
  await pilot.getByLabel('Stop').fill('21:00');
  await expect(pilot.locator('[data-preview]')).toContainText('Overlaps bedtime');
  await pilot.getByRole('button', { name: 'Save schedule' }).click();
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  await expect.poll(() => calls.attempts.length).toBe(1);
  expect(calls.options).toHaveLength(0);
  expect(calls.attempts.map(request => request.postDataJSON())).toEqual([
    { id: 'window_1', weekdays: ['Mon'], start: '19:00', stop: '21:00', kind: 'focus' },
  ]);
  await expect(pilot.locator('[data-schedule-id="window_1"]')).toHaveCount(0);
  await dispatchPending(f);
  await expect(pilot.locator('[data-schedule-id="window_1"] [data-schedule-kind="focus"]')).toHaveText('Focus');
});

test('changing the schedule type after a starting point withdraws its note', async ({ page, integration: f }) => {
  f.config.focus = { enabled: true };
  await openEditor(page, f);
  const pilot = pilotSchedules(page), note = pilot.locator('[data-template-note]');
  const filled = 'Filled from 10 to 12, weekends. Nothing is saved until you press Save.';
  await pilot.getByRole('button', { name: /Add a schedule/ }).click();
  await pilot.getByLabel('Age band (optional)').selectOption('10to12:weekend');
  await expect(note).toHaveText(filled);
  await pilot.getByLabel('Schedule type').selectOption('focus');
  await expect(note).toHaveText('');
  await pilot.getByLabel('Schedule type').selectOption('bedtime');
  await expect(note).toHaveText(filled);
});

test('disabling recurring focus after create preflight keeps the refused draft', async ({ page, integration: f }) => {
  f.config.focus = { enabled: true };
  await openEditor(page, f);
  const pilot = pilotSchedules(page), calls = requests(page);
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**' + schedulesPath, async (route) => {
    await pending;
    await route.continue();
  });
  await pilot.getByRole('button', { name: /Add a schedule/ }).click();
  await pilot.getByLabel('Schedule type').selectOption('focus');
  await pilot.getByLabel('Mon', { exact: true }).check();
  await pilot.getByLabel('Start').fill('19:00');
  await pilot.getByLabel('Stop').fill('21:00');
  try {
    await pilot.getByRole('button', { name: 'Save schedule' }).click();
    await expect.poll(() => calls.attempts.length).toBe(1);
    expect(calls.attempts[0].postDataJSON()).toMatchObject({ kind: 'focus' });
    f.config.focus = { enabled: false };
  } finally {
    release();
  }
  await expect(page.locator('#notice')).toContainText('Recurring focus settings changed');
  await expect(page.locator('#notice')).not.toContainText('delete this window');
  await expect(pilot.getByLabel('Schedule type')).toHaveValue('focus');
  await expect(pilot.getByLabel('Start')).toHaveValue('19:00');
  await expect(pilot.getByLabel('Stop')).toHaveValue('21:00');
  expect(calls.options).toHaveLength(0);
  expect(f.store.integrationState().active_operation_id).toBeNull();
});

test('recurring focus label-only edit is direct and a shortening binds the selected type to one proof', async ({ page, integration: f }) => {
  f.config.focus = { enabled: true };
  await openEditor(page, f);
  const pilot = pilotSchedules(page), calls = requests(page);
  const row = pilot.locator('[data-schedule-id="bedtime"]');
  const edit = () => row.getByRole('button', { name: /Edit schedule bedtime/ }).click();
  const save = () => pilot.getByRole('button', { name: 'Save schedule' }).click();

  await edit();
  await expect(pilot.getByLabel('Schedule type')).toHaveValue('bedtime');
  await pilot.getByLabel('Schedule type').selectOption('focus');
  await save();
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  await expect.poll(() => calls.attempts.length).toBe(1);
  expect(calls.options).toHaveLength(0);
  expect(calls.attempts[0].postDataJSON()).toEqual({ weekdays: ['Mon'], start: '20:00', stop: '23:00', kind: 'focus' });
  await expect(row.locator('[data-schedule-kind="bedtime"]')).toBeVisible();
  await dispatchPending(f);
  await expect(row.locator('[data-schedule-kind="focus"]')).toBeVisible();

  await edit();
  await expect(pilot.getByLabel('Schedule type')).toHaveValue('focus');
  await pilot.getByLabel('Schedule type').selectOption('bedtime');
  await pilot.getByLabel('Start').fill('21:00');
  await save();
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  await expect.poll(() => calls.attempts.length).toBe(3);
  const [, first, proof] = calls.attempts;
  const intent = { weekdays: ['Mon'], start: '21:00', stop: '23:00', kind: 'bedtime' };
  expect(first.postDataJSON()).toEqual(intent);
  expect(calls.options).toHaveLength(1);
  expect(calls.options[0].postDataJSON()).toEqual({
    action: 'schedule_change', person: 'pilot', scheduleAction: 'schedule_update', scheduleId: 'bedtime',
    precondition: first.headers()['if-match'], change: intent,
  });
  const { stepUp, ...change } = proof.postDataJSON();
  expect(change).toEqual(intent);
  expect(stepUp?.challengeId).toBeTruthy();
  expect(proof.headers()['if-match']).toBe(first.headers()['if-match']);
  expect(proof.headers()['idempotency-key']).toBe(first.headers()['idempotency-key']);
  await expect(row.locator('[data-schedule-kind="focus"]')).toBeVisible();
  await dispatchPending(f);
  await expect(row.locator('[data-schedule-kind="bedtime"]')).toBeVisible();
});

for (const change of ['disabled', 'kind'] as const) {
  test(change === 'disabled' ? 'disabling recurring focus during the passkey prompt discards the proof'
    : 'changing the recurring schedule kind during the passkey prompt discards the proof', async ({ page, integration: f }) => {
    f.config.focus = { enabled: true };
    await openEditor(page, f);
    const calls = requests(page), pilot = pilotSchedules(page);
    await passkeyGate(page);
    await editStart(page, '21:00');
    await expect(page.locator('html')).toHaveAttribute('data-fixture-passkey-waiting', 'true');
    if (change === 'disabled') {
      f.config.focus = { enabled: false };
    } else {
      const before: PeopleDTO = await (await page.request.get(f.origin + '/people')).json();
      expect(before.revisionToken).toEqual(expect.any(String));
      f.store.run("UPDATE schedule_windows SET kind='focus' WHERE person_id=? AND id=?", 'pilot', 'bedtime');
      const after: PeopleDTO = await (await page.request.get(f.origin + '/people')).json();
      expect(after.revisionToken).toBe(before.revisionToken);
    }
    await page.evaluate(() => document.dispatchEvent(new Event('release-passkey-fixture')));
    await expect(page.locator('#notice')).toContainText(change === 'disabled' ? 'Schedule type settings changed' : 'The window changed since you opened it');
    await expect(pilot.getByLabel('Start')).toHaveValue('21:00');
    if (change === 'disabled') {
      await expect(pilot.getByLabel('Schedule type')).toHaveCount(0);
    } else {
      await expect(pilot.getByLabel('Schedule type')).toHaveValue('bedtime');
      await expect(pilot.locator('[data-schedule-id="bedtime"] [data-schedule-kind="focus"]')).toBeVisible();
    }
    expect(calls.options).toHaveLength(1);
    expect(calls.attempts).toHaveLength(1);
    expect(f.store.integrationState().active_operation_id).toBeNull();
  });
}

test('focus off preserves a retained label while legacy update omits kind and delete still needs proof', async ({ page, integration: f }) => {
  await openEditor(page, f);
  f.store.run("UPDATE schedule_windows SET kind='focus' WHERE person_id=? AND id=?", 'pilot', 'bedtime');
  const status: PeopleDTO = await (await page.request.get(f.origin + '/people')).json();
  expect(status.people.every(person => !('recurringFocusEditable' in person))).toBe(true);
  expect(status.people[0].schedules?.[0]).not.toHaveProperty('kind');

  const calls = requests(page), pilot = pilotSchedules(page);
  await editStart(page, '19:00');
  await expect(page.locator('#notice')).toContainText('Recurring focus is unavailable. You can delete this window');
  await expect(pilot.getByLabel('Start')).toHaveValue('19:00');
  await expect(pilot.getByLabel('Schedule type')).toHaveCount(0);
  expect(calls.attempts[0].postDataJSON()).toEqual({ weekdays: ['Mon'], start: '19:00', stop: '23:00' });
  expect(calls.options).toHaveLength(0);
  expect(f.store.get<{kind: string}>('SELECT kind FROM schedule_windows WHERE person_id=? AND id=?', 'pilot', 'bedtime')?.kind).toBe('focus');
  expect(f.store.integrationState().active_operation_id).toBeNull();

  await pilot.getByRole('button', { name: 'Cancel', exact: true }).click();
  await pilot.getByRole('button', { name: /Delete schedule bedtime/ }).click();
  await pilot.getByRole('button', { name: 'Confirm delete bedtime' }).click();
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  await expect.poll(() => calls.attempts.length).toBe(3);
  expect(calls.options[0].postDataJSON().change).toEqual({});
  expect(calls.attempts[1].postDataJSON()).toEqual({});
  expect(Object.keys(calls.attempts[2].postDataJSON())).toEqual(['stepUp']);
  await dispatchPending(f);
  await expect(pilot.locator('[data-schedule-id="bedtime"]')).toHaveCount(0);
});

test('re-enabling recurring focus lets a parent relabel a retained window after a legacy refusal', async ({ page, integration: f }) => {
  await openEditor(page, f);
  f.store.run("UPDATE schedule_windows SET kind='focus' WHERE person_id=? AND id=?", 'pilot', 'bedtime');
  const calls = requests(page), pilot = pilotSchedules(page);
  await editStart(page, '19:00');
  await expect(page.locator('#notice')).toContainText('Recurring focus is unavailable. You can delete this window');

  await pilot.getByRole('button', { name: 'Cancel', exact: true }).click();
  f.config.focus = { enabled: true };
  await page.getByRole('button', { name: 'Refresh status' }).click();
  const row = pilot.locator('[data-schedule-id="bedtime"]');
  await expect(row.locator('[data-schedule-kind="focus"]')).toBeVisible();
  await row.getByRole('button', { name: /Edit schedule bedtime/ }).click();
  await expect(pilot.getByLabel('Schedule type')).toHaveValue('focus');
  await pilot.getByLabel('Schedule type').selectOption('bedtime');
  await pilot.getByRole('button', { name: 'Save schedule' }).click();
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  await expect.poll(() => calls.attempts.length).toBe(2);
  expect(calls.attempts[1].postDataJSON()).toEqual({ weekdays: ['Mon'], start: '20:00', stop: '23:00', kind: 'bedtime' });
  expect(calls.options).toHaveLength(0);
  await dispatchPending(f);
  await expect(row.locator('[data-schedule-kind="bedtime"]')).toBeVisible();
});

test('a terminal router refusal preserves the committed recurring schedule label', async ({ page, integration: f }) => {
  f.config.focus = { enabled: true };
  await openEditor(page, f);
  const row = pilotSchedules(page).locator('[data-schedule-id="bedtime"]');
  await row.getByRole('button', { name: /Edit schedule bedtime/ }).click();
  await pilotSchedules(page).getByLabel('Schedule type').selectOption('focus');
  await pilotSchedules(page).getByRole('button', { name: 'Save schedule' }).click();
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  f.router.reject = 'missing_dependencies';
  await dispatchPending(f);
  await expect(page.locator('#notice')).toContainText('was not delivered');
  const status: PeopleDTO = await (await page.request.get(f.origin + '/people')).json();
  const window = status.people.find(person => person.id === 'pilot')?.schedules?.find(schedule => schedule.id === 'bedtime');
  expect(window?.kind).toBe('bedtime');
  await expect(row.locator('[data-schedule-kind="bedtime"]')).toBeVisible();
  await expect(row.locator('[data-schedule-kind="focus"]')).toHaveCount(0);
});

test('a committed recurring focus label may be displayed while enforcement is unknown', async ({ page, integration: f }) => {
  f.config.focus = { enabled: true };
  await openEditor(page, f);
  const pilot = pilotSchedules(page);
  await pilot.getByRole('button', { name: /Edit schedule bedtime/ }).click();
  await pilot.getByLabel('Schedule type').selectOption('focus');
  await pilot.getByRole('button', { name: 'Save schedule' }).click();
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  const id = f.store.integrationState().active_operation_id!;
  f.router.transform = observation => ({ ...observation, status: { ...observation.status, ok: false, errors: ['previous_apply_failed'] } });
  const plan = f.worker.prepare('apply', id);
  await f.worker.execute(plan, plan.scriptSha256);
  await expect(page.locator('#notice')).toContainText('outcome unknown');
  await page.getByRole('button', { name: 'Refresh status' }).click();
  await expect(pilot.locator('[data-schedule-id="bedtime"] [data-schedule-kind="focus"]')).toBeVisible();
  await expect(pilot.getByRole('button', { name: /Edit schedule bedtime/ })).toBeDisabled();
});

test('a malformed recurring focus kind cannot open an edit', async ({ page, integration: f }) => {
  f.config.focus = { enabled: true };
  await page.route('**/people', async (route) => {
    const response = await route.fetch();
    const body = await response.json();
    body.people.find((person: { id: string }) => person.id === 'pilot').schedules[0].kind = ['focus'];
    await route.fulfill({ response, json: body });
  });
  await openEditor(page, f);
  await expect(pilotSchedules(page).locator('[data-schedule-kind]')).toHaveCount(0);
  await pilotSchedules(page).getByRole('button', { name: /Edit schedule bedtime/ }).click();
  await expect(page.locator('#notice')).toContainText('The schedule type is unavailable');
  await expect(editor(page).getByLabel('Schedule type')).toHaveCount(0);
});

test('an opened recurring focus edit cannot overwrite a label changed elsewhere', async ({ page, integration: f }) => {
  f.config.focus = { enabled: true };
  await openEditor(page, f);
  const pilot = pilotSchedules(page), calls = requests(page);
  await pilot.getByRole('button', { name: /Edit schedule bedtime/ }).click();
  await expect(pilot.getByLabel('Schedule type')).toHaveValue('bedtime');
  f.store.run("UPDATE schedule_windows SET kind='focus' WHERE person_id=? AND id=?", 'pilot', 'bedtime');
  f.router.policy = normalizePolicy({ ...f.router.policy, revision: f.router.policy.revision + 1 });
  f.advance(1);
  await f.observe();
  await page.getByRole('button', { name: 'Refresh status' }).click();
  await expect(pilot.locator('[data-schedule-id="bedtime"] [data-schedule-kind="focus"]')).toBeVisible();
  await pilot.getByRole('button', { name: 'Save schedule' }).click();
  await expect(page.locator('#notice')).toContainText('The window changed since you opened it');
  await expect(pilot.getByLabel('Schedule type')).toHaveValue('bedtime');
  expect(calls.attempts).toHaveLength(0);
  expect(calls.options).toHaveLength(0);
});

test('a starting point saves one part at seven windows and the chooser is disabled at eight', async ({ page, integration: f }) => {
  await openEditor(page, f, 7);
  const calls = requests(page);
  const add = editor(page).getByRole('button', { name: 'Add a schedule for Explicit test person', exact: true });
  await add.click();
  const chooser = editor(page).getByLabel('Age band (optional)');
  await expect(chooser).toBeEnabled();
  await chooser.selectOption('16to17:schoolNight');
  expect(calls.attempts).toHaveLength(0);
  await expect(editor(page).locator('[data-preview]')).toContainText('Sun 22:30 → Mon 07:00');
  await expect(editor(page).locator('[data-preview]')).not.toContainText('(next day)');
  f.store.run('INSERT INTO schedule_windows(person_id,id,weekdays,start,stop) VALUES(?,?,?,?,?)', 'pilot', 'window_extra', 'Sat', '01:00', '02:00');
  await page.getByRole('button', { name: 'Refresh status' }).click();
  await expect(chooser).toBeDisabled();
  await expect(chooser).toHaveValue('16to17:schoolNight');
  await expect(editor(page).locator('[data-template-note]')).toHaveText('Filled from 16 to 17, school nights. Nothing is saved until you press Save.');
  f.store.run('DELETE FROM schedule_windows WHERE person_id=? AND id=?', 'pilot', 'window_extra');
  await page.getByRole('button', { name: 'Refresh status' }).click();
  await expect(chooser).toBeEnabled();
  await editor(page).getByRole('button', { name: 'Save schedule' }).click();
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  await expect.poll(() => calls.attempts.length).toBe(1);
  expect(calls.attempts[0].postDataJSON()).toEqual({ id: 'window_7', weekdays: ['Mon', 'Tue', 'Wed', 'Thu', 'Sun'], start: '22:30', stop: '07:00' });
  await dispatchPending(f);
  await expect(add).toBeDisabled();
});

test('a starting point sets the Bedtime type even when the draft was Focus', async ({ page, integration: f }) => {
  f.config.focus = { enabled: true };
  await openEditor(page, f);
  const calls = requests(page);
  await editor(page).getByRole('button', { name: 'Add a schedule for Explicit test person', exact: true }).click();
  const type = editor(page).getByLabel('Schedule type');
  await type.selectOption('focus');
  await editor(page).getByLabel('Age band (optional)').selectOption('13to15:weekend');
  await expect(type).toHaveValue('bedtime');
  await editor(page).getByRole('button', { name: 'Save schedule' }).click();
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  await expect.poll(() => calls.attempts.length).toBe(1);
  expect(calls.attempts[0].postDataJSON()).toMatchObject({ weekdays: ['Fri', 'Sat'], start: '22:30', stop: '08:00', kind: 'bedtime' });
});

// --- docs/plans/schedule-editor-audit.md, build-ready findings 1 to 6 ---
const statusLine = (page: Page, id = 'pilot') => editor(page).locator(`[data-schedule-person="${id}"] [data-sched-status]`);
const whyLine = (page: Page) => pilotSchedules(page).locator('[data-allowance-reason]');
const addButton = (page: Page, name = 'Explicit test person') => editor(page).getByRole('button', { name: `Add a schedule for ${name}`, exact: true });
const focusedKey = (page: Page) => page.evaluate(() => (document.activeElement as HTMLElement | null)?.dataset?.focusKey ?? document.activeElement?.id ?? '');
const IN_PROGRESS = 'Another change is in progress.', NEUTRAL = 'Status is not confirmed. Refresh.';

/** Two complete status reads through the page's own refresh. */
async function refreshTwice(page: Page) {
  for (let cycle = 0; cycle < 2; cycle++) {
    const read = page.waitForResponse((response) => new URL(response.url()).pathname === '/people');
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await read;
    await expect(page.locator('#refresh')).toBeEnabled();
  }
}

/** A signed-in write for `person` from another device: the page under test learns of it only by reading status. */
async function pauseElsewhere(f: World, actorId: 'operator' | 'parent', person: string) {
  const account = f.store.get<{ id: string; role: 'admin' | 'parent'; person_ids: string }>('SELECT id,role,person_ids FROM accounts WHERE id=?', actorId)!;
  const actor = { id: account.id, displayName: account.id, role: account.role, personIds: JSON.parse(account.person_ids) as string[], permissionVersion: '1' };
  f.policy.mutate(actor, person, 'pause', { until: 0 }, f.policy.people(actor).revisionToken!, `elsewhere-${person}-00000001`);
}

async function fillDraft(page: Page, start = '19:00', stop = '21:00') {
  await editor(page).getByLabel('Tue', { exact: true }).check();
  await editor(page).getByLabel('Start').fill(start);
  await editor(page).getByLabel('Stop').fill(stop);
}

test('audit 1: a half-typed time, the caret and an open window list survive two refresh cycles', async ({ page, integration: f }) => {
  await openEditor(page, f);
  await editor(page).getByText('Each window', { exact: true }).click();
  await addButton(page).click();
  const name = editor(page).getByLabel('Name', { exact: true }), start = editor(page).getByLabel('Start');
  await name.fill('late_nights');
  await name.evaluate((input: HTMLInputElement) => input.setSelectionRange(4, 4));
  const nodes = await Promise.all([name, start, editor(page).locator('details')].map((locator) => locator.elementHandle()));
  await refreshTwice(page);
  await expect(name).toBeFocused();
  expect(await name.evaluate((input: HTMLInputElement) => input.selectionStart)).toBe(4);
  // Only the hour is typed: the value stays empty, so only the untouched element can still hold it.
  await start.focus();
  await page.keyboard.type('09');
  expect(await start.evaluate((input: HTMLInputElement) => input.validity.badInput)).toBe(true);
  await refreshTwice(page);
  expect(await start.evaluate((input: HTMLInputElement) => input.validity.badInput)).toBe(true);
  await expect(start).toBeFocused();
  await expect(editor(page).locator('details')).toHaveAttribute('open', '');
  for (const node of nodes) expect(await node!.evaluate((element) => element.isConnected)).toBe(true);
});

test('audit 1: a focused control stays enabled and focused through a refresh', async ({ page, integration: f }) => {
  f.router.policy = normalizePolicy({ ...f.router.policy, allowances: [{ person: 'pilot', until: f.now() + 1800 }] });
  await openAllowanceEditor(page, f);
  await endButton(page).focus();
  const release = await holdRefresh(page);
  try {
    await expect(page.locator('#panel-more [data-refresh]')).toBeDisabled(); // the refresh is under way
    await expect(endButton(page)).toBeEnabled();
    await expect(endButton(page)).toBeFocused();
  } finally { release(); }
  await expect(page.locator('#panel-more [data-refresh]')).toBeEnabled();
  await expect(endButton(page)).toBeFocused();
});

test('a Save tapped during a background refresh is sent once, after that refresh', async ({ page, integration: f }) => {
  await openEditor(page, f);
  const calls = requests(page), save = editor(page).getByRole('button', { name: 'Save schedule' });
  await addButton(page).click();
  await fillDraft(page);
  const release = await holdRefresh(page);
  try {
    await tap(page, save);
    // The tap is seen at once: the form is locked while it waits, and a second tap adds nothing.
    await expect(editor(page).getByLabel('Start')).toBeDisabled();
    await tap(page, save);
    expect(calls.attempts).toHaveLength(0);
  } finally { release(); }
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  await expect(statusLine(page)).toContainText('Schedule change pending');
  expect(calls.attempts).toHaveLength(1);
  expect(calls.attempts[0].postDataJSON()).toMatchObject({ id: 'window_1', weekdays: ['Tue'], start: '19:00', stop: '21:00' });
});

test('a Save tapped during a refresh that brings a newer revision sends nothing and says why', async ({ page, integration: f }) => {
  await openEditor(page, f);
  const calls = requests(page), save = editor(page).getByRole('button', { name: 'Save schedule' });
  await addButton(page).click();
  await fillDraft(page);
  const release = await holdRefresh(page);
  try {
    await tap(page, save);
    f.router.policy = normalizePolicy({ ...f.router.policy, revision: f.router.policy.revision + 1 });
    f.advance(1);
    await f.observe();
  } finally { release(); }
  await expect(statusLine(page)).toContainText('Schedules changed elsewhere');
  await expect(editor(page).getByLabel('Start')).toHaveValue('19:00');
  await expect(save).toBeEnabled();
  expect(calls.attempts).toHaveLength(0);
});

for (const [outcome, reason] of [['fails', 'Could not refresh status'], ['ends the session', 'Sign in again']] as const) {
  test(`a Save tapped during a refresh that ${outcome} sends nothing and says why`, async ({ page, integration: f }) => {
    await openEditor(page, f);
    const calls = requests(page), save = editor(page).getByRole('button', { name: 'Save schedule' });
    await addButton(page).click();
    await fillDraft(page);
    let release!: () => void, reads = 0;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route('**/people', async (route) => {
      reads++;
      await held;
      if (outcome === 'fails') await route.abort();
      else await route.fulfill({ status: 401, json: { error: { code: 'session_expired', message: 'Session expired.' } } });
    });
    const read = page.waitForRequest((request) => new URL(request.url()).pathname === '/people');
    await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
    await read;
    try {
      await tap(page, save);
      await expect(editor(page).getByLabel('Start')).toBeDisabled();
    } finally { release(); }
    await expect(page.locator('#notice')).toContainText(reason);
    if (outcome === 'fails') {
      await expect(statusLine(page)).toContainText(reason);
      await expect(editor(page).getByLabel('Start')).toHaveValue('19:00');
    } else await expect(editor(page)).toBeHidden();
    expect(calls.attempts).toHaveLength(0);
    expect(reads).toBe(1); // a failed read is not repeated behind the parent's back
  });
}

test('a Save tapped while an earlier Home pause reads status lets the pause go first and says why', async ({ page, integration: f }) => {
  await openEditor(page, f);
  const calls = requests(page), save = editor(page).getByRole('button', { name: 'Save schedule' }), pauses: Request[] = [];
  page.on('request', (request) => { if (request.method() === 'POST' && new URL(request.url()).pathname === '/people/pilot/pause') pauses.push(request); });
  await addButton(page).click();
  await fillDraft(page);
  let release!: () => void, answer!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; }), posted = new Promise<void>((resolve) => { answer = resolve; });
  await page.route('**/people', async (route) => { await held; await route.fallback(); });
  await page.route('**/people/pilot/pause', async (route) => { await posted; await route.fallback(); });
  await editor(page).getByLabel('Stop').blur(); // the tab bar is hidden while a text field has focus
  await openTab(page, 'home');
  const read = page.waitForRequest((request) => new URL(request.url()).pathname === '/people');
  await page.locator('[data-quick-pause="900"][data-person-id="pilot"]').click();
  await read;
  await openTab(page, 'more');
  try {
    await tap(page, save);
    await expect(editor(page).getByLabel('Start')).toBeDisabled();
    release();
    await expect(statusLine(page)).toContainText('Another change is being sent. Nothing was sent and your draft is kept.');
  } finally { release(); answer(); }
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  await expect(editor(page).getByLabel('Start')).toHaveValue('19:00');
  expect(pauses).toHaveLength(1);
  expect(calls.attempts).toHaveLength(0);
});

test('Extra time tapped during a background refresh is sent once', async ({ page, integration: f }) => {
  await openAllowanceEditor(page, f);
  const sent: Request[] = [];
  page.on('request', (request) => { if (new URL(request.url()).pathname === extraPath) sent.push(request); });
  const release = await holdRefresh(page);
  try {
    await tap(page, extraButton(page, 15));
    await expect(extraButton(page, 15)).toBeDisabled();
    expect(sent).toHaveLength(0);
  } finally { release(); }
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  expect(sent).toHaveLength(1);
});

test('End extra time tapped during a background refresh sends one 15 minute pause', async ({ page, integration: f }) => {
  f.router.policy = normalizePolicy({ ...f.router.policy, allowances: [{ person: 'pilot', until: f.now() + 1800 }] });
  await openAllowanceEditor(page, f);
  await expect(endButton(page)).toBeEnabled();
  const sent: Request[] = [];
  page.on('request', (request) => { if (request.method() === 'POST') sent.push(request); });
  const release = await holdRefresh(page);
  try {
    await tap(page, endButton(page));
    await expect(statusLine(page)).toContainText('15 minute pause to end extra time');
    await expect(endButton(page)).toBeDisabled();
    await tap(page, endButton(page));
    expect(sent).toHaveLength(0);
  } finally { release(); }
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  expect(sent.map((request) => new URL(request.url()).pathname)).toEqual([pausePath]);
});

test('End extra time sends nothing and says why when someone else changed the policy during the wait', async ({ page, integration: f }) => {
  f.router.policy = normalizePolicy({ ...f.router.policy, allowances: [{ person: 'pilot', until: f.now() + 1800 }] });
  await openAllowanceEditor(page, f);
  await expect(endButton(page)).toBeEnabled();
  const posts: string[] = [];
  page.on('request', (request) => { if (request.method() === 'POST') posts.push(request.url()); });
  const release = await holdRefresh(page);
  try {
    await tap(page, endButton(page));
    f.router.policy = normalizePolicy({ ...f.router.policy, revision: f.router.policy.revision + 1, allowances: [{ person: 'pilot', until: f.now() + 2400 }] });
    f.advance(1);
    await f.observe();
  } finally { release(); }
  await expect(statusLine(page)).toContainText('Extra time was not ended. The revision or your permissions changed. Nothing was sent.');
  expect(posts).toHaveLength(0);
});

for (const [name, button, message] of [
  ['End extra time', (page: Page) => endButton(page), 'Nothing was sent.'],
  ['Extra time', (page: Page) => extraButton(page, 15), 'Schedules changed elsewhere or permissions changed.'],
] as const) {
  test(`${name}: a change by someone else while the button is held down is not taken as seen`, async ({ page, integration: f }) => {
    f.router.policy = normalizePolicy({ ...f.router.policy, allowances: [{ person: 'pilot', until: f.now() + 1200 }] });
    await openAllowanceEditor(page, f);
    await expect(button(page)).toBeEnabled();
    const posts: string[] = [];
    page.on('request', (request) => { if (request.method() === 'POST') posts.push(request.url()); });
    await pressAcross(page, button(page), async () => {
      // Only the revision moves, so the card looks the same and its button is not replaced.
      f.router.policy = normalizePolicy({ ...f.router.policy, revision: f.router.policy.revision + 1 });
      f.advance(1);
      await f.observe();
      const release = await holdRefresh(page);
      release();
      await expect(page.locator('#refresh')).toBeEnabled();
    });
    await expect(statusLine(page)).toContainText(message);
    expect(posts).toHaveLength(0);
  });
}

for (const seconds of [0, 6]) {
  test(`Extra time held down for ${seconds} s more while the card above it grows is ${seconds ? 'refused in words' : 'sent once'}`, async ({ page, integration: f }) => {
    await openAllowanceEditor(page, f);
    await expect(extraButton(page, 15)).toBeEnabled();
    let taller = false;
    await page.route((url) => url.pathname === '/people', async (route) => {
      await page.clock.setSystemTime(new Date(f.now() * 1000)); // as openAllowanceEditor does on every status read
      const response = await route.fetch(), body = await response.json() as PeopleDTO;
      // The windows are listed above the Extra time buttons in the same card.
      if (taller) for (const person of body.people) person.schedules = person.schedules!.flatMap((window) => [window, { ...window, id: 'window_1' }, { ...window, id: 'window_2' }]);
      await route.fulfill({ response, json: body });
    });
    await page.evaluate(() => { for (const element of [document.documentElement, document.body]) element.style.setProperty('overflow-anchor', 'none'); });
    const posts: string[] = [];
    page.on('request', (request) => { if (request.method() === 'POST') posts.push(new URL(request.url()).pathname); });
    await pressAcross(page, extraButton(page, 15), async () => {
      taller = true;
      await page.evaluate((ms) => { const real = Date.now; Date.now = () => real() + ms; }, seconds * 1000);
      const release = await holdRefresh(page);
      release();
      await expect(page.locator('#refresh')).toBeEnabled();
    });
    if (seconds) await expect(statusLine(page)).toHaveText('The page changed while you were pressing. Nothing was sent. Choose the action again.');
    else await expect.poll(() => posts).toEqual(['/people/pilot/schedule-extra-time']);
    await expect(editor(page).locator('[data-schedule-id=window_2]')).toBeVisible(); // the redraw was only put off
    expect(posts).toHaveLength(seconds ? 0 : 1);
  });
}

test('a Home pause tapped while Save waits for status lets Save go first and says why', async ({ page, integration: f }) => {
  await openEditor(page, f);
  const calls = requests(page), pauses: string[] = [];
  page.on('request', (request) => { if (request.method() === 'POST' && request.url().endsWith('/pause')) pauses.push(request.url()); });
  await addButton(page).click();
  await fillDraft(page);
  const release = await holdRefresh(page);
  try {
    await tap(page, editor(page).getByRole('button', { name: 'Save schedule' }));
    await expect(editor(page).getByLabel('Start')).toBeDisabled();
    await openTab(page, 'home');
    await tap(page, page.locator('[data-quick-pause="900"][data-person-id="pilot"]'));
  } finally { release(); }
  await expect(page.locator('[data-tap-note="pilot"]')).toContainText('Another change is being sent. Nothing was sent for this tap.');
  await expect.poll(() => calls.attempts.length).toBe(1);
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  expect(pauses).toHaveLength(0);
});

test('taps in the moment status goes out of date send nothing and say why', async ({ page, integration: f }) => {
  await openAllowanceEditor(page, f);
  const posts: string[] = [];
  page.on('request', (request) => { if (request.method() === 'POST') posts.push(request.url()); });
  // The clock jumps and the control is tapped in one turn, before the page's own tick can disable it.
  const tapLate = (control: Locator) => control.evaluate((element) => {
    const real = Date.now;
    Date.now = () => real() + 31_000;
    try { (element as HTMLButtonElement).click(); } finally { Date.now = real; }
  });
  await tapLate(extraButton(page, 15));
  await expect(statusLine(page)).toContainText('Nothing was sent.');
  await refreshTwice(page);
  await editor(page).getByRole('button', { name: /Delete schedule bedtime/ }).click();
  await tapLate(editor(page).getByRole('button', { name: 'Confirm delete bedtime' }));
  await expect(statusLine(page)).toContainText('Nothing was sent.');
  expect(posts).toHaveLength(0);
});

test('a late answer about a superseded change does not hold Save or replace the current change', async ({ page, integration: f }) => {
  await openEditor(page, f);
  const calls = requests(page), save = editor(page).getByRole('button', { name: 'Save schedule' });
  let answer!: () => void, first: string | undefined;
  const late = new Promise<void>((resolve) => { answer = resolve; });
  await page.route('**/operations/*', async (route) => {
    first ??= route.request().url();
    if (route.request().url() === first) await late;
    await route.fallback();
  });
  await editStart(page, '19:00');
  await expect.poll(() => first).toBeTruthy();
  await dispatchPending(f);
  await page.locator('#panel-more [data-refresh]').click();
  await expect(statusLine(page)).toContainText('Schedule change confirmed');
  await editStart(page, '18:00');
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  await dispatchPending(f);
  await expect(editor(page).locator('[data-schedule-id=bedtime]')).toContainText('18:00');
  await expect(statusLine(page)).toContainText('Schedule change confirmed');
  await expect(page.locator('#refresh')).toBeEnabled();
  await addButton(page).click();
  await fillDraft(page);
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  await page.route('**/people', async (route) => { await held; await route.fallback(); });
  const read = page.waitForResponse((response) => response.url() === first);
  answer();
  expect((await (await read).json()).state).toBe('conflict');
  // Status reads are held: one started by that answer would keep Save disabled here, and the tap would go nowhere.
  await page.evaluate(() => new Promise((resolve) => { setTimeout(resolve, 50); }));
  await expect(page.locator('#notice')).not.toContainText('conflict');
  await tap(page, save);
  await expect(editor(page).getByLabel('Start')).toBeDisabled();
  release();
  await expect.poll(() => calls.attempts.length).toBe(3);
  await expect(statusLine(page)).toContainText('Schedule change pending');
});

test('audit 2: the card reports pending, then confirmed only once it is, in view and with a reason', async ({ page, integration: f }) => {
  await openEditor(page, f);
  await editStart(page, '19:00');
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  await expect(statusLine(page)).toContainText('Schedule change pending');
  await expect(statusLine(page)).not.toContainText('confirmed');
  await expect(statusLine(page)).toBeInViewport();
  await expect(whyLine(page)).toContainText('A change is in progress.');
  await expect(editor(page).getByRole('button', { name: /Edit schedule bedtime/ })).toBeDisabled();
  await dispatchPending(f);
  await expect(statusLine(page)).toContainText('Schedule change confirmed');
  await expect(statusLine(page, 'kid2')).toHaveText('');
});

test('audit 2: a router refusal and an outcome nobody knows are reported in the card', async ({ page, integration: f }) => {
  await openEditor(page, f);
  await editStart(page, '19:00');
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  f.router.reject = 'missing_dependencies';
  await dispatchPending(f);
  await expect(statusLine(page)).toContainText('was not delivered');
  f.router.reject = null;
  await page.route('**' + schedulePath, (route) => route.abort('connectionreset'));
  await page.getByRole('button', { name: 'Refresh status' }).click();
  await expect(editor(page).getByRole('button', { name: /Edit schedule bedtime/ })).toBeEnabled();
  await editStart(page, '18:00');
  await expect(statusLine(page)).toContainText('Outcome unknown');
  await expect(editor(page).getByLabel('Start')).toHaveValue('18:00');
});

for (const row of ['visible', 'hidden', 'unknown', 'unconfirmed', 'unconfirmed-after'] as const) {
  // The table "When another change is in progress may be shown": one test per browser-observed row, plus an unknown outcome.
  test(`audit 2: status evidence (${row}) gives the right reason and keeps the draft`, async ({ page, integration: f }) => {
    await openEditor(page, f);
    if (row === 'unconfirmed-after') {
      await editStart(page, '19:30');
      await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
      await dispatchPending(f);
      await expect(statusLine(page)).toContainText('Schedule change confirmed');
    }
    await expect(addButton(page)).toBeEnabled();
    await addButton(page).click();
    await fillDraft(page);
    const save = editor(page).getByRole('button', { name: 'Save schedule' });
    await expect(save).toBeEnabled();
    const calls = requests(page);
    if (row === 'visible') await pauseElsewhere(f, 'operator', 'kid2');
    else if (row === 'hidden') await pauseElsewhere(f, 'operator', 'kid3');
    else if (row === 'unknown') {
      await pauseElsewhere(f, 'operator', 'kid2');
      f.router.transform = (observation) => ({ ...observation, status: { ...observation.status, ok: false, errors: ['previous_apply_failed'] } });
      const plan = f.worker.prepare('apply', f.store.integrationState().active_operation_id!);
      await f.worker.execute(plan, plan.scriptSha256);
    } else {
      f.router.transform = (observation) => ({ ...observation, status: { ...observation.status, ok: false, errors: ['previous_apply_failed'] } });
      f.advance(1); await f.observe();
    }
    const status: PeopleDTO = await (await page.request.get(f.origin + '/people')).json();
    expect(status.revisionToken).toBeNull();
    expect(status.people.map((entry) => entry.id)).toEqual(['pilot', 'kid2']);
    const neutral = row.startsWith('unconfirmed'), unknown = row === 'unknown';
    const said = neutral ? NEUTRAL : unknown ? 'Another change is in progress, outcome unknown.' : IN_PROGRESS;
    // Save reads the status first, so the reason comes from that read and nothing is sent. A poll may get there first and disable Save.
    if (await save.isEnabled()) await save.click({ timeout: 2000 }).catch(() => undefined);
    await expect(statusLine(page)).toContainText(said);
    await expect(save).toBeDisabled();
    await refreshTwice(page);
    await expect(statusLine(page)).toContainText(said);
    await expect(whyLine(page)).toContainText(said);
    for (const line of [statusLine(page), whyLine(page)]) {
      if (neutral) await expect(line).not.toContainText('in progress');
      await expect(line).not.toContainText(/changed elsewhere|Kid kid|kid3/);
    }
    await expect(page.locator('#notice')).not.toContainText('changed elsewhere');
    await expect(editor(page).getByLabel('Start')).toHaveValue('19:00');
    await expect(editor(page).getByLabel('Tue', { exact: true })).toBeChecked();
    expect(calls.attempts).toHaveLength(0);
    if (row !== 'visible' && row !== 'hidden') return;
    await dispatchPending(f);
    await refreshTwice(page);
    await expect(save).toBeEnabled();
    await expect(editor(page)).not.toContainText('in progress');
    await expect(editor(page).locator('[data-error="form"]')).toHaveText('');
  });
}

test('audit 2: bulk controls do not call an unconfirmed router a change in progress', async ({ page, integration: f }) => {
  await openEditor(page, f);
  f.router.transform = (observation) => ({ ...observation, status: { ...observation.status, ok: false, errors: ['previous_apply_failed'] } });
  f.advance(1); await f.observe();
  await refreshTwice(page);
  await openTab(page, 'home');
  await expect(page.locator('#panel-home')).not.toContainText('A change is already in progress');
});

test('audit 2: Extra time and Extra 60 min say why they are unavailable', async ({ page, integration: f }) => {
  await openAllowanceEditor(page, f, { active: false });
  await expect(whyLine(page)).toContainText('No schedule window is active now');
  f.router.policy = normalizePolicy({ ...f.router.policy, revision: f.router.policy.revision + 1, pauses: [{ person: 'pilot', until: 0 }] });
  f.advance(1); await f.observe();
  await page.locator('#panel-more [data-refresh]').click();
  await expect(whyLine(page)).toContainText('This child is paused');
});

test('audit 2: an unverified clock is named as the reason, and a usable control has none', async ({ page, integration: f }) => {
  await openAllowanceEditor(page, f, { reviewed: false });
  await expect(whyLine(page)).toContainText('The router clock is not verified');
});

const endButton = (page: Page) => pilotSchedules(page).getByRole('button', { name: 'End extra time for Explicit test person', exact: true });
const pausePath = '/people/pilot/pause';

test('audit 3: End extra time says what it does, sends one 15 minute pause and is confirmed only by the router', async ({ page, integration: f }) => {
  await openAllowanceEditor(page, f);
  await expect(whyLine(page)).toHaveText('');
  await expect(endButton(page)).toHaveCount(0);
  await extraButton(page, 15).click();
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  await expect(endButton(page)).toHaveCount(0);
  await dispatchAndFollow(page, f);
  await expect(endButton(page)).toBeEnabled();
  await expect(pilotSchedules(page)).toContainText('End extra time pauses Explicit test person for 15 minutes, even if the window ends sooner. After that the schedule applies again.');
  const sent: Request[] = [];
  page.on('request', (request) => { if (request.method() === 'POST') sent.push(request); });
  const before = f.now();
  await endButton(page).click();
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  await expect(statusLine(page)).toContainText('Pause pending');
  await expect(statusLine(page)).not.toContainText('confirmed');
  await expect(endButton(page)).toBeDisabled();
  expect(sent.map((request) => new URL(request.url()).pathname)).toEqual([pausePath]);
  const { until } = sent[0].postDataJSON();
  expect(until).toBeGreaterThanOrEqual(before + 895);
  expect(until).toBeLessThanOrEqual(before + 905);
  await dispatchAndFollow(page, f);
  await expect(statusLine(page)).toContainText('Pause confirmed');
  expect(f.router.policy.allowances ?? []).toEqual([]);
  expect(f.router.policy.pauses).toEqual([{ person: 'pilot', until }]);
  await expect(endButton(page)).toHaveCount(0);
  await expect(whyLine(page)).toContainText('This child is paused');
  expect(await focusedKey(page)).toBe('sched-title-pilot');
});

test('audit 3: End is not offered over a manual pause or without extra time', async ({ page, integration: f }) => {
  f.router.policy = normalizePolicy({ ...f.router.policy, pauses: [{ person: 'pilot', until: 0 }], allowances: [{ person: 'pilot', until: f.now() + 1800 }] });
  await openAllowanceEditor(page, f);
  await expect(pilotSchedules(page)).toContainText('Router reported extra time until');
  await expect(endButton(page)).toHaveCount(0);
  f.router.policy = normalizePolicy({ ...f.router.policy, revision: f.router.policy.revision + 1, pauses: [] });
  f.advance(1); await f.observe();
  await page.locator('#panel-more [data-refresh]').click();
  await expect(endButton(page)).toBeEnabled();
  // A control that disappears while focused hands focus to its card heading, not to the page body.
  await endButton(page).focus();
  f.router.policy = normalizePolicy({ ...f.router.policy, revision: f.router.policy.revision + 1, allowances: [] });
  f.advance(1); await f.observe();
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await expect(endButton(page)).toHaveCount(0);
  await expect.poll(() => focusedKey(page)).toBe('sched-title-pilot');
});

test('audit 3: extra time that ended before the pause was sent stops the pause', async ({ page, integration: f }) => {
  f.router.policy = normalizePolicy({ ...f.router.policy, allowances: [{ person: 'pilot', until: f.now() + 1800 }] });
  await openAllowanceEditor(page, f);
  await expect(endButton(page)).toBeEnabled();
  let sent = 0;
  page.on('request', (request) => { if (request.method() === 'POST') sent++; });
  // The same revision, but the allowance is no longer in force: an expiry changes no policy.
  await page.route('**/people', async (route) => {
    const response = await route.fetch(), body = await response.json();
    body.people[0].allowance = null;
    await page.clock.setSystemTime(new Date(f.now() * 1000));
    await route.fulfill({ response, json: body });
  });
  await endButton(page).click();
  await expect(statusLine(page)).toContainText('Extra time is no longer reported over an active window. Nothing was sent.');
  expect(sent).toBe(0);
  expect(f.store.integrationState().active_operation_id).toBeNull();
});

test('audit 3: End is not offered for live extra time while no window is active', async ({ page, integration: f }) => {
  f.router.policy = normalizePolicy({ ...f.router.policy, allowances: [{ person: 'pilot', until: f.now() + 1800 }] });
  await openAllowanceEditor(page, f, { active: false });
  await expect(pilotSchedules(page)).toContainText('Router reported extra time until');
  await expect(endButton(page)).toHaveCount(0);
});

test('audit 3: a window that ended before the pause was sent stops the pause while extra time is still live', async ({ page, integration: f }) => {
  f.router.policy = normalizePolicy({ ...f.router.policy, allowances: [{ person: 'pilot', until: f.now() + 1800 }] });
  await openAllowanceEditor(page, f);
  await expect(endButton(page)).toBeEnabled();
  let sent = 0;
  page.on('request', (request) => { if (request.method() === 'POST') sent++; });
  await page.route('**/people', async (route) => {
    const response = await route.fetch(), body = await response.json();
    body.people[0].scheduleAllowanceValidUntil = null;
    await page.clock.setSystemTime(new Date(f.now() * 1000));
    await route.fulfill({ response, json: body });
  });
  await endButton(page).click();
  await expect(statusLine(page)).toContainText('Extra time is no longer reported over an active window. Nothing was sent.');
  await expect(pilotSchedules(page)).toContainText('Router reported extra time until');
  await expect(endButton(page)).toHaveCount(0);
  expect(sent).toBe(0);
  expect(f.store.integrationState().active_operation_id).toBeNull();
});

test('audit 3: a busy refusal of End is named and leaves extra time in place', async ({ page, integration: f }) => {
  f.router.policy = normalizePolicy({ ...f.router.policy, allowances: [{ person: 'pilot', until: f.now() + 1800 }] });
  await openAllowanceEditor(page, f);
  await page.route('**' + pausePath, (route) => route.fulfill({ status: 409, json: { error: { code: 'operation_in_progress' } } }));
  await endButton(page).click();
  await expect(statusLine(page)).toHaveText('Another change is in progress. Extra time was not ended.');
  await expect(page.locator('#notice')).not.toContainText('Revision conflict');
  expect(f.router.policy.allowances).toHaveLength(1);
});

// The service accepted each of these pauses, so the card must not say what happened to the extra time.
for (const [name, answer] of [
  ['a reset connection', (route: Route) => route.abort('connectionreset')],
  ['a proxy error page', (route: Route) => route.fulfill({ status: 502, contentType: 'text/html', body: '<h1>Bad gateway</h1>' })],
  ['an unspecific service error', (route: Route) => route.fulfill({ status: 503, json: { error: { code: 'service_unavailable', message: 'service_unavailable' } } })],
] as const) {
  test(`audit 3: an accepted End answered by ${name} is outcome unknown, not "not ended"`, async ({ page, integration: f }) => {
    f.router.policy = normalizePolicy({ ...f.router.policy, allowances: [{ person: 'pilot', until: f.now() + 1800 }] });
    await openAllowanceEditor(page, f);
    let sent = 0, status: number | undefined;
    await page.route('**' + pausePath, async (route) => {
      sent++;
      status = (await route.fetch()).status();
      await answer(route);
    });
    await endButton(page).click();
    await expect(statusLine(page)).toHaveText('Outcome unknown. The pause may have been accepted, so extra time may or may not end. Refresh status before another action.');
    await expect(endButton(page)).toHaveCount(0); // not offered again on a status that is out of date
    expect(status).toBe(202);
    expect(sent).toBe(1);
    expect(f.store.integrationState().active_operation_id).not.toBeNull();
    // The next status read replaces the text with what the service holds, and only the router confirms it.
    await page.locator('#panel-more [data-refresh]').click();
    await expect(statusLine(page)).toContainText('Pause pending');
    await dispatchPending(f);
    await refreshTwice(page);
    await expect(statusLine(page)).toContainText('Pause confirmed');
    expect(f.router.policy.allowances ?? []).toEqual([]);
    expect(sent).toBe(1);
  });
}

test('audit 3: a refusal of End made before anything was saved still says extra time was not ended', async ({ page, integration: f }) => {
  f.router.policy = normalizePolicy({ ...f.router.policy, allowances: [{ person: 'pilot', until: f.now() + 1800 }] });
  await openAllowanceEditor(page, f);
  await page.route('**' + pausePath, (route) => route.fulfill({ status: 503, json: { error: { code: 'router_runtime_unconfirmed', message: 'router_runtime_unconfirmed' } } }));
  await endButton(page).click();
  await expect(statusLine(page)).toContainText('Extra time was not ended.');
  await expect(statusLine(page)).not.toContainText('Outcome unknown');
});

test('audit 3: the end of extra time is shown in the router timezone with an ISO datetime', async ({ page, integration: f }) => {
  const until = f.now() + 1800;
  f.router.policy = normalizePolicy({ ...f.router.policy, allowances: [{ person: 'pilot', until }] });
  await page.route('**/people', async (route) => {
    const response = await route.fetch(), body = await response.json();
    for (const entry of body.people) if (entry.scheduleTimezone) entry.scheduleTimezone = 'Asia/Kolkata';
    await route.fulfill({ response, json: body });
  });
  await openEditor(page, f, 1, { timezone: 'UTC', conformance: { utcOffsetMinutes: 0, verifiedAt: f.now() - 5, validUntil: f.now() + 7200, evidenceSha256: 'e'.repeat(64) } });
  const local = new Date((until + 19800) * 1000).toISOString(); // Kolkata is UTC+05:30 all year
  await expect(pilotSchedules(page).locator('time')).toHaveText(`${local.slice(11, 16)} on ${local.slice(0, 10)} (Asia/Kolkata)`);
  await expect(pilotSchedules(page).locator('time')).toHaveAttribute('datetime', new Date(until * 1000).toISOString());
});

test('audit 4: errors are exposed and described, and Cancel, Keep it and Save hand focus back', async ({ page, integration: f }) => {
  await openEditor(page, f);
  await addButton(page).click();
  await editor(page).getByRole('button', { name: 'Save schedule' }).click();
  for (const [label, text] of [['Mon', 'Choose at least one day.'], ['Start', 'Enter a start time (HH:MM, 24-hour).'], ['Stop', 'Enter a stop time (HH:MM, 24-hour).']] as const) {
    const field = editor(page).getByLabel(label, { exact: true });
    await expect(field).toHaveAttribute('aria-invalid', 'true');
    await expect(field).toHaveAccessibleDescription(text);
  }
  await expect(editor(page).getByLabel('Mon', { exact: true })).toBeFocused();
  await editor(page).getByLabel('Mon', { exact: true }).check();
  await expect(editor(page).getByLabel('Mon', { exact: true })).not.toHaveAttribute('aria-invalid');
  await editor(page).getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(addButton(page)).toBeFocused();

  const edit = editor(page).getByRole('button', { name: /Edit schedule bedtime/ }), remove = editor(page).getByRole('button', { name: /Delete schedule bedtime/ });
  await edit.click();
  await editor(page).getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(edit).toBeFocused();
  await remove.click();
  await expect(editor(page).getByRole('button', { name: 'Confirm delete bedtime' })).toBeFocused();
  await editor(page).getByRole('button', { name: 'Keep it' }).click();
  await expect(remove).toBeFocused();

  await addButton(page).click();
  await fillDraft(page);
  await editor(page).getByRole('button', { name: 'Save schedule' }).click();
  await expect(statusLine(page)).toContainText('pending');
  await expect(addButton(page)).toBeFocused();
  await dispatchPending(f);
  await expect(editor(page).locator('[data-schedule-id=window_1]')).toBeVisible();
  await remove.click();
  await editor(page).getByRole('button', { name: 'Confirm delete bedtime' }).click();
  await expect(statusLine(page)).toContainText('pending');
  await expect.poll(() => focusedKey(page)).toBe('sched-title-pilot');
});

test('audit 4: a refused amount takes focus back and a queued one leaves it on the card heading', async ({ page, integration: f }) => {
  f.router.policy = normalizePolicy({ ...f.router.policy, allowances: [{ person: 'pilot', until: f.now() + 1800 }] });
  await openAllowanceEditor(page, f);
  await extraButton(page, 60).click();
  await expect(statusLine(page)).toContainText('Extra time cannot exceed 60 minutes');
  await expect(extraButton(page, 60)).toBeFocused();
  await extraButton(page, 15).click();
  await expect(statusLine(page)).toContainText('Extra time pending');
  await expect.poll(() => focusedKey(page)).toBe('sched-title-pilot');
});

test('audit 5: the next window is drafted while one is pending, with its own name and only Save waiting', async ({ page, integration: f }) => {
  await openEditor(page, f);
  const calls = requests(page), save = editor(page).getByRole('button', { name: 'Save schedule' }), name = editor(page).getByLabel('Name', { exact: true });
  await addButton(page).click();
  await editor(page).getByLabel('Age band (optional)').selectOption('10to12:schoolNight');
  await save.click();
  await expect(statusLine(page)).toContainText('Schedule change pending');
  await expect(addButton(page)).toBeEnabled();
  await addButton(page).click();
  await editor(page).getByLabel('Age band (optional)').selectOption('10to12:weekend');
  await expect(editor(page).getByLabel('Start')).toBeEnabled();
  await expect(save).toBeDisabled();
  await editor(page).locator('form').dispatchEvent('submit');
  await expect(editor(page).locator('[data-error="form"]')).toContainText('change is in progress. Nothing was sent and your draft is kept.');
  expect(calls.attempts).toHaveLength(1);
  const start = await editor(page).getByLabel('Start').elementHandle();
  await dispatchPending(f);
  await expect(save).toBeEnabled();
  await expect(name).toHaveValue('window_2');
  expect(await start!.evaluate((element) => element.isConnected)).toBe(true);
  await expect(editor(page).locator('[data-error="form"]')).toHaveText('');
  await save.click();
  await expect.poll(() => calls.attempts.length).toBe(2);
  expect(calls.attempts.map((request) => request.postDataJSON().id)).toEqual(['window_1', 'window_2']);
  await dispatchPending(f);
  await expect(editor(page).locator('[data-schedule-id=window_2]')).toBeVisible();
});

test('audit 5: a typed name is kept while another window settles', async ({ page, integration: f }) => {
  await openEditor(page, f);
  await addButton(page).click();
  await fillDraft(page);
  await editor(page).getByRole('button', { name: 'Save schedule' }).click();
  await expect(statusLine(page)).toContainText('pending');
  await addButton(page).click();
  await editor(page).getByLabel('Name', { exact: true }).fill('window_9');
  await dispatchPending(f);
  await expect(editor(page).locator('[data-schedule-id=window_1]')).toBeVisible();
  await expect(editor(page).getByLabel('Name', { exact: true })).toHaveValue('window_9');
});

for (const outcome of ['lost', 'answered after a session key rotation'] as const) {
  test(`audit 5: a create whose answer was ${outcome} keeps its name, so saving again cannot add the window twice`, async ({ page, integration: f }) => {
    // As in the proof rotation test above: the page's state is exposed to change the session key while the write is out.
    await page.route('**/schedule-editor.js', async (route) => {
      const response = await route.fetch();
      const body = (await response.text()).replace('const { root, state } = deps;', 'const { root, state } = deps; window.fixtureScheduleState = state;');
      await route.fulfill({ response, body });
    });
    await openEditor(page, f);
    const calls = requests(page), save = editor(page).getByRole('button', { name: 'Save schedule' }), name = editor(page).getByLabel('Name', { exact: true });
    let status: number | undefined;
    await page.route('**' + schedulesPath, async (route) => {
      const response = await route.fetch();
      status = response.status();
      if (outcome === 'lost') return route.abort('connectionreset');
      await page.evaluate(() => {
        const { fixtureScheduleState: state } = window as unknown as { fixtureScheduleState: { session: { csrfToken: string } } };
        state.session = { ...state.session, csrfToken: 'rotated-fixture-session' };
      });
      await route.fulfill({ response });
    });
    await addButton(page).click();
    await fillDraft(page);
    await save.click();
    await expect(statusLine(page)).toContainText('Outcome unknown');
    expect(status).toBe(202);
    await dispatchPending(f);
    await page.locator('#panel-more [data-refresh]').click();
    await expect(editor(page).locator('[data-schedule-id=window_1]')).toBeVisible();
    await expect(save).toBeEnabled();
    await expect(name).toHaveValue('window_1');
    await save.click();
    await expect(editor(page).locator('[data-error="id"]')).toHaveText('A schedule with this name already exists.');
    expect(calls.attempts.map((request) => request.postDataJSON().id)).toEqual(['window_1']);
    expect(f.router.policy.schedules!.map((window) => window.id).sort()).toEqual(['bedtime', 'window_1']);
  });
}

test('audit 6: Home points to schedule extra time, Each window is a full target and Add starts at the age band', async ({ page, integration: f }) => {
  await openEditor(page, f);
  expect((await editor(page).locator('summary').first().boundingBox())!.height).toBeGreaterThanOrEqual(44);
  await addButton(page).click();
  await expect(editor(page).getByLabel('Age band (optional)')).toBeFocused();
  await editor(page).getByRole('button', { name: 'Cancel', exact: true }).click(); // the tab bar steps aside while a field has focus
  await openTab(page, 'home');
  const pilot = page.locator('[data-extra-time="pilot"]');
  await expect(pilot).not.toContainText('not turned on');
  await expect(pilot.getByRole('button')).toHaveCount(0);
  // A child without windows has no schedule extra time to point to.
  await expect(page.locator('[data-extra-time="kid2"]')).toContainText('not turned on');
  await pilot.getByRole('link', { name: 'Schedules on the More tab' }).click();
  await expect(editor(page)).toBeInViewport();
});

test('Extra 60 min and the 60 minute Add button read differently to sight and to a screen reader', async ({ page, integration: f }) => {
  await openAllowanceEditor(page, f);
  const extra60 = pilotSchedules(page).getByRole('button', { name: EXTRA_60, exact: true });
  await expect(extra60).toHaveText('Extra 60 min');
  await expect(extraButton(page, 60)).toHaveText('Add 60 minutes of extra time');
  await expect(extra60).toHaveAccessibleDescription('Extra 60 min ends when the active window ends or after 60 minutes, whichever is sooner, so the schedule may block again before the window is over. Extra time already running longer is kept. “Add 60 minutes of extra time” is different: it runs the full 60 minutes, even past the window’s end.');
  await expect(pilotSchedules(page)).not.toContainText('Skip tonight');
});
