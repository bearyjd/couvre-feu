import { test as base, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { once } from 'node:events';
import { issueOperatorBootstrap, Auth } from '../../service/src/auth.ts';
import { appServer } from '../../service/src/http.ts';
import { AutomaticDispatch } from '../../service/src/integration-automatic.ts';
import { integrationFixture } from '../../service/tests/fixtures/integration.ts';
import { virtualAuthenticator, openTab } from './browser-fixture.ts';

// Placeholder, locally administered MAC only. The router is the in-process test transport; the test drives the automatic dispatch cycle.
const NEW = '02:10:20:30:41:01';
const MAC_LIKE = /[0-9a-f]{2}(?::[0-9a-f]{2}){5}/i;

const test = base.extend<{ world: ReturnType<typeof integrationFixture> & { origin: string; automatic: AutomaticDispatch; cycle: () => Promise<void> } }>({
  world: async ({}, use) => {
    const f = integrationFixture({ scopeApply: { enabled: true } }), port = Number(process.env.CF_WEB_TEST_PORT ?? '4273'), origin = `http://localhost:${port}`;
    f.config.dispatch = { enabled: true, pollSeconds: 2, maxBackoffSeconds: 8 };
    f.router.reportScope = true; f.router.scopeSeen.add(NEW);
    f.advance(Math.floor(Date.now() / 1000) - f.now()); // the browser checks session expiry against its own clock
    const auth = new Auth(f.store, origin, f.now, { provenance: f.config.provenance, rpName: 'Private integration test' });
    const server = appServer(auth, f.policy, { ...f.config, port, origin, host: `localhost:${port}` });
    server.listen(port, '127.0.0.1'); await once(server, 'listening');
    const automatic = new AutomaticDispatch(f.worker);
    await automatic.tick();
    try { await use({ ...f, origin, automatic, cycle: async () => { f.advance(1); await automatic.tick(); } }); } finally {
      await automatic.stop();
      await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
      f.cleanup();
    }
  },
});
test.use({ serviceWorkers: 'block' });
test.setTimeout(60000);

async function signInOperator(page: Page, f: { origin: string; store: Parameters<typeof issueOperatorBootstrap>[0]; now: () => number }) {
  await page.goto(f.origin);
  await virtualAuthenticator(page);
  await page.getByLabel('One-use enrollment token').fill(issueOperatorBootstrap(f.store, 'operator', f.now()));
  await page.getByRole('button', { name: 'Create a passkey' }).click();
  await expect(page.locator('#status-view')).toBeVisible();
  await openTab(page, 'kids');
}
async function addDevice(page: Page) {
  const child = page.locator('#children-panel [data-entry="pilot"]');
  await child.getByRole('button', { name: 'Add device to Explicit test person' }).click();
  await child.getByLabel('New device name for Explicit test person').fill('Phone');
  await child.getByLabel('Wi-Fi address (MAC) for Explicit test person').fill(NEW);
  await child.getByRole('button', { name: 'Add device', exact: true }).click();
  return child;
}

test('a new device is allowed on the router by the service itself: asking, approved, then added, and no address or command ever shows', async ({ page, world: f }) => {
  await signInOperator(page, f);
  const panel = page.locator('#children-panel'), child = await addDevice(page);
  const waiting = child.locator('[data-pending-scope]');
  await expect(waiting.locator('[data-status="asking"]')).toHaveText('Asking the router…');
  await expect(panel.locator('[data-pending-approval]')).toContainText('Couvre-feu is asking the router');
  await expect(panel.locator('[data-pending-approval]')).not.toContainText('cfctl');
  await expect(child.locator('[data-device]')).toHaveCount(1); // nothing added yet
  // The service sends the change and then observes it; the card follows by itself.
  await f.cycle(); await f.cycle();
  await expect(panel.locator('[data-approved]')).toContainText('Approved: add it now', { timeout: 15000 });
  await expect(waiting).toHaveCount(0);
  await child.getByRole('button', { name: 'Add device to Explicit test person' }).click();
  await child.getByLabel('New device name for Explicit test person').fill('Phone');
  await child.getByLabel('Wi-Fi address (MAC) for Explicit test person').fill(NEW);
  await child.getByRole('button', { name: 'Add device', exact: true }).click();
  await expect(child.locator('[data-device]')).toHaveCount(2);
  expect(await panel.innerText()).not.toMatch(MAC_LIKE);
});

test('when the router will not allow a device the row says why in plain words and the person can try again', async ({ page, world: f }) => {
  f.router.scopeSeen.delete(NEW);
  await signInOperator(page, f);
  const panel = page.locator('#children-panel'), child = await addDevice(page);
  await expect(child.locator('[data-pending-scope] [data-status="asking"]')).toBeVisible(); // queued before the service cycles
  await f.cycle();
  await expect(child.locator('[data-pending-scope] [data-status="declined"]')).toHaveText('The router said no', { timeout: 15000 });
  await expect(child.locator('[data-declined]')).toContainText('has not seen this device on the network yet');
  await expect(panel.locator('[data-pending-approval]')).toContainText('The router declined one device');
  expect(await panel.innerHTML()).not.toMatch(MAC_LIKE);
  expect(await panel.innerText()).not.toContain('scope_no_evidence');
  // The device shows up on the network; adding it again asks the router again and it goes through.
  f.router.scopeSeen.add(NEW);
  await child.getByRole('button', { name: 'Add device to Explicit test person' }).click();
  await child.getByLabel('New device name for Explicit test person').fill('Phone');
  await child.getByLabel('Wi-Fi address (MAC) for Explicit test person').fill(NEW);
  await child.getByRole('button', { name: 'Add device', exact: true }).click();
  await expect(child.locator('[data-pending-scope] [data-status="asking"]')).toBeVisible();
  await f.cycle(); await f.cycle();
  await expect(panel.locator('[data-approved]')).toBeVisible({ timeout: 15000 });
});
