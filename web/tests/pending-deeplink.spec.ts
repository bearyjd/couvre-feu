import { test, expect, enroll, openTab } from './browser-fixture.ts';
import type { Page } from '@playwright/test';

// Roadmap v2 5.1: the push link (#home/requests) and the "N waiting" count. MOCK answers GET /time-requests from the test;
// the server side of "who may decide" (404 for everyone else) is covered in service/tests/time-requests-integration.test.ts.
test.use({ serviceWorkers: 'block' });
test.setTimeout(90000);
test.afterEach(async ({ page }) => { await page.unrouteAll({ behavior: 'ignoreErrors' }); });

const NOW = Math.floor(Date.now() / 1000);
const item = (n: number, state = 'pending') => ({
  id: `${String(n).repeat(8)}-1111-4111-8111-111111111111`, personId: 'alex', minutes: 30, reason: null, state,
  createdAt: NOW - 30, expiresAt: NOW + 800, decidedBy: null, decidedAt: null, grantedMinutes: null, allowanceUntil: null,
  code: null, repause: 'none', repauseOverdue: false, repauseError: null,
});
type Answer = { status?: number; requests?: unknown[]; hang?: boolean };
async function mockList(page: Page, answer: () => Answer) {
  await page.route((url) => url.pathname === '/time-requests', (route) => {
    const { status = 200, requests = [], hang } = answer();
    if (hang) return; // never answered: what is on screen only gets older
    return status === 200 ? route.fulfill({ json: { links: [{ personId: 'alex', active: false, createdAt: null }], requests } })
      : route.fulfill({ status, json: { error: { code: status === 404 ? 'route_not_found' : 'internal_error', message: 'Not available.' } } });
  });
}
const badge = (page: Page) => page.locator('#tab-home .tab-badge');
const heading = (page: Page) => page.locator('#time-requests .waiting-count');
async function expectWaiting(page: Page, total: number) {
  await expect(badge(page)).toHaveText(String(total));
  await expect(page.locator('#tab-home')).toHaveAttribute('aria-label', `Home, ${total} waiting`);
  await expect(page.locator('#time-requests .waiting-count')).toHaveText(`${total} waiting`);
}
async function expectNoCount(page: Page) {
  await expect(badge(page)).toBeHidden();
  await expect(page.locator('#tab-home')).toHaveAttribute('aria-label', 'Home');
  await expect(heading(page)).toBeHidden();
}

test('MOCK: counts only pending requests, on the Home tab from any tab and in the card', async ({ page, demo }) => {
  await mockList(page, () => ({ requests: [item(1), item(2), item(3, 'declined'), item(4, 'approving')] }));
  await enroll(page, demo, 'bryn');
  await expectWaiting(page, 2);
  await openTab(page, 'alerts');
  await expect(badge(page)).toHaveText('2');
});

test('MOCK: an empty list shows no count and points a non-request notification to Alerts', async ({ page, demo }) => {
  await mockList(page, () => ({ requests: [item(3, 'declined')] }));
  await enroll(page, demo, 'bryn');
  await expect(page.locator('#time-requests')).toContainText('No pending requests.');
  await expectNoCount(page);
  await page.locator('#time-requests').getByRole('link', { name: 'Open Alerts' }).click();
  await expect(page.locator('#tab-alerts')).toHaveAttribute('aria-selected', 'true');
});

test('MOCK: someone who may not decide gets no count and no card, and the link lands on Home', async ({ page, demo }) => {
  await mockList(page, () => ({ status: 404 }));
  await enroll(page, demo, 'bryn');
  await page.goto(`${demo.origin}/#home/requests`);
  await expect(page.locator('#tab-home')).toHaveAttribute('aria-selected', 'true');
  await expect(page.locator('#people')).toBeVisible();
  await expect(page.locator('#time-requests')).toBeHidden();
  await expectNoCount(page);
});

test('MOCK: the link survives the passkey gate and opens the pending requests after sign-in', async ({ page, demo }) => {
  await page.setViewportSize({ width: 390, height: 500 });
  await mockList(page, () => ({ requests: [item(1)] }));
  await enroll(page, demo, 'bryn');
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.locator('#auth-view')).toBeVisible();
  await expectNoCount(page);
  await page.goto('about:blank');
  await page.goto(`${demo.origin}/#home/requests`); // what tapping the notification opens
  await expect(page.locator('#auth-view')).toBeVisible();
  await expect(page.locator('#time-requests')).toBeHidden();
  await page.getByRole('button', { name: 'Sign in with a passkey' }).click();
  await expect(page.locator('.time-request')).toBeVisible();
  await expect(page.locator('.time-request')).toContainText('Alex (fictional) asks', { timeout: 2000 }); // the name, not the id, without waiting for a poll
  await expect(page.locator('#tab-home')).toHaveAttribute('aria-selected', 'true');
  await expect.poll(() => page.evaluate(() => Math.round(document.querySelector('#time-requests')!.getBoundingClientRect().top))).toBeLessThanOrEqual(2);
  expect(await page.evaluate(() => location.hash)).toBe('#home/requests');
  await expectWaiting(page, 1);
});

test('MOCK: offline and a failed refresh hide the count; a good answer brings it back', async ({ page, demo }) => {
  let status = 200;
  await mockList(page, () => ({ status, requests: [item(1)] }));
  await enroll(page, demo, 'bryn');
  await expectWaiting(page, 1);
  await page.context().setOffline(true);
  await expectNoCount(page);
  await page.context().setOffline(false);
  await expect(badge(page)).toHaveText('1', { timeout: 15000 }); // back with the next answer, not with the old list
  await expectWaiting(page, 1);
  status = 500;
  await expect(badge(page)).toBeHidden({ timeout: 15000 });
  await expectNoCount(page);
  status = 200;
  await expect(badge(page)).toHaveText('1', { timeout: 15000 }); // the next 5 second poll brings it back
  await expectWaiting(page, 1);
});

// Only the age limit may hide the count here: a hidden page stops reading, so nothing fails and the app stays online.
test('MOCK: a list that stops being refreshed keeps its count for 30 seconds, then loses it', async ({ page, demo }) => {
  let reads = 0;
  await page.clock.install();
  await mockList(page, () => { reads += 1; return { requests: [item(1)] }; });
  await enroll(page, demo, 'bryn');
  await expectWaiting(page, 1);
  await page.evaluate(() => Object.defineProperty(document, 'hidden', { configurable: true, get: () => true }));
  await page.waitForTimeout(500); // let a read that was already on its way land
  const readsWhenHidden = reads;
  const later = async (ms: number) => {
    await page.clock.setSystemTime(await page.evaluate(() => Date.now()) + ms); // moves the date without firing timers
    await page.clock.runFor(5000); // one poll, which checks the age
  };
  await later(15000); // the answer is now 20 to 30 seconds old
  await expectWaiting(page, 1);
  await later(10000); // and now more than 30
  await expectNoCount(page);
  expect(reads).toBe(readsWhenHidden);
});

test('MOCK: the count does not carry over to the next session', async ({ page, demo }) => {
  let status = 200;
  await mockList(page, () => ({ status, requests: [item(1)] }));
  await enroll(page, demo, 'bryn');
  await expectWaiting(page, 1);
  await page.getByRole('button', { name: 'Sign out' }).click();
  await expect(page.locator('#auth-view')).toBeVisible();
  expect(await page.locator('#time-requests').getAttribute('data-waiting')).toBeNull();
  status = 404; // the next viewer may not decide
  await page.getByRole('button', { name: 'Sign in with a passkey' }).click();
  await expect(page.locator('#status-view')).toBeVisible();
  await expect(page.locator('#time-requests')).toBeHidden();
  await expectNoCount(page);
});

// The app redraws the card on every render, so a tapped control must stay disabled until the list has been read again.
test('MOCK: a render between the approve answer and the next list does not re-enable the decided request', async ({ page, demo }) => {
  let posts = 0, hold = false;
  const held: Array<() => Promise<void>> = [];
  const approved = { ...item(1, 'approving'), grantedMinutes: 30 };
  await page.route((url) => url.pathname === '/time-requests', async (route) => {
    const answer = () => route.fulfill({ json: { links: [{ personId: 'alex', active: false, createdAt: null }], requests: [posts ? approved : item(1)] } });
    if (hold) { held.push(answer); return; }
    await answer();
  });
  await page.route((url) => url.pathname.endsWith('/approve'), (route) => { posts += 1; hold = true; return route.fulfill({ json: { request: approved } }); });
  await enroll(page, demo, 'bryn');
  const grant = page.getByRole('button', { name: 'Grant 30 minutes for Alex (fictional)' });
  await grant.click();
  await expect.poll(() => held.length).toBeGreaterThan(0); // the approve is answered; the read that follows it is not
  await page.locator('#refresh').click(); // any app render
  await expect(page.locator('#refresh')).toBeEnabled();
  expect(await grant.isDisabled()).toBe(true); // read once: a retrying check would wait out the window under test
  expect(await page.getByRole('button', { name: 'Decline request from Alex (fictional)' }).isDisabled()).toBe(true);
  expect(await page.locator('.time-request').textContent()).toContain('Applying…');
  hold = false;
  for (const answer of held.splice(0)) await answer();
  await expect(page.locator('.time-request-history')).toContainText('waiting for the router to confirm');
  expect(posts).toBe(1);
});
