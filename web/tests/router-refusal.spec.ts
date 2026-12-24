// What a parent reads when the router refuses a change (operation error `shared_file_drift`), against the real integration service.
import type { Page } from '@playwright/test';
import { dispatchPending, expect, noHorizontalScroll, signIn, test, type World } from './bulk-fixture.ts';
import { openTab } from './browser-fixture.ts';
import { TimeRequestService } from '../../service/src/time-requests.ts';
import { IntegrationGrants } from '../../service/src/integration-allowance.ts';
import { DAYS, normalizePolicy } from '../../shared/src/router-schema.ts';

test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'wait' }); });

const REFUSED = 'The router refused this request. Nothing changed because of it. A settings file on the router was changed outside Couvre-feu, so the router refuses this until someone has checked that file. '
  + 'Ask the person who runs Couvre-feu to follow docs/runbooks/shared-file-drift.md. Until that is done, the same request can be refused again.';
const RAW = /\b[a-z]+_[a-z_]+\b/;
const bulkStatus = (page: Page) => page.locator('#bulk-panel [data-bulk-status]');
const card = (page: Page, id = 'pilot') => page.locator(`[data-person="${id}"] .operation > strong`);
const refresh = (page: Page) => page.getByRole('button', { name: 'Refresh status' }).click();
async function bulk(page: Page, name: 'Block all kids' | 'Unblock all') {
  await page.locator('#bulk-panel').getByRole('button', { name, exact: true }).click();
  await page.locator('#bulk-panel').getByRole('button', { name: 'Confirm with passkey' }).click();
}
const queued = (f: World) => expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
async function refuse(page: Page, f: World) {
  await queued(f);
  f.router.reject = 'shared_file_drift';
  await dispatchPending(f);
  f.router.reject = null;
  await refresh(page);
}

test('a refused Block all says why, who can check it, and that it is not in force; no child reads as blocked', async ({ page, integration: f }) => {
  await signIn(page, f, 'operator');
  await bulk(page, 'Block all kids');
  await refuse(page, f);
  await expect(bulkStatus(page)).toHaveText(`Block all: Not in force. ${REFUSED}`);
  for (const id of ['pilot', 'kid2', 'kid3']) await expect(card(page, id)).toHaveText(`Block all: Not in force. ${REFUSED}`);
  expect(f.router.policy.pauses).toEqual([]);
  expect(await noHorizontalScroll(page)).toBe(true);
  // The parent can try again: nothing is left locked.
  await expect(page.locator('#bulk-panel').getByRole('button', { name: 'Block all kids' })).toBeEnabled();
});

test('a refused Unblock all says the same and never claims the children are unblocked', async ({ page, integration: f }) => {
  await signIn(page, f, 'operator');
  await bulk(page, 'Block all kids');
  await queued(f); await dispatchPending(f); await refresh(page);
  await expect(bulkStatus(page)).toContainText('Blocking');
  await bulk(page, 'Unblock all');
  await refuse(page, f);
  await expect(bulkStatus(page)).toHaveText(`Unblock all: ${REFUSED}`);
  expect(f.router.policy.pauses).toHaveLength(3);
});

test('a refused Pause and a refused Resume of one child give the same reason', async ({ page, integration: f }) => {
  await signIn(page, f, 'operator');
  await page.locator('[data-person="pilot"] [data-control="pause"]').click();
  await refuse(page, f);
  await expect(card(page)).toHaveText(`Pause: ${REFUSED}`);
  await expect(card(page, 'kid2')).toHaveCount(0);

  await page.locator('[data-person="pilot"] [data-control="pause"]').click();
  await queued(f); await dispatchPending(f); await refresh(page);
  await expect(card(page)).toContainText('confirmed');
  await page.locator('[data-person="pilot"] [data-control="resume"]').click();
  await refuse(page, f);
  await expect(card(page)).toHaveText(`Resume: ${REFUSED}`);
  expect(f.router.policy.pauses).toHaveLength(1);
});

test('a refused schedule change gives the reason in the schedule card and keeps the committed window', async ({ page, integration: f }) => {
  f.config.schedules = { editable: true };
  f.config.scheduleClock = { timezone: 'America/New_York' };
  f.store.run('INSERT INTO schedule_windows(person_id,id,weekdays,start,stop) VALUES(?,?,?,?,?)', 'pilot', 'bedtime', DAYS[0], '20:00', '23:00');
  f.router.policy = normalizePolicy({ ...f.router.policy, revision: f.router.policy.revision + 1, schedules: [{ person: 'pilot', id: 'bedtime', weekdays: [DAYS[0]], start: '20:00', stop: '23:00' }] });
  f.advance(1); await f.observe();
  await signIn(page, f, 'parent');
  await openTab(page, 'more');
  const editor = page.locator('#schedule-editor');
  await editor.getByRole('button', { name: /Edit schedule bedtime/ }).click();
  await editor.getByLabel('Start').fill('19:00');
  await editor.getByRole('button', { name: 'Save schedule' }).click();
  await refuse(page, f);
  await expect(editor).toContainText(`Schedule change: ${REFUSED}`);
  await expect(editor.locator('[data-schedule-id="bedtime"]')).toContainText('20:00');
});

test.describe('request card', () => {
  test.use({ timeRequests: 'parents' });
  test('a refused grant gives the reason and says that no extra time was confirmed', async ({ page, integration: f }) => {
    const parent = { id: 'parent', displayName: 'Test parent', role: 'parent' as const, personIds: ['pilot', 'kid2'], permissionVersion: '1' };
    const own = new TimeRequestService(f.store, f.policy, f.now, undefined, new IntegrationGrants(f.policy));
    const link = await own.issueLink(parent, 'pilot');
    await signIn(page, f, 'parent');
    own.submit(link.token, 30, 'homework', 'client-a');
    await page.locator('#time-requests').getByRole('button', { name: /^Grant 30 minutes/ }).click({ timeout: 20000 });
    await refuse(page, f);
    await own.advance();
    const row = page.locator('.time-request-history li');
    await expect(row).toHaveText(`Explicit test person: Couldn't apply. ${REFUSED} No extra time was confirmed.`, { timeout: 20000 });
    await expect(row).toHaveAttribute('data-code', 'grant_not_applied');
  });
});

test('Block all refused by the service because the status moved on is said in plain words, not as a code', async ({ page, integration: f }) => {
  await page.route('**/bulk/pause-all', (route) => route.fulfill({ status: 409, json: { error: { code: 'revision_conflict', message: 'revision_conflict' } } }));
  await signIn(page, f, 'operator');
  await bulk(page, 'Block all kids');
  await expect(bulkStatus(page)).toHaveText('The status changed in the meantime. Check the current status, then choose again. The change was not made.');
});

for (const [name, path] of [['the change', '**/bulk/pause-all'], ['the passkey step', '**/step-up/options']] as const) {
  test(`an unknown code answered to ${name} is never shown raw`, async ({ page, integration: f }) => {
    await page.route(path, (route) => route.fulfill({ status: 409, json: { error: { code: 'zz_odd_code', message: 'zz_odd_code' } } }));
    await signIn(page, f, 'operator');
    await bulk(page, 'Block all kids');
    await expect(bulkStatus(page)).toContainText('The service gave no reason.');
    await expect(bulkStatus(page)).not.toContainText(RAW);
  });
}

test('a Pause the service refuses with a bare code is not shown raw either', async ({ page, integration: f }) => {
  await page.route('**/people/pilot/pause', (route) => route.fulfill({ status: 503, json: { error: { code: 'router_runtime_unconfirmed', message: 'router_runtime_unconfirmed' } } }));
  await signIn(page, f, 'operator');
  await page.locator('[data-person="pilot"] [data-control="pause"]').click();
  await expect(page.locator('#notice')).toContainText('The request failed: The router is not confirming its current state.');
  await expect(page.locator('#notice')).not.toContainText(RAW);
});
