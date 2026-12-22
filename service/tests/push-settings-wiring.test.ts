import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { integrationFixture } from './fixtures/integration.ts';
import { pushSettingsRoutes } from '../src/push-settings-wiring.ts';
import type { AuthSession } from '../src/auth.ts';

const ENV = {COUVRE_NTFY_URL: 'http://127.0.0.1:2586', COUVRE_NTFY_TOPIC: 'couvre_topic_abc123456789'};
const admin = {dto: {actor: {id: 'operator', role: 'admin'}}} as unknown as AuthSession;
type Cfg = Parameters<typeof pushSettingsRoutes>[0];
const cfg = (extra: Record<string, unknown>) => ({origin: 'http://localhost:4273', ...extra}) as unknown as Cfg;
const snapshot = (routes: ReturnType<typeof pushSettingsRoutes>) => (routes!.get(admin, '/push/settings')!.body as {push: {configured: boolean; heldKinds: string[]; digest: {enabled: boolean}}}).push;

test('push.enabled absent or false: no routes at all', () => {
    const f = integrationFixture();
    try {
        assert.equal(pushSettingsRoutes(cfg({}), f.store, ENV), undefined);
        assert.equal(pushSettingsRoutes(cfg({push: {enabled: false}}), f.store, ENV), undefined);
        assert.equal(pushSettingsRoutes(cfg({digest: {enabled: true}}), f.store, ENV), undefined, 'the digest flag alone does not create the routes');
    } finally { f.cleanup(); }
});

test('digest.enabled from the manifest reaches the panel snapshot: only a literal true turns it on', () => {
    const f = integrationFixture();
    try {
        for (const [digest, expected] of [[{enabled: true}, true], [{enabled: false}, false], [{}, false], [undefined, false]] as const) {
            assert.equal(snapshot(pushSettingsRoutes(cfg({push: {enabled: true}, digest}), f.store, ENV)).digest.enabled, expected, JSON.stringify(digest));
        }
    } finally { f.cleanup(); }
});

test('bad ntfy settings keep the digest flag, answer not_configured and log only the fixed tag', () => {
    const f = integrationFixture(), written: string[] = [], original = process.stderr.write;
    process.stderr.write = ((chunk: string) => { written.push(String(chunk)); return true; }) as typeof process.stderr.write;
    try {
        const snap = snapshot(pushSettingsRoutes(cfg({push: {enabled: true}, digest: {enabled: true}}), f.store, {COUVRE_NTFY_URL: 'http://user:pw@secret-host.example/', COUVRE_NTFY_TOPIC: ENV.COUVRE_NTFY_TOPIC}));
        process.stderr.write = original;
        assert.deepEqual([snap.configured, snap.digest.enabled], [false, true]);
        assert.deepEqual(written, ['push_settings_init_failed\n']);
    } finally { process.stderr.write = original; f.cleanup(); }
});

test('heldKinds follows push.requestsAtNight, also when the ntfy settings are bad', () => {
    const f = integrationFixture(), original = process.stderr.write;
    process.stderr.write = (() => true) as typeof process.stderr.write;
    try {
        for (const env of [ENV, {}]) for (const [option, expected] of [[{}, ['time_request_pending', 'repeated_blocked_attempts']], [{requestsAtNight: false}, ['time_request_pending', 'repeated_blocked_attempts']], [{requestsAtNight: true}, ['repeated_blocked_attempts']]] as const) {
            assert.deepEqual(snapshot(pushSettingsRoutes(cfg({push: {enabled: true, ...option}}), f.store, env)).heldKinds, expected);
        }
    } finally { process.stderr.write = original; f.cleanup(); }
});

test('integration-main hands the manifest and store to the wiring', () => {
    const main = readFileSync(new URL('../src/integration-main.ts', import.meta.url), 'utf8');
    assert.match(main, /pushSettingsRoutes\(config, store\)/);
});
