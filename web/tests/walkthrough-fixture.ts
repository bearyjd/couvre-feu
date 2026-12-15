import { test as base, expect } from '@playwright/test';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { normalizeScheduleClock } from '../../service/src/integration-config.ts';
import { parseInventoryUi } from '../../service/src/inventory-ui-config.ts';
import { Auth } from '../../service/src/auth.ts';
import { appServer } from '../../service/src/http.ts';
import { integrationFixture } from '../../service/tests/fixtures/integration.ts';
import { ParentAlerts } from '../../service/src/parent-alerts.ts';
import { PushSettings } from '../../service/src/push-settings.ts';
import { NtfyPush, ntfySettings } from '../../service/src/push-sender.ts';
import { startNotifications } from '../../service/src/push-runtime.ts';
import type { Notifications } from '../../service/src/push-runtime.ts';
import type { World } from './bulk-fixture.ts';

// Fictional, locally administered MAC for the child's device. Never a real address.
export const KID_PHONE_MAC = '02:10:20:30:40:71';
export const NEW_DEVICE_MAC = '02:10:20:30:40:77';
export const NEW_DEVICE_HOSTNAME = 'guest-gadget-77';
export const NTFY_TOPIC = 'couvre_demo_topic_000000001';
export const NTFY_TOKEN = 'demo_token_0000000001';
export type Seen = { url: string; method: string; title: string | undefined; click: string | undefined; headers: Record<string, string | string[] | undefined>; body: string };
type Ntfy = { seen: Seen[]; url: string };
/** `logs` collects every line the push code logs; the walkthrough asserts it stays empty. */
export type Walkthrough = { world: World; ntfy: Ntfy; notifications: Notifications; logs: string[]; origin: string };

/** A loopback-only stand-in for the ntfy server; it records every request it receives and answers 200. */
async function fakeNtfy(): Promise<Ntfy & { close: () => void }> {
  const seen: Seen[] = [];
  const server: Server = createServer((req, res) => {
    let body = ''; req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      seen.push({ url: req.url ?? '', method: req.method ?? '', title: req.headers.title as string | undefined, click: req.headers.click as string | undefined, headers: { ...req.headers }, body });
      res.statusCode = 200; res.end('{}');
    });
  });
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  return { seen, url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, close: () => { server.closeAllConnections(); server.close(); } };
}

/**
 * The software-only demo stack: the real service routes, the real policy/worker/inventory code and the real PWA, against the in-process
 * router transport and a fake ntfy server on loopback. Every feature the story needs is switched on in the config before the server is built.
 */
export const test = base.extend<{ walk: Walkthrough }>({
  walk: async ({}, use) => {
    const f = integrationFixture({ schedules: { editable: true } }), port = Number(process.env.CF_WEB_TEST_PORT ?? '4273'), origin = `http://localhost:${port}`;
    const ntfy = await fakeNtfy();
    f.config.routerScope = ['02:10:20:30:40:50', KID_PHONE_MAC];
    // Real normalizers for the values they cover. integrationConfig() reads a private manifest file tree, so the whole config cannot be validated here.
    f.config.scheduleClock = normalizeScheduleClock({ timezone: 'America/New_York' });
    f.config.timeRequests = { mode: 'parents' };
    f.config.rewardTime = { enabled: true };
    f.config.digestPreview = { enabled: true };
    f.config.inventoryUi = parseInventoryUi({ triage: true, wizard: false, installReadiness: false });
    f.config.push = { enabled: true };
    f.advance(Math.floor(Date.now() / 1000) - f.now()); // the browser checks session expiry against its own clock
    const env = { COUVRE_NTFY_URL: ntfy.url, COUVRE_NTFY_TOPIC: NTFY_TOPIC, COUVRE_NTFY_TOKEN: NTFY_TOKEN };
    const logs: string[] = [], log = (line: string) => { logs.push(line); };
    const auth = new Auth(f.store, origin, f.now, { provenance: f.config.provenance, rpName: 'Private integration test' });
    const push = new PushSettings(new NtfyPush(ntfySettings(env), origin, { maxAttempts: 1, log }), undefined, { db: f.store });
    const server = appServer(
      auth, // auth
      f.policy, // policy (real IntegrationPolicy on the fixture clock)
      { ...f.config, port, origin, host: `localhost:${port}` }, // config
      new ParentAlerts(f.store, null), // alerts, as integration-wiring builds them
      undefined, // activity
      undefined, // timeRequests: built inside appServer from config.timeRequests
      f.worker.inventory, // inventory
      undefined, // contentFilter
      undefined, // installReadiness
      push, // pushSettings
    );
    server.listen(port, '127.0.0.1'); await once(server, 'listening');
    await f.observe();
    // Started now so the alert high-water mark is the empty start: only alerts raised later are pushed.
    const notifications = startNotifications({ ...f.config, origin }, f.store, { env, options: { maxAttempts: 1, log } });
    if (!notifications) throw new Error('walkthrough fixture: push notifications did not start');
    const world: World = { ...f, origin };
    try { await use({ world, ntfy, notifications, logs, origin }); } finally {
      await notifications.stop();
      await new Promise<void>((resolve) => { server.close(() => resolve()); server.closeAllConnections(); });
      ntfy.close();
      f.cleanup();
    }
  },
});
test.use({ serviceWorkers: 'block' });
export { expect };
