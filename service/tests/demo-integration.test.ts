import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { demoIntegrationConfig, startIntegrationDemo, DEMO_DEVICES, DEMO_LAPTOP, DEMO_PHONE, DEMO_TABLET, DEMO_TV } from '../src/demo-integration.ts';
import { FakeIntegrationRouter } from '../../demo-router/src/integration-router.ts';
import { RouterTransportError } from '../src/router-transport.ts';
import { normalizeObservation, scopeDigest } from '../../shared/src/router-rpc.ts';
import type { ScopeChange } from '../../shared/src/router-scope.ts';

const config = demoIntegrationConfig('/tmp/cf-demo-int-unit', 4999);
const router = (seen: string[] = [DEMO_LAPTOP, DEMO_PHONE, DEMO_TABLET]) => new FakeIntegrationRouter(config, DEMO_DEVICES, {seen, now: () => 1791691200});
const change = (r: FakeIntegrationRouter, action: 'add' | 'remove', mac: string, base = scopeDigest(r.currentScope())): ScopeChange => ({id: 'scope_apply_0123456789ab', action, mac, base});
const send = (r: FakeIntegrationRouter, c: ScopeChange) => r.invokeScope(r.invocation('scope', undefined, undefined, c));
async function freePort(): Promise<number> {
    const probe = createServer(); await new Promise<void>(resolve => probe.listen(0, '127.0.0.1', () => resolve()));
    const {port} = probe.address() as {port: number}; await new Promise<void>(resolve => probe.close(() => resolve())); return port;
}

test('the demo config is fictional, loopback and starts with scope management on', () => {
    assert.equal(config.fictionalRouter, true); assert.equal(config.scopeApply?.enabled, true); assert.equal(config.dispatch?.enabled, true);
    assert.ok(config.origin.startsWith('http://localhost:')); assert.ok(DEMO_DEVICES.every(d => /^02:de:00:00:00:[0-9a-f]{2}$/.test(d.mac)));
    assert.ok(config.protectedMacs.includes(DEMO_LAPTOP) && !config.protectedMacs.includes(DEMO_PHONE));
});
test('observations are valid router observations that carry the scope', async () => {
    const r = router(), o = normalizeObservation(await r.invoke(r.invocation('observe')), {protectedMacs: config.protectedMacs, floor: [DEMO_PHONE]});
    assert.deepEqual(o.scope, [DEMO_PHONE]); assert.equal(o.scopeSha, scopeDigest([DEMO_PHONE])); assert.deepEqual(o.errors, []);
});
test('inventory lists only devices on the network and never a protected address', async () => {
    const r = router(), inventory = await r.invokeInventory(r.invocation('inventory'));
    assert.deepEqual(inventory.devices.map(d => d.mac), [DEMO_PHONE, DEMO_TABLET]);
    r.setSeen(DEMO_TV, true); r.setSeen(DEMO_TABLET, false);
    assert.deepEqual((await r.invokeInventory(r.invocation('inventory'))).devices.map(d => d.mac), [DEMO_PHONE, DEMO_TV]);
    assert.equal(r.setSeen('02:aa:aa:aa:aa:aa', true), false, 'only the demo\'s own devices can be toggled');
});
test('scope add and remove follow the router refusal order and commit once', async () => {
    const r = router();
    assert.deepEqual(await send(r, change(r, 'add', DEMO_TABLET, '0'.repeat(64))), {ok: false, code: 'scope_base_conflict'});
    assert.deepEqual(await send(r, change(r, 'add', DEMO_LAPTOP)), {ok: false, code: 'scope_mac_protected'});
    assert.deepEqual(await send(r, change(r, 'add', DEMO_TV)), {ok: false, code: 'scope_no_evidence'});
    assert.deepEqual(await send(r, change(r, 'add', DEMO_PHONE)), {ok: false, code: 'scope_mac_present'});
    const added = await send(r, change(r, 'add', DEMO_TABLET));
    assert.ok(added.ok && added.scopeCount === 2 && added.oldScopeSha === scopeDigest([DEMO_PHONE]) && added.scopeSha === scopeDigest([DEMO_PHONE, DEMO_TABLET]));
    assert.deepEqual(r.currentScope(), [DEMO_PHONE, DEMO_TABLET]);
    assert.deepEqual(await send(r, change(r, 'remove', DEMO_PHONE)), {ok: false, code: 'scope_mac_in_floor'});
    assert.deepEqual(await send(r, change(r, 'remove', DEMO_TV)), {ok: false, code: 'scope_mac_absent'});
    const removed = await send(r, change(r, 'remove', DEMO_TABLET));
    assert.ok(removed.ok && removed.scopeSha === scopeDigest([DEMO_PHONE]));
    assert.deepEqual(r.log.map(l => `${l.action}:${l.mac}`), [`add:${DEMO_TABLET}`, `remove:${DEMO_TABLET}`]);
});
test('a device that was never in the scope can be put on the network and then added', async () => {
    const r = router();
    assert.equal((await send(r, change(r, 'add', DEMO_TV)) as {code: string}).code, 'scope_no_evidence');
    r.setSeen(DEMO_TV, true);
    assert.equal((await send(r, change(r, 'add', DEMO_TV))).ok, true);
    assert.deepEqual(r.devices().find(d => d.mac === DEMO_TV), {...DEMO_DEVICES.find(d => d.mac === DEMO_TV)!, onNetwork: true, inScope: true});
});
test('the other transport entry points refuse a wrong kind, and activity is not offered', async () => {
    const r = router();
    await assert.rejects(r.invoke(r.invocation('inventory')), e => e instanceof RouterTransportError && e.code === 'invalid_dispatch_kind');
    await assert.rejects(r.invokeInventory(r.invocation('observe')), /invalid_dispatch_kind/);
    await assert.rejects(r.invokeScope(r.invocation('observe')), /invalid_dispatch_kind/);
    await assert.rejects(r.invokeActivity(r.invocation('activity')), /activity_unavailable_in_demo/);
});
test('the running demo serves honest copy, stays loopback and leaves nothing behind', async () => {
    const port = await freePort(), demo = await startIntegrationDemo({port});
    let dataDir = '';
    try {
        dataDir = (demo.store.config.dataDir);
        assert.ok(existsSync(dataDir));
        const html = await (await fetch(`http://localhost:${port}/`)).text(), manifest = await (await fetch(`http://localhost:${port}/manifest.webmanifest`)).text();
        assert.match(html, /Fictional router demo/); assert.match(html, /Source: fictional demo router/); assert.match(html, /data-source="real-router-integration"/, 'the UI gates still see the integration source');
        assert.match(html, /data-fictional="true"/, 'the page script words its own diagnostics from this');
        for (const claim of [/Source: real router integration/, /Private router integration/, /Private one-device pilot/, /private router integration/]) assert.doesNotMatch(html, claim);
        assert.match(manifest, /fictional router demo/i); assert.doesNotMatch(manifest, /private integration/i);
        assert.match(demo.token(), /^[A-Za-z0-9_-]{20,}$/);
    } finally { await demo.stop(); }
    assert.equal(existsSync(dataDir), false, 'the temporary data directory is deleted');
    await assert.rejects(fetch(`http://localhost:${port}/health`));
});
/** Every local module a file reaches by static or dynamic import, following relative specifiers only. */
function reachable(entry: string): Set<string> {
    const seen = new Set<string>(), queue = [fileURLToPath(new URL(entry, import.meta.url))];
    while (queue.length) {
        const file = queue.pop()!;
        if (seen.has(file) || !existsSync(file)) continue;
        seen.add(file);
        for (const match of readFileSync(file, 'utf8').matchAll(/(?:from\s+|import\s*\(\s*|import\s+)['"](\.[^'"]+\.ts)['"]/g)) queue.push(resolve(dirname(file), match[1]!));
    }
    return seen;
}
test('the real integration entry point never reaches the fictional router or the demo, even through other modules', () => {
    const files = [...reachable('../src/integration-main.ts')].map(file => file.replaceAll('\\', '/'));
    assert.ok(files.length > 20, 'the walk found the real module graph');
    for (const forbidden of ['demo-integration', 'integration-router.ts', 'demo-all']) assert.deepEqual(files.filter(file => file.includes(forbidden)), [], forbidden);
    assert.ok(!readFileSync(new URL('../src/integration-main.ts', import.meta.url), 'utf8').includes('fictionalRouter'));
    // The demo does reach the fictional router: proof the walk would notice it.
    assert.ok([...reachable('../src/demo-integration.ts')].some(file => file.endsWith('demo-router/src/integration-router.ts')));
});
