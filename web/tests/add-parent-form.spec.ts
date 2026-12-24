// The Add a parent form against a list of children (GET /people) that is late, fails, is empty or changes while the form is open.
import type { Page } from '@playwright/test';
import { enroll, expect, holdRefresh, openTab, pressAcross, test, virtualAuthenticator } from './browser-fixture.ts';

test.use({ serviceWorkers: 'block' });
test.setTimeout(60000);
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

const RAW = /\b[a-z]+_[a-z_]+\b/;
const ALEX = 'Alex (fictional)', BLAIR = 'Blair (fictional)', CASEY = 'Casey (fictional)';
const panelOf = (page: Page) => page.locator('#accounts-panel');
const formOf = (page: Page) => panelOf(page).locator('form.account-form');
const box = (page: Page, name: string) => formOf(page).getByRole('checkbox', { name });
const create = (page: Page) => formOf(page).getByRole('button', { name: 'Create account' });
const nameField = (page: Page) => formOf(page).getByLabel('New parent name');
const note = (page: Page) => formOf(page).locator('[data-scope-note]');

type Person = { id: string; name: string };
/** Every GET /people from now on goes through `answer`: a changed list, a failure, or a wait. */
async function peopleAnswers(page: Page) {
  const control = { change: (people: Person[]) => people, fail: null as null | 'refused' | 'lost', hold: null as null | Promise<void> };
  await page.route('**/people', async (route) => {
    try {
      const fail = control.fail;
      await control.hold;
      if (fail === 'lost') { await route.abort(); return; }
      if (fail === 'refused') { await route.fulfill({ status: 503, json: { error: { code: 'zz_odd_code', message: 'zz_odd_code' } } }); return; }
      const response = await route.fetch(), body = await response.json();
      await route.fulfill({ response, json: { ...body, people: control.change(body.people) } });
    } catch { /* the page is closing */ }
  });
  return control;
}
function gate() { let open!: () => void; const wait = new Promise<void>((resolve) => { open = resolve; }); return { wait, open }; }
/** The page's own background status read, start to end. */
async function reread(page: Page) {
  const answer = page.waitForResponse((r) => new URL(r.url()).pathname === '/people');
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')));
  await answer;
}
/** What the page sent for the new account: the change the passkey is bound to, and the change itself. */
function sentScopes(page: Page) {
  const steps: string[][] = [], posts: string[][] = [];
  page.on('request', (request) => {
    const path = new URL(request.url()).pathname;
    if (request.method() !== 'POST') return;
    if (path === '/step-up/options') steps.push(request.postDataJSON().params.personIds);
    if (path === '/admin/accounts') posts.push(request.postDataJSON().personIds);
  });
  return { steps, posts };
}
const scopeOf = (demo: { store: { get: <T>(sql: string, ...args: string[]) => T | undefined } }, name: string) =>
  JSON.parse(demo.store.get<{ person_ids: string }>('SELECT person_ids FROM accounts WHERE display_name=?', name)?.person_ids ?? 'null');

test('the form drawn before the first list of children has arrived still gets its choices, and the account is created', async ({ page, demo }) => {
  const people = await peopleAnswers(page), first = gate();
  people.hold = first.wait;
  await page.goto(demo.origin);
  await virtualAuthenticator(page);
  await page.getByLabel('One-use enrollment token').fill(demo.token('jd'));
  await page.getByRole('button', { name: 'Create a demo passkey' }).click();
  // The accounts have been read and the form is drawn while GET /people is still open.
  await expect(formOf(page)).toBeAttached();
  first.open();
  await expect(page.locator('#status-view')).toBeVisible();
  await openTab(page, 'more');
  await nameField(page).fill(CASEY);
  await create(page).click();
  await expect(panelOf(page).getByRole('status')).toContainText(`Created ${CASEY}`);
  expect(scopeOf(demo, CASEY)).toEqual(['alex', 'blair']);
});

test('while the list is loading or cannot be loaded the form says so and sends nothing; a typed name, the role and the focus stay', async ({ page, demo }) => {
  await enroll(page, demo, 'jd');
  const people = await peopleAnswers(page), sent = sentScopes(page);
  // After a lost connection the page shows its saved status first: that list is not known to be current, so the form does not use it.
  people.fail = 'lost';
  await page.reload();
  await expect(page.locator('#service-down')).toBeVisible();
  const second = gate();
  people.fail = 'refused'; people.hold = second.wait;
  await page.locator('#service-retry').click();
  await openTab(page, 'more');
  await expect(note(page)).toHaveText('Loading the list of children. An account can be created once it is here.');
  await expect(formOf(page).getByRole('checkbox')).toHaveCount(0);
  await expect(create(page)).toBeDisabled();
  await formOf(page).getByLabel('Role').selectOption('admin');
  await nameField(page).fill(CASEY);
  await nameField(page).press('Enter');
  await create(page).click({ force: true });
  await nameField(page).focus();
  second.open();
  await expect(note(page)).toHaveText('The list of children could not be loaded, so no account can be created now. Refresh the status to try again.');
  await expect(create(page)).toBeDisabled();
  await nameField(page).press('Enter');
  expect(sent.steps).toEqual([]);
  // A press that starts before the list is here does not count, even when the list arrives before the release.
  const third = gate();
  people.fail = null; people.hold = third.wait;
  const answer = page.waitForResponse((r) => new URL(r.url()).pathname === '/people');
  await page.locator('[data-refresh]:visible').click();
  await expect(note(page)).toHaveText('Loading the list of children. An account can be created once it is here.');
  await pressAcross(page, create(page), async () => { third.open(); await answer; await expect(page.locator('#connection')).toContainText('Connected'); await expect(create(page)).toBeDisabled(); });
  await expect(box(page, ALEX)).toBeChecked();
  await expect(box(page, BLAIR)).toBeChecked();
  await expect(note(page)).toHaveText('');
  await expect(nameField(page)).toHaveValue(CASEY);
  await expect(formOf(page).getByLabel('Role')).toHaveValue('admin');
  await create(page).click();
  await expect(panelOf(page).getByRole('status')).toContainText(`Created ${CASEY}`);
  expect(sent.posts).toEqual([['alex', 'blair']]);
});

test('a list that arrives or changes keeps the name, role, unticked children and focus; a new child is shown unticked and is not granted', async ({ page, demo }) => {
  const people = await peopleAnswers(page);
  people.change = (list) => list.filter((person) => person.id !== 'blair');
  await enroll(page, demo, 'jd');
  await openTab(page, 'more');
  const sent = sentScopes(page);
  await expect(box(page, ALEX)).toBeChecked();
  await formOf(page).getByLabel('Role').selectOption('admin');
  await nameField(page).pressSequentially('Casey (fict');
  people.change = (list) => list;
  await reread(page);
  await expect(box(page, BLAIR)).not.toBeChecked();
  await expect(note(page)).toHaveText(`New in this list and not ticked: ${BLAIR}. Tick a name if this account may see it.`);
  await expect(nameField(page)).toBeFocused();
  await page.keyboard.type('ional)');
  await expect(nameField(page)).toHaveValue(CASEY);
  await expect(formOf(page).getByLabel('Role')).toHaveValue('admin');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  // A renamed child keeps its tick and its focus.
  await box(page, ALEX).focus();
  people.change = (list) => list.map((person) => person.id === 'alex' ? { ...person, name: 'Alexis (fictional)' } : person);
  await reread(page);
  await expect(box(page, 'Alexis (fictional)')).toBeChecked();
  await expect(box(page, 'Alexis (fictional)')).toBeFocused();
  await create(page).click();
  await expect(panelOf(page).getByRole('status')).toContainText(`Created ${CASEY}`);
  expect(sent).toEqual({ steps: [['alex']], posts: [['alex']] });
  expect(scopeOf(demo, CASEY)).toEqual(['alex']);
  // The next form starts afresh.
  await expect(nameField(page)).toHaveValue('');
  await expect(note(page)).toHaveText('');
});

test('a child the parent unticked stays unticked, and one that left the list and came back is not ticked again', async ({ page, demo }) => {
  const people = await peopleAnswers(page);
  await enroll(page, demo, 'jd');
  await openTab(page, 'more');
  await box(page, ALEX).uncheck();
  await reread(page);
  await expect(box(page, ALEX)).not.toBeChecked();
  await expect(note(page)).toHaveText('');
  await expect(box(page, BLAIR)).toBeChecked();
  people.change = (list) => list.filter((person) => person.id !== 'blair');
  await box(page, BLAIR).focus();
  await reread(page);
  await expect(box(page, BLAIR)).toHaveCount(0);
  await expect(box(page, ALEX)).toBeFocused();
  people.change = (list) => list;
  await reread(page);
  await expect(box(page, BLAIR)).not.toBeChecked();
});

/**
 * A child really joins or leaves the list only with the admin's own children (`person_ids`). The page then takes the old status off the screen
 * until the new list is here, so a focused field is hidden for a moment. The answer is held until the browser has dropped the focus.
 */
async function rescope(page: Page, demo: { store: { run: (sql: string, ...args: string[]) => unknown } }, ids: string[], during = async () => {}) {
  demo.store.run("UPDATE accounts SET person_ids=? WHERE id='jd'", JSON.stringify(ids));
  const release = await holdRefresh(page);
  await expect(page.locator('#status-view')).toBeHidden();
  await expect.poll(() => page.evaluate(() => document.activeElement === document.body)).toBe(true);
  await during();
  release();
  await expect(page.locator('#status-view')).toBeVisible();
}

test('a child added to the admin’s own children is shown unticked, and the field, box or button that had the focus gets it back', async ({ page, demo }) => {
  demo.store.run("UPDATE accounts SET person_ids=? WHERE id='jd'", JSON.stringify(['alex']));
  await enroll(page, demo, 'jd');
  await openTab(page, 'more');
  await nameField(page).pressSequentially('Casey ional)');
  for (let i = 0; i < 'ional)'.length; i += 1) await page.keyboard.press('ArrowLeft');
  await rescope(page, demo, ['alex', 'blair']);
  await expect(box(page, BLAIR)).not.toBeChecked();
  await expect(box(page, ALEX)).toBeChecked();
  await expect(note(page)).toHaveText(`New in this list and not ticked: ${BLAIR}. Tick a name if this account may see it.`);
  await expect(nameField(page)).toBeFocused();
  await expect(nameField(page)).toBeInViewport();
  await page.keyboard.type('(fict'); // the caret is where it was
  await expect(nameField(page)).toHaveValue(CASEY);
  // A box whose child left the list: the next choice gets the focus.
  await box(page, BLAIR).focus();
  await rescope(page, demo, ['alex']);
  await expect(box(page, BLAIR)).toHaveCount(0);
  await expect(box(page, ALEX)).toBeFocused();
  await rescope(page, demo, ['alex', 'blair']);
  await expect(box(page, ALEX)).toBeFocused();
  await create(page).focus();
  await rescope(page, demo, ['alex']);
  await expect(create(page)).toBeFocused();
});

test('the form does not take the focus back when the parent has moved on', async ({ page, demo }) => {
  await enroll(page, demo, 'jd');
  await openTab(page, 'more');
  await nameField(page).focus();
  // To another control while the list was away.
  await rescope(page, demo, ['alex'], () => page.locator('#logout').focus());
  await expect(box(page, BLAIR)).toHaveCount(0);
  await expect(page.locator('#logout')).toBeFocused();
  // To nowhere, before the list went away.
  await nameField(page).focus();
  await nameField(page).blur();
  await rescope(page, demo, ['alex', 'blair']);
  await expect(box(page, BLAIR)).toBeVisible();
  await expect(nameField(page)).not.toBeFocused();
});

test('with no children at all the form says so and asks for no passkey', async ({ page, demo }) => {
  const people = await peopleAnswers(page), sent = sentScopes(page);
  await enroll(page, demo, 'jd');
  people.change = () => [];
  await reread(page);
  await openTab(page, 'more');
  await expect(note(page)).toHaveText('There are no children yet. Every account needs at least one, so add a child first.');
  await expect(create(page)).toBeDisabled();
  await nameField(page).fill(CASEY);
  await nameField(page).press('Enter');
  await page.waitForTimeout(300);
  expect(sent.steps).toEqual([]);
});

for (const role of ['parent', 'admin']) {
  test(`with no child ticked a new ${role} is explained before any passkey prompt`, async ({ page, demo }) => {
    await enroll(page, demo, 'jd');
    await openTab(page, 'more');
    const sent = sentScopes(page);
    await nameField(page).fill(CASEY);
    await formOf(page).getByLabel('Role').selectOption(role);
    await box(page, ALEX).uncheck(); await box(page, BLAIR).uncheck();
    await create(page).click();
    await expect(note(page)).toHaveText('Tick at least one child first. Nothing was sent.');
    await reread(page);
    await expect(note(page)).toHaveText('Tick at least one child first. Nothing was sent.');
    expect(sent.steps).toEqual([]);
    await box(page, BLAIR).check();
    await expect(note(page)).toHaveText('');
    await nameField(page).press('Enter');
    await expect(panelOf(page).getByRole('status')).toContainText(`Created ${CASEY}`);
    expect(sent).toEqual({ steps: [['blair']], posts: [['blair']] });
  });
}

test('a list that changes while Create account is held down is not drawn until the release: what is sent is what was on screen', async ({ page, demo }) => {
  const people = await peopleAnswers(page);
  await enroll(page, demo, 'jd');
  await openTab(page, 'more');
  const sent = sentScopes(page);
  await nameField(page).fill(CASEY);
  people.change = (list) => list.filter((person) => person.id !== 'blair');
  await pressAcross(page, create(page), async () => { await reread(page); await page.waitForTimeout(5500); await reread(page); await expect(box(page, BLAIR)).toBeChecked(); });
  await expect(panelOf(page).getByRole('status')).toContainText(`Created ${CASEY}`);
  expect(sent).toEqual({ steps: [['alex', 'blair']], posts: [['alex', 'blair']] });
  await expect(box(page, BLAIR)).toHaveCount(0);
});

for (const [step, path] of [['the passkey step', '**/step-up/options'], ['the change', '**/admin/accounts']] as const) {
  for (const [code, text] of [['invalid_person_scope', 'The children chosen for this account were not accepted. Check the list of children, then choose again.'], ['zz_odd_code', 'The service gave no reason.']] as const) {
    test(`${code} answered to ${step} is said in plain words and the form keeps what was entered`, async ({ page, demo }) => {
      await page.route(path, (route) => route.request().method() === 'POST' ? route.fulfill({ status: 400, json: { error: { code, message: code } } }) : route.fallback());
      await enroll(page, demo, 'jd');
      await openTab(page, 'more');
      await nameField(page).fill(CASEY);
      await box(page, ALEX).uncheck();
      await create(page).click();
      await expect(panelOf(page).getByRole('status')).toHaveText(text);
      expect(await panelOf(page).innerText()).not.toMatch(RAW);
      await expect(nameField(page)).toHaveValue(CASEY);
      await expect(box(page, ALEX)).not.toBeChecked();
      await expect(create(page)).toBeEnabled();
    });
  }
}

test('a lost answer to the change is not called a failure: the account may exist', async ({ page, demo }) => {
  await page.route('**/admin/accounts', async (route) => {
    if (route.request().method() !== 'POST') { await route.fallback(); return; }
    await route.fetch(); await route.abort();
  });
  await enroll(page, demo, 'jd');
  await openTab(page, 'more');
  await nameField(page).fill(CASEY);
  await create(page).click();
  await expect(panelOf(page).getByRole('status')).toHaveText('No usable answer came back. The change may have been made: check the list below before you try again.');
  await expect(panelOf(page).locator('[data-account]').filter({ hasText: CASEY })).toBeVisible();
});

test('a failed read of the passkeys or accounts shows no raw code', async ({ page, demo }) => {
  await enroll(page, demo, 'jd');
  await openTab(page, 'more');
  await page.route('**/admin/accounts', (route) => route.fulfill({ status: 503, json: { error: { code: 'zz_odd_code', message: 'zz_odd_code' } } }));
  await panelOf(page).getByRole('button', { name: 'Refresh devices' }).click();
  await expect(panelOf(page).getByRole('status')).toHaveText('The list could not be refreshed: The service gave no reason.');
});
