import test from 'node:test';
import assert from 'node:assert/strict';
import { ScopeApplyStore, SCOPE_APPLIES_PER_DAY, SCOPE_APPLY_ATTEMPTS, SCOPE_SENT_STALE_SECONDS } from '../src/integration-scope-apply.ts';
import { actor, integrationFixture } from './fixtures/integration.ts';

const A = '02:aa:bb:cc:dd:01', B = '02:aa:bb:cc:dd:02';
function fixture(enabled = true) {
    const f = integrationFixture(enabled ? {scopeApply: {enabled: true}} : {});
    return {...f, applies: new ScopeApplyStore(f.store, f.now)};
}
const add = (f: ReturnType<typeof fixture>, mac = A) => f.applies.queue(actor, {action: 'add', mac, personId: 'pilot'});

test('queue is refused unless the scopeApply flag is on', () => {
    const f = fixture(false);
    try { assert.throws(() => add(f), e => (e as {code?: string}).code === 'scope_apply_disabled'); assert.equal(f.applies.enabled(), false); } finally { f.cleanup(); }
});
test('one active change per device: the same request is idempotent, the opposite one conflicts until it settles', () => {
    const f = fixture();
    try {
        const first = add(f); assert.equal(first.created, true);
        assert.deepEqual(add(f), {id: first.id, created: false});
        assert.throws(() => f.applies.queue(actor, {action: 'remove', mac: A, personId: 'pilot'}), e => (e as {code?: string}).code === 'scope_apply_conflict');
        assert.equal(add(f, B).created, true);
        f.applies.claim(first.id); f.applies.settleReply(first.id, {ok: true});
        assert.equal(f.applies.get(first.id)!.state, 'done');
        assert.equal(f.applies.queue(actor, {action: 'remove', mac: A, personId: 'pilot'}).created, true);
        assert.equal(f.applies.latestFor(A)!.action, 'remove');
    } finally { f.cleanup(); }
});
test('at most SCOPE_APPLIES_PER_DAY changes per 24 hours, then the window slides', () => {
    const f = fixture();
    try {
        for (let i = 0; i < SCOPE_APPLIES_PER_DAY; i++) add(f, `02:aa:bb:cc:${(i >> 8).toString(16).padStart(2, '0')}:${(i & 255).toString(16).padStart(2, '0')}`);
        assert.throws(() => add(f, '02:aa:bb:cc:ff:ff'), e => (e as {code?: string}).code === 'scope_apply_limit');
        f.advance(86401);
        assert.equal(add(f, '02:aa:bb:cc:ff:ff').created, true);
    } finally { f.cleanup(); }
});
test('claim moves queued to sent once, counts the attempt, and is oldest-first', () => {
    const f = fixture();
    try {
        const a = add(f), b = (f.advance(1), add(f, B));
        assert.equal(f.applies.nextQueued()!.id, a.id);
        const claimed = f.applies.claim(a.id);
        assert.equal(claimed.state, 'sent'); assert.equal(claimed.attempts, 1);
        assert.throws(() => f.applies.claim(a.id), e => (e as {code?: string}).code === 'scope_apply_not_queued');
        assert.equal(f.applies.nextQueued()!.id, b.id);
    } finally { f.cleanup(); }
});
test('a router refusal settles refused with its code; nothing is retried', () => {
    const f = fixture();
    try {
        const a = add(f); f.applies.claim(a.id); f.applies.settleReply(a.id, {ok: false, code: 'scope_mac_protected'});
        const row = f.applies.get(a.id)!; assert.equal(row.state, 'refused'); assert.equal(row.error, 'scope_mac_protected');
        assert.equal(f.applies.nextQueued(), undefined);
        assert.equal(add(f).created, true, 'a refused change no longer blocks a new request');
    } finally { f.cleanup(); }
});
test('transport failure: not delivered requeues up to the cap, possibly delivered is unknown', () => {
    const f = fixture();
    try {
        const a = add(f);
        for (let i = 1; i < SCOPE_APPLY_ATTEMPTS; i++) { f.applies.claim(a.id); f.applies.settleTransport(a.id, 'not_delivered', 'ssh_spawn_failed'); assert.equal(f.applies.get(a.id)!.state, 'queued'); assert.equal(f.applies.get(a.id)!.error, 'ssh_spawn_failed'); }
        f.applies.claim(a.id); f.applies.settleTransport(a.id, 'not_delivered', 'ssh_spawn_failed');
        assert.equal(f.applies.get(a.id)!.state, 'refused', 'tries spent');
        const b = add(f, B); f.applies.claim(b.id); f.applies.settleTransport(b.id, 'possible', 'Not A Code');
        assert.deepEqual([f.applies.get(b.id)!.state, f.applies.get(b.id)!.error], ['unknown', 'router_unreachable'], 'an unsafe code never reaches the row');
        f.applies.settleTransport(b.id, 'not_delivered', 'late'); assert.equal(f.applies.get(b.id)!.state, 'unknown', 'only a sent row can be settled by transport');
    } finally { f.cleanup(); }
});
test('observe settles by what the router actually has, whatever the transport said', () => {
    const f = fixture();
    try {
        const added = add(f), removed = (f.applies.claim(add(f, B).id), f.applies.settleReply(f.applies.latestFor(B)!.id, {ok: true}), f.applies.queue(actor, {action: 'remove', mac: B, personId: 'pilot'}));
        const lost = add(f, '02:aa:bb:cc:dd:03'); f.applies.claim(lost.id); f.applies.settleTransport(lost.id, 'possible', 'ssh_timeout');
        f.advance(1);
        f.applies.observe([A, '02:aa:bb:cc:dd:03']);
        assert.equal(f.applies.get(added.id)!.state, 'done', 'visible add');
        assert.equal(f.applies.get(removed.id)!.state, 'done', 'visible removal');
        assert.equal(f.applies.get(lost.id)!.state, 'done', 'lost reply, effect visible');
    } finally { f.cleanup(); }
});
test('an unknown change that is not visible is retried once more under the cap, then refused as unconfirmed', () => {
    const f = fixture();
    try {
        const a = add(f);
        for (let i = 1; i <= SCOPE_APPLY_ATTEMPTS; i++) {
            f.applies.claim(a.id); f.applies.settleTransport(a.id, 'possible', 'ssh_timeout'); f.advance(1); f.applies.observe([]);
            const row = f.applies.get(a.id)!;
            if (i < SCOPE_APPLY_ATTEMPTS) assert.equal(row.state, 'queued', `try ${i} requeued`);
            else { assert.equal(row.state, 'refused'); assert.equal(row.error, 'scope_apply_unconfirmed'); }
        }
    } finally { f.cleanup(); }
});
test('an in-flight change stays sent while the router does not show it, and a stale sent row becomes unknown', () => {
    const f = fixture();
    try {
        const a = add(f); f.applies.claim(a.id);
        f.applies.observe([]); assert.equal(f.applies.get(a.id)!.state, 'sent', 'still being sent');
        const u = add(f, B); f.applies.claim(u.id); f.applies.settleTransport(u.id, 'possible', 'ssh_timeout');
        f.applies.observe([]); assert.equal(f.applies.get(u.id)!.state, 'unknown', 'an observation in the same second cannot say it did not land');
        f.applies.recoverStale(); assert.equal(f.applies.get(a.id)!.state, 'sent', 'not stale yet');
        f.advance(SCOPE_SENT_STALE_SECONDS + 1); f.applies.recoverStale();
        const row = f.applies.get(a.id)!; assert.equal(row.state, 'unknown'); assert.equal(row.error, 'scope_apply_interrupted');
    } finally { f.cleanup(); }
});
test('a waiting change is handed to whoever asked last, so a second authorized admin is not tied to the first one', () => {
    const f = fixture();
    try {
        const first = add(f), again = f.applies.queue({id: 'parent'}, {action: 'add', mac: A, personId: 'pilot', requestId: null});
        assert.deepEqual(again, {id: first.id, created: false});
        assert.equal(f.applies.get(first.id)!.requested_by, 'parent');
        // Once sent it is no longer reassigned: the sender's authority is what was checked.
        f.applies.claim(first.id);
        f.applies.queue(actor, {action: 'add', mac: A, personId: 'pilot', requestId: null});
        assert.equal(f.applies.get(first.id)!.requested_by, 'parent');
    } finally { f.cleanup(); }
});
test('live needs the flag, manifest dispatch and a live automatic-dispatch authority', () => {
    const off = fixture(false);
    try { assert.equal(off.applies.live(), false); } finally { off.cleanup(); }
    const f = fixture();
    try {
        assert.equal(f.applies.live(), false, 'no manifest dispatch');
        f.config.dispatch = {enabled: true, pollSeconds: 2, maxBackoffSeconds: 8};
        assert.equal(f.applies.live(), false, 'no automatic authority row yet');
        f.store.run("INSERT INTO automatic_dispatch(singleton,epoch,owner_token,enabled) VALUES(1,0,'t',1)");
        assert.equal(f.applies.live(), true);
        f.store.run('UPDATE automatic_dispatch SET enabled=0');
        assert.equal(f.applies.live(), false, 'a stopped or fenced service is not live');
    } finally { f.cleanup(); }
});
