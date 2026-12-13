import { test as base, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { startIntegrationDemo, DEMO_TABLET, DEMO_TV, DEMO_LAPTOP } from '../../service/src/demo-integration.ts';
import type { IntegrationDemo } from '../../service/src/demo-integration.ts';
import { virtualAuthenticator, openTab } from './browser-fixture.ts';

// The real parent UI against the fictional router, with the real automatic dispatch cycle (no manual ticks). Fictional addresses only.
const test = base.extend<{ demo: IntegrationDemo }>({
  demo: async ({}, use) => {
    const demo = await startIntegrationDemo({ port: Number(process.env.CF_WEB_TEST_PORT ?? '4273') });
    try { await use(demo); } finally { await demo.stop(); }
  },
});
test.use({ serviceWorkers: 'block' });
test.setTimeout(90000);

async function signIn(page: Page, demo: IntegrationDemo) {
  await page.goto(demo.origin);
  await virtualAuthenticator(page);
  await page.getByLabel('One-use enrollment token').fill(demo.token());
  await page.getByRole('button', { name: 'Create a passkey' }).click();
  await expect(page.locator('#status-view')).toBeVisible();
  await openTab(page, 'kids');
}
async function addDevice(page: Page, label: string, mac: string) {
  const child = page.locator('#children-panel [data-entry="alex"]');
  await child.getByRole('button', { name: 'Add device to Alex' }).click();
  await child.getByLabel('New device name for Alex').fill(label);
  await child.getByLabel('Wi-Fi address (MAC) for Alex').fill(mac);
  await child.getByRole('button', { name: 'Add device', exact: true }).click();
  return child;
}

test('the demo says it is fictional, then walks the whole add flow: allowed, added, declined with a reason, put on the network, added', async ({ page, demo }) => {
  await signIn(page, demo);
  await expect(page.locator('body')).toContainText('Fictional router demo');
  await expect(page.locator('body')).not.toContainText('real router integration');
  const panel = page.locator('#children-panel');
  await expect(panel.locator('[data-entry="alex"] [data-device]')).toHaveCount(1, { timeout: 20000 });

  // 1. A device the fictional router can see: it is asked, allowed, and then added with a second passkey confirmation.
  let child = await addDevice(page, 'Tablet', DEMO_TABLET);
  await expect(child.locator('[data-pending-scope] [data-status="asking"]')).toBeVisible();
  await expect(panel.locator('[data-approved]')).toContainText('Approved: add it now', { timeout: 30000 });
  expect(demo.router.currentScope()).toContain(DEMO_TABLET);
  child = await addDevice(page, 'Tablet', DEMO_TABLET);
  await expect(child.locator('[data-device]')).toHaveCount(2, { timeout: 30000 });
  await expect(child.locator('[data-status="on_router"]')).toHaveCount(2, { timeout: 30000 });

  // 2. A device that is not on the network: the router says no and the card says why.
  await addDevice(page, 'TV', DEMO_TV);
  await expect(child.locator('[data-pending-scope] [data-status="declined"]')).toBeVisible({ timeout: 30000 });
  await expect(child.locator('[data-declined]')).toContainText('has not seen this device on the network yet');
  expect(demo.router.currentScope()).not.toContain(DEMO_TV);

  // 3. The TV is switched on; adding it again goes through.
  demo.router.setSeen(DEMO_TV, true);
  await addDevice(page, 'TV', DEMO_TV);
  await expect(panel.locator('[data-approved]')).toContainText('Approved: add it now', { timeout: 30000 });
  await addDevice(page, 'TV', DEMO_TV);
  await expect(child.locator('[data-device]')).toHaveCount(3, { timeout: 30000 });
  expect(demo.router.log.map((entry) => entry.action)).toEqual(['add', 'add']);
});

test('a protected device is refused before the router is asked', async ({ page, demo }) => {
  await signIn(page, demo);
  await expect(page.locator('#children-panel [data-entry="alex"] [data-device]')).toHaveCount(1, { timeout: 20000 });
  const child = await addDevice(page, 'Laptop', DEMO_LAPTOP);
  await expect(page.locator('#children-panel')).toContainText('protected', { timeout: 15000 });
  await expect(child.locator('[data-pending-scope]')).toHaveCount(0);
  expect(demo.router.log).toEqual([]);
});
