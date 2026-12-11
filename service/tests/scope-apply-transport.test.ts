import test from 'node:test';
import assert from 'node:assert/strict';
import { SSHRouter } from '../src/ssh-router.ts';
import { RouterTransportError } from '../src/router-transport.ts';
import { testConfig } from './fixtures/integration.ts';
import { policyDigest } from '../../shared/src/router-rpc.ts';

const MAC = '02:aa:bb:cc:dd:ee', BASE = 'c'.repeat(64);
const change = (over: Record<string, unknown> = {}) => ({id: 'scope_apply_0123456789ab', action: 'add' as const, mac: MAC, base: BASE, ...over});

test('scope invocation sends one colon-free MAC and the base to the service verb, with the usual hardened ssh argv', () => {
    const c = testConfig('/tmp/cf-scope-argv'), router = new SSHRouter(c);
    const add = router.invocation('scope', undefined, undefined, change()), remove = router.invocation('scope', undefined, undefined, change({action: 'remove'}));
    assert.equal(add.argv.at(-1), `cfctl rpc-scope-add 02aabbccddee --base ${BASE}`);
    assert.equal(remove.argv.at(-1), `cfctl rpc-scope-remove 02aabbccddee --base ${BASE}`);
    for (const i of [add, remove]) {
        const sep = i.argv.indexOf('--');
        assert.deepEqual(i.argv.slice(sep, sep + 2), ['--', 'root@192.168.1.1']);
        for (const required of ['ForwardAgent=no', 'ClearAllForwardings=yes', 'StrictHostKeyChecking=yes', 'IdentitiesOnly=yes', 'BatchMode=yes']) assert.ok(i.argv.includes(required), required);
        assert.ok(!i.argv.includes('-t') && !i.argv.includes('-tt'));
        assert.equal(i.stdin, ''); assert.equal(i.kind, 'scope'); assert.match(i.argv.at(-1)!, /^cfctl rpc-scope-(add|remove) [0-9a-f]{12} --base [0-9a-f]{64}$/);
    }
});
test('scope request digest binds generation, id, action, MAC and base', () => {
    const router = new SSHRouter(testConfig('/tmp/cf-scope-digest')), base = router.invocation('scope', undefined, undefined, change());
    assert.equal(base.requestDigest, router.invocation('scope', undefined, undefined, change()).requestDigest);
    for (const other of [{id: 'scope_apply_ffffffffffff'}, {action: 'remove'}, {mac: '02:aa:bb:cc:dd:ef'}, {base: 'd'.repeat(64)}])
        assert.notEqual(router.invocation('scope', undefined, undefined, change(other)).requestDigest, base.requestDigest, JSON.stringify(other));
    const moved = new SSHRouter({...testConfig('/tmp/cf-scope-digest'), router: {...testConfig('/tmp/x').router, generation: 'e'.repeat(64)}});
    assert.notEqual(moved.invocation('scope', undefined, undefined, change()).requestDigest, base.requestDigest);
});
test('scope invocation refuses anything but a checked scope change, and scope data on other kinds', () => {
    const c = testConfig('/tmp/cf-scope-guards'), router = new SSHRouter(c);
    assert.throws(() => router.invocation('scope'), /invalid_scope_change|invalid_dispatch_kind/);
    for (const bad of [{mac: '02:aa:bb:cc:dd:ee;reboot'}, {base: 'abc'}, {id: 'x'}, {action: 'reset'}]) assert.throws(() => router.invocation('scope', undefined, undefined, change(bad)), /invalid_scope_change/, JSON.stringify(bad));
    assert.throws(() => router.invocation('observe', undefined, undefined, change()), /invalid_scope_change|invalid_dispatch_kind/);
    assert.throws(() => router.invocation('apply', {rpc_version: 1, generation: c.router.generation, operation_id: 'op_1', expected_revision: 0, expected_digest: policyDigest(c.enrollment), policy: {...c.enrollment, revision: 1}}, undefined, change()), /invalid_scope_change|invalid_dispatch_kind/);
});
test('the wrong transport entry points refuse a scope invocation, and invokeScope refuses other kinds', async () => {
    const router = new SSHRouter(testConfig('/tmp/cf-scope-kinds')), scope = router.invocation('scope', undefined, undefined, change());
    for (const call of [() => router.invoke(scope), () => router.invokeActivity(scope), () => router.invokeInventory(scope)])
        await assert.rejects(call(), e => e instanceof RouterTransportError && e.message === 'invalid_dispatch_kind' && e.delivery === 'not_delivered');
    await assert.rejects(router.invokeScope(router.invocation('observe')), e => e instanceof RouterTransportError && e.message === 'invalid_dispatch_kind' && e.delivery === 'not_delivered');
    await assert.rejects(router.invokeScope({...scope, scope: undefined}), /invalid_dispatch_kind/);
});
test('a tampered scope invocation is refused before anything runs', async () => {
    const router = new SSHRouter(testConfig('/tmp/cf-scope-tamper')), scope = router.invocation('scope', undefined, undefined, change());
    for (const tampered of [{...scope, argv: [...scope.argv.slice(0, -1), `cfctl rpc-scope-add 02aabbccddef --base ${BASE}`]}, {...scope, scope: {...scope.scope!, mac: '02:aa:bb:cc:dd:ef'}}, {...scope, stdin: 'x'}])
        await assert.rejects(router.invokeScope(tampered), e => e instanceof RouterTransportError && e.message === 'invocation_changed' && e.delivery === 'not_delivered');
    // Untampered but with no private transport files: refused as not delivered.
    await assert.rejects(router.invokeScope(scope), e => e instanceof RouterTransportError && e.message === 'private_transport_configuration_unavailable' && e.delivery === 'not_delivered');
});
const okLine = JSON.stringify({ok: true, action: 'scope-add', mac: MAC, oldScopeSha: BASE, scopeSha: 'd'.repeat(64), scopeCount: 2, errors: []});
test('invokeScope parses the router line; a reply that does not parse is a possibly-delivered failure', async () => {
    const router = new SSHRouter(testConfig('/tmp/cf-scope-reply')), scope = router.invocation('scope', undefined, undefined, change());
    const run = (text: string | Error) => { (router as unknown as {run: () => Promise<string>}).run = async () => { if (text instanceof Error) throw text; return text; }; return router.invokeScope(scope); };
    assert.deepEqual(await run(okLine + '\n'), {ok: true, action: 'add', mac: MAC, oldScopeSha: BASE, scopeSha: 'd'.repeat(64), scopeCount: 2});
    assert.deepEqual(await run('{"ok":false,"errors":["scope_base_conflict"]}\n'), {ok: false, code: 'scope_base_conflict'});
    for (const bad of ['', 'garbage', okLine.replace('scope-add', 'scope-remove'), okLine.replace(MAC, '02:aa:bb:cc:dd:ef')])
        await assert.rejects(run(bad), e => e instanceof RouterTransportError && e.message === 'invalid_router_response' && e.delivery === 'possible', bad);
    // Transport errors pass through with the delivery the transport decided.
    await assert.rejects(run(new RouterTransportError('ssh_timeout', 'possible')), e => e instanceof RouterTransportError && e.delivery === 'possible');
});
