// The request card against the real integration service: a pause stays effective while a grant's router-side allowance lifts it.
import type { Page } from '@playwright/test';
import { dispatchPending, expect, signIn, test, type World } from './bulk-fixture.ts';
import { TimeRequestService } from '../../service/src/time-requests.ts';
import { IntegrationGrants } from '../../service/src/integration-allowance.ts';
import { normalizePolicy } from '../../shared/src/router-schema.ts';

test.use({ timeRequests: 'parents' });

const NAME = 'Explicit test person';
const REPLACE = `${NAME} has a pause. A 15 minute pause would replace it and could shorten it, so End extra time is not offered. To end the extra time, pause until you resume on Home.`;
const UNCONFIRMED = `${NAME} has a pause, but the current status is not confirmed, so this card cannot say whether it is blocking access. End extra time is not offered.`;
const PARENT = { id: 'parent', displayName: 'Test parent', role: 'parent' as const, personIds: ['pilot'], permissionVersion: '1' };
const card = (page: Page) => page.locator('#time-requests');
const endButtons = (page: Page) => card(page).getByRole('button', { name: /^End extra time/ });
const pilot = (f: World) => f.policy.people(PARENT).people[0];

/** A paused child asks, the parent taps Grant, and the router confirms the allowance. */
async function grantOverPause(page: Page, f: World, until: number) {
  f.router.policy = normalizePolicy({ ...f.router.policy, revision: f.router.policy.revision + 1, pauses: [{ person: 'pilot', until }] }, f.config.protectedMacs);
  f.advance(1); await f.observe();
  const own = new TimeRequestService(f.store, f.policy, f.now, undefined, new IntegrationGrants(f.policy));
  const link = await own.issueLink({ ...PARENT, personIds: ['pilot', 'kid2'] }, 'pilot');
  await signIn(page, f, 'parent');
  own.submit(link.token, 30, 'homework', 'client-a');
  await card(page).getByRole('button', { name: `Grant 30 minutes for ${NAME}` }).click({ timeout: 20000 });
  await expect.poll(() => f.store.integrationState().active_operation_id).not.toBeNull();
  await dispatchPending(f);
  await own.advance();
  await page.getByRole('button', { name: 'Refresh status' }).click();
  await expect(card(page)).toContainText('Granted until', { timeout: 20000 });
}

for (const [name, until] of [['an untimed pause', () => 0], ['a longer timed pause', () => Math.floor(Date.now() / 1000) + 7200]] as const) {
  test(`INTEGRATION: a grant lifting ${name} is not reported as blocked, and End is not offered`, async ({ page, integration: f }) => {
    await grantOverPause(page, f, until());
    expect(pilot(f).effectiveManualPause).not.toBeNull();
    expect(pilot(f).allowance).not.toBeNull();
    await expect(card(page)).toContainText(REPLACE);
    await expect(card(page)).not.toContainText('blocks access');
    await expect(endButtons(page)).toHaveCount(0);
  });
}

test('INTEGRATION: with the router status unconfirmed, the card does not claim a paused child is blocked', async ({ page, integration: f }) => {
  await grantOverPause(page, f, 0);
  f.advance(600); // the last observation is now stale, so the service reports no allowance
  await page.getByRole('button', { name: 'Refresh status' }).click();
  await expect(card(page)).toContainText(UNCONFIRMED, { timeout: 20000 });
  expect(pilot(f).allowance).toBeNull();
  await expect(card(page)).not.toContainText('blocks access');
  await expect(card(page)).not.toContainText('pause until you resume');
  await expect(endButtons(page)).toHaveCount(0);
});
