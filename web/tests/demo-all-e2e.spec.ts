import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { spawn, execFileSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { virtualAuthenticator } from './browser-fixture.ts';

// The other browser scenarios run the service in this process. This one launches the real `demo:all` as separate OS
// processes (fake router and service sharing one database file) and drives faults through the `demo:scenario` CLI,
// the way a person using the one-command demo would. Fictional data only; no router, SSH or network beyond loopback.
const ROOT = new URL('../../', import.meta.url).pathname;
const pause = (page: Page) => page.getByRole('button', { name: 'Pause Alex (fictional)', exact: true });

async function freePort() {
    const server = createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    await new Promise(done => server.close(done));
    return port;
}

test.describe.configure({ mode: 'serial' });

let launcher: ChildProcess;
let origin = '';
let token = '';
let dataDir = '';
let env: NodeJS.ProcessEnv;
const scenario = (name: string) => execFileSync(process.execPath, [join(ROOT, 'demo-router/src/scenario-cli.ts'), name], { env, encoding: 'utf8' });

test.beforeAll(async () => {
    test.setTimeout(60_000);
    dataDir = mkdtempSync(join(tmpdir(), 'couvre-feu-demo-all-e2e-'));
    const port = await freePort();
    origin = `http://localhost:${port}`;
    env = { ...process.env, CF_DEMO_PORT: String(port), CF_DEMO_DATA_DIR: dataDir };
    launcher = spawn(process.execPath, [join(ROOT, 'service/src/demo-all.ts')], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    launcher.stdout!.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
    launcher.stderr!.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
    const deadline = Date.now() + 40_000;
    while (!/One-use enrollment token for bryn: (\S+)/.test(output) && launcher.exitCode === null && Date.now() < deadline) {
        await new Promise(done => setTimeout(done, 100));
    }
    const match = /One-use enrollment token for bryn: (\S+)/.exec(output);
    if (!match) throw new Error(`demo:all did not become ready: ${output}`);
    token = match[1]!;
});

test.afterAll(async () => {
    if (launcher && launcher.exitCode === null) {
        launcher.kill('SIGTERM');
        await once(launcher, 'exit');
    }
    rmSync(dataDir, { recursive: true, force: true });
});

test('one-command demo: enroll, pause, fail, time out, recover and resume across real processes', async ({ page }) => {
    test.setTimeout(120_000);
    const errors: string[] = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin);
    await virtualAuthenticator(page);
    await page.getByLabel('One-use enrollment token').fill(token);
    await page.getByRole('button', { name: 'Create a demo passkey' }).click();
    await expect(pause(page)).toBeEnabled({ timeout: 15_000 });
    await expect(page.locator('.demo-banner')).toContainText('Synthetic demo');

    // Happy path: the write reaches the fake router process and is confirmed by its own engine.
    await pause(page).click();
    await expect(page.locator('.operation')).toContainText('Pause confirmed', { timeout: 15_000 });
    await expect(page.locator('.reasons dd').filter({ hasText: 'Paused until you resume' })).toBeVisible();
    await page.getByRole('button', { name: 'Resume Alex (fictional) manual pause' }).click();
    await expect(page.locator('.operation')).toContainText('Resume confirmed', { timeout: 15_000 });

    // An explicit router failure stays visible, locks the control until a refresh, and leaves no pause behind.
    expect(scenario('failed')).toContain('Next fictional scenario: failed');
    await pause(page).click();
    await expect(page.locator('#notice')).toContainText('request failed');
    await expect(pause(page)).toBeDisabled();
    await page.getByRole('button', { name: 'Refresh status' }).click();
    await expect(page.locator('.operation')).toContainText('Pause failed');
    await expect(pause(page)).toBeEnabled();

    // A response that never arrives is "outcome unknown": no blind retry, exactly one write, then reconcile.
    scenario('timeout');
    let writes = 0;
    page.on('request', request => { if (request.method() === 'POST' && /\/people\//.test(request.url())) writes++; });
    await pause(page).click();
    await expect(page.locator('.operation')).toContainText('outcome unknown', { timeout: 15_000 });
    await expect(pause(page)).toBeDisabled();
    await expect(async () => {
        await page.getByRole('button', { name: 'Refresh status' }).click();
        await expect(page.locator('.operation')).toContainText('Pause confirmed', { timeout: 2_000 });
    }).toPass({ timeout: 30_000 });
    expect(writes).toBe(1);

    // A change made at the router itself bumps its revision: a stale intent is refused (HTTP conflict), not applied over it.
    scenario('healthy');
    await page.getByRole('button', { name: 'Resume Alex (fictional) manual pause' }).click();
    await expect(page.locator('.operation')).toContainText('Resume confirmed', { timeout: 15_000 });
    // The advance happens inside the request, after the page already holds its revision, so the page's own quiet
    // refresh (every 10 s) cannot pick the new revision up between the advance and the click.
    let advanced = '';
    await page.route('**/people/*/pause', async route => {
        if (!advanced) advanced = execFileSync(process.execPath, [join(ROOT, 'demo-router/src/scenario-cli.ts'), 'local-advance'], { env, encoding: 'utf8' });
        await route.continue();
    });
    await pause(page).click();
    await expect(page.locator('#notice')).toContainText('Revision conflict. No retry was sent.');
    expect(advanced).toContain('router-local revision');
    await page.getByRole('button', { name: 'Refresh status' }).click();
    await expect(pause(page)).toBeEnabled();
    expect(errors).toEqual([]);
});
