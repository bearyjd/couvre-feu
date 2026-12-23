// The request card against the real integration service: a pause stays effective while a grant's router-side allowance lifts it.
import type { Page } from '@playwright/test';
import { dispatchPending, expect, signIn, test, type World } from './bulk-fixture.ts';
import { TimeRequestService } from '../../service/src/time-requests.ts';
import { IntegrationGrants } from '../../service/src/integration-allowance.ts';
import { normalizePolicy } from '../../shared/src/router-schema.ts';

test.use({ timeRequests: 'parents' });

const NAME = 'Explicit test person';
const HELD = `The last status read showed a pause for ${NAME}. A 15 minute pause would replace it, even a longer one, so End extra time is not offered. Use Home to change the pause.`;
const CLAIMS = /is paused|blocks access|blocking access|\bblocked\b/;
const PARENT = { id: 'parent', displayName: 'Test parent', role: 'parent' as const, personIds: ['pilot'], permissionVersion: '1' };
const card = (page: Page) => page.locator('#time-requests');
const endButtons = (page: Page) => card(page).getByRole('button', { name: /^End extra time/ });
const pilot = (f: World) => f.policy.people(PARENT).people[0];

type Order = 'people first' | 'requests first';
/**
 * A paused child asks, the parent taps Grant, and the router confirms the allowance. Both reads are the service's own answers. With
 * 'requests first' the page keeps the last GET /people answer from before the confirmation, as when the 10 s refresh has not come
 * round or has stopped; with 'people first' it keeps the last GET /time-requests answer instead. `release` lets the held read through.
 */
async function grantOverPause(page: Page, f: World, until: number, order: Order) {
  f.router.policy = normalizePolicy({ ...f.router.policy, revision: f.router.policy.revision + 1, pauses: [{ person: 'pilot', until }] }, f.config.protectedMacs);
  f.advance(1); await f.observe();
  const own = new TimeRequestService(f.store, f.policy, f.now, undefined, new IntegrationGrants(f.policy));
  const link = await own.issueLink({ ...PARENT, personIds: ['pilot', 'kid2'] }, 'pilot');
  await signIn(page, f, 'parent');
  own.submit(link.token, 30, 'homework', 'client-a');
  await card(page).getByRole('button', { name: `Grant 30 minutes for ${NAME}` }).click({ timeout: 20000 });
  await expect(card(page)).toContainText('Not granted yet');
  const late = order === 'people first' ? '/time-requests' : '/people';
  let held = true, body = '';
  await page.route((url) => url.pathname === late, async (route) => {
    if (route.request().method() !== 'GET') return route.fallback();
    if (held && body) return route.fulfill({ contentType: 'application/json', body });
    const response = await route.fetch();
    if (held) body = await response.text();
    await route.fulfill({ response });
  });
  await expect.poll(() => body, { timeout: 20000 }).not.toBe(''); // a real answer from before the confirmation
  await dispatchPending(f);
  await own.advance();
  expect(pilot(f).effectiveManualPause).not.toBeNull();
  expect(pilot(f).allowance).not.toBeNull(); // the child has access from here on
  return { release: () => { held = false; }, before: () => JSON.parse(body) };
}

test.setTimeout(90000);
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

for (const [name, until] of [['an untimed pause', () => 0], ['a longer timed pause', () => Math.floor(Date.now() / 1000) + 7200]] as const) {
  test(`INTEGRATION: a grant lifting ${name}, seen before the status shows it, makes no claim about access`, async ({ page, integration: f }) => {
    const { release, before } = await grantOverPause(page, f, until(), 'requests first');
    // The shape that was once read as "blocked": a pause, no allowance, healthy.
    expect(before().people.find((person: { id: string }) => person.id === 'pilot')).toMatchObject({ allowance: null, observationHealth: 'healthy', effectiveManualPause: { person: 'pilot' } });
    await expect(card(page)).toContainText('Granted until', { timeout: 20000 }); // no manual refresh
    await expect(card(page)).toContainText(HELD);
    await expect(card(page)).not.toContainText(CLAIMS);
    await expect(endButtons(page)).toHaveCount(0);
    release();
    await page.waitForResponse(async (r) => new URL(r.url()).pathname === '/people' && Boolean((await r.json()).people[0].allowance), { timeout: 20000 });
    await expect(card(page)).toContainText(HELD);
    await expect(card(page)).not.toContainText(CLAIMS);
    await expect(endButtons(page)).toHaveCount(0);
  });
}

test('INTEGRATION: a status that shows the allowance before the requests show the grant makes no claim about access', async ({ page, integration: f }) => {
  const { release } = await grantOverPause(page, f, 0, 'people first');
  await page.waitForResponse(async (r) => new URL(r.url()).pathname === '/people' && Boolean((await r.json()).people[0].allowance), { timeout: 20000 });
  await expect(card(page)).toContainText('Not granted yet');
  await expect(card(page)).not.toContainText(CLAIMS);
  release();
  await expect(card(page)).toContainText('Granted until', { timeout: 20000 });
  await expect(card(page)).toContainText(HELD);
  await expect(card(page)).not.toContainText(CLAIMS);
  await expect(endButtons(page)).toHaveCount(0);
});

test('INTEGRATION: with the router status unconfirmed, the card makes no claim about access', async ({ page, integration: f }) => {
  const { release } = await grantOverPause(page, f, 0, 'requests first');
  release();
  await expect(card(page)).toContainText('Granted until', { timeout: 20000 });
  f.advance(600); // the last observation is now stale, so the service reports no allowance
  await page.getByRole('button', { name: 'Refresh status' }).click();
  await expect(page.locator('#connection')).toContainText('Status needs refresh', { timeout: 20000 });
  expect(pilot(f).allowance).toBeNull();
  await expect(card(page)).toContainText(HELD);
  await expect(card(page)).not.toContainText(CLAIMS);
  await expect(endButtons(page)).toHaveCount(0);
});
