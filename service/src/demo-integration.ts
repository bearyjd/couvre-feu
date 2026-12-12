/**
 * Integration-mode demo: the real parent web UI, children card, automatic dispatch and router-scope flow, backed by a FICTIONAL router
 * (demo-router/src/integration-router.ts). Everything here is loopback-only and temporary: the database lives in a fresh temp directory that
 * is deleted on stop. Separate from integration-main.ts on purpose, which never imports a fake router.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { once } from 'node:events';
import { demoConfig } from './config.ts';
import type { IntegrationConfig } from './integration-config.ts';
import { IntegrationStore } from './integration-db.ts';
import { wireIntegration } from './integration-wiring.ts';
import { AutomaticDispatch } from './integration-automatic.ts';
import { Auth, issueOperatorBootstrap } from './auth.ts';
import { FakeIntegrationRouter } from '../../demo-router/src/integration-router.ts';
import type { DemoDevice } from '../../demo-router/src/integration-router.ts';
import { normalizePolicy } from '../../shared/src/router-schema.ts';

/** Fictional, locally administered addresses only. The first is the child's phone the install starts with; the last is a parent's protected laptop. */
export const DEMO_PHONE = '02:de:00:00:00:10', DEMO_TABLET = '02:de:00:00:00:21', DEMO_TV = '02:de:00:00:00:22', DEMO_LAPTOP = '02:de:00:00:00:01';
export const DEMO_DEVICES: readonly DemoDevice[] = [
    {mac: DEMO_LAPTOP, ipv4: '192.168.1.10', hostname: 'parents-laptop'},
    {mac: DEMO_PHONE, ipv4: '192.168.1.20', hostname: 'alexs-phone'},
    {mac: DEMO_TABLET, ipv4: '192.168.1.21', hostname: 'alexs-tablet'},
    {mac: DEMO_TV, ipv4: '192.168.1.22', hostname: 'living-room-tv'},
];

export function demoIntegrationConfig(dir: string, port: number): IntegrationConfig {
    return {version: 1, mode: 'integration', port, dataDir: dir, fictionalRouter: true,
        router: {host: '192.168.1.1', user: 'root', port: 22, knownHosts: join(dir, 'known_hosts'), hostFingerprint: 'SHA256:' + 'A'.repeat(43), agentSocket: join(dir, 'agent.sock'), publicIdentity: join(dir, 'service.pub'), publicKeyFingerprint: 'SHA256:' + 'B'.repeat(43), generation: 'ad'.repeat(32)},
        person: {id: 'alex', name: 'Alex', device: {id: 'phone', label: "Alex's phone", mac: DEMO_PHONE}},
        protectedMacs: [DEMO_LAPTOP], accounts: [{id: 'jd', displayName: 'Demo parent', role: 'admin', personIds: ['alex']}],
        enrollment: normalizePolicy({version: 1, revision: 0, people: [{id: 'alex', macs: [DEMO_PHONE]}], pauses: [], schedules: []}),
        dispatch: {enabled: true, pollSeconds: 2, maxBackoffSeconds: 8}, scopeApply: {enabled: true},
        origin: `http://localhost:${port}`, host: `localhost:${port}`, manifestDigest: 'be'.repeat(32), targetDigest: 'ce'.repeat(32),
        provenance: {source: 'real-router-integration', integrationScope: 'de'.repeat(32), routerCompatibilityVerified: false}};
}

export interface IntegrationDemo {
    origin: string;
    router: FakeIntegrationRouter;
    store: IntegrationStore;
    automatic: AutomaticDispatch;
    /** A one-use enrollment token for the demo parent. */
    token(): string;
    stop(): Promise<void>;
}
export async function startIntegrationDemo(options: {port?: number; env?: NodeJS.ProcessEnv} = {}): Promise<IntegrationDemo> {
    const port = options.port ?? demoConfig(options.env ?? process.env).port;
    const dir = mkdtempSync(join(tmpdir(), 'cf-demo-integration-'));
    let store: IntegrationStore | null = null, server: Server | null = null, automatic: AutomaticDispatch | null = null;
    try {
        const config = demoIntegrationConfig(dir, port);
        store = new IntegrationStore(config);
        const router = new FakeIntegrationRouter(config, DEMO_DEVICES, {seen: [DEMO_LAPTOP, DEMO_PHONE, DEMO_TABLET]});
        const {app, prune, worker} = wireIntegration(config, store, router, {});
        automatic = new AutomaticDispatch(worker);
        const auth = new Auth(store, config.origin, undefined, {provenance: config.provenance, rpName: 'Couvre-feu fictional demo'});
        prune();
        server = app(auth, config);
        server.listen(port, '127.0.0.1'); await once(server, 'listening');
        automatic.start();
        const live = {store, server, automatic};
        return {origin: config.origin, router, store, automatic, token: () => issueOperatorBootstrap(live.store, 'jd'),
            stop: async () => { await live.automatic.stop(); await new Promise<void>(resolve => { live.server.close(() => resolve()); live.server.closeAllConnections(); }); live.store.close(); rmSync(dir, {recursive: true, force: true}); }};
    } catch (error) {
        if (automatic) await automatic.stop().catch(() => undefined);
        if (server?.listening) server.close();
        store?.close(); rmSync(dir, {recursive: true, force: true});
        throw error;
    }
}
