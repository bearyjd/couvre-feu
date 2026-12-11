import test from 'node:test';
import assert from 'node:assert/strict';
import { checkScopeChange, parseScopeReply, SCOPE_APPLY_ID } from '../src/router-scope.ts';

const SHA_A = 'a'.repeat(64), SHA_B = 'b'.repeat(64), MAC = '02:aa:bb:cc:dd:ee';
const change = {id: 'scope_apply_0123456789ab', action: 'add', mac: MAC, base: SHA_A};
const ok = (extra: Record<string, unknown> = {}) => JSON.stringify({ok: true, action: 'scope-add', mac: MAC, oldScopeSha: SHA_A, scopeSha: SHA_B, scopeCount: 3, errors: [], ...extra});

test('checkScopeChange accepts one well-formed change in canonical form only', () => {
    assert.deepEqual(checkScopeChange(change), change);
    assert.throws(() => checkScopeChange({...change, mac: MAC.toUpperCase()}), /invalid_router_scope_reply/); // no silent case folding: the MAC is the router's canonical form
    assert.ok(SCOPE_APPLY_ID.test(change.id));
});
test('checkScopeChange refuses anything that could reach the command line unchecked', () => {
    for (const bad of [{...change, id: 'scope_apply_XYZ'}, {...change, id: 'scope_apply_0123456789ab;reboot'}, {...change, action: 'reset'}, {...change, mac: '02:aa:bb:cc:dd'}, {...change, mac: `${MAC} ; id`}, {...change, base: 'abc'}, {...change, base: SHA_A + ' '}, {...change, extra: 1}, null, 'x'])
        assert.throws(() => checkScopeChange(bad), /invalid_router_scope_reply|invalid/);
});
test('parseScopeReply accepts the router success line only for the expected verb and MAC', () => {
    const reply = parseScopeReply(ok() + '\n', {action: 'add', mac: MAC});
    assert.deepEqual(reply, {ok: true, action: 'add', mac: MAC, oldScopeSha: SHA_A, scopeSha: SHA_B, scopeCount: 3});
    assert.throws(() => parseScopeReply(ok(), {action: 'remove', mac: MAC}), /invalid_router_scope_reply/);
    assert.throws(() => parseScopeReply(ok(), {action: 'add', mac: '02:aa:bb:cc:dd:ef'}), /invalid_router_scope_reply/);
    assert.deepEqual(parseScopeReply(ok({action: 'scope-remove'}), {action: 'remove', mac: MAC}).ok, true);
});
test('parseScopeReply returns the single refusal code and nothing else', () => {
    assert.deepEqual(parseScopeReply('{"ok":false,"errors":["scope_mac_protected"]}\n', {action: 'add', mac: MAC}), {ok: false, code: 'scope_mac_protected'});
    for (const bad of ['{"ok":false,"errors":[]}', '{"ok":false,"errors":["a","b"]}', '{"ok":false,"errors":["Bad Code"]}', `{"ok":false,"errors":["x"],"mac":"${MAC}"}`])
        assert.throws(() => parseScopeReply(bad, {action: 'add', mac: MAC}), /invalid_router_scope_reply/);
});
test('parseScopeReply rejects every malformed or ambiguous reply (the outcome stays unknown to the caller)', () => {
    const expected = {action: 'add' as const, mac: MAC};
    for (const bad of ['', '\n', 'not json', ok() + '\n' + ok(), ok({errors: ['x']}), ok({scopeCount: -1}), ok({scopeCount: 257}), ok({scopeCount: 1.5}), ok({scopeSha: 'zz'}), ok({oldScopeSha: SHA_A.toUpperCase()}), ok({unexpected: true}), ok({ok: 'true'}), '{"ok":true,"errors":[]}'])
        assert.throws(() => parseScopeReply(bad, expected), /invalid_router_scope_reply|Invalid|invalid/, bad);
});
