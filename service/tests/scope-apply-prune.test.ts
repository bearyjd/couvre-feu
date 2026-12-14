import test from 'node:test';
import assert from 'node:assert/strict';
import { SCOPE_DISPATCH_KEEP, SCOPE_DISPATCH_RETENTION_SECONDS, ScopeApplyStore } from '../src/integration-scope-apply.ts';
import { wireIntegration } from '../src/integration-wiring.ts';
import { IntegrationStore } from '../src/integration-db.ts';
import { rebindIntegration } from '../src/integration-rebind.ts';
import { actor, integrationFixture } from './fixtures/integration.ts';

const DAY = 86400;
function fixture() {
    const f = integrationFixture({scopeApply: {enabled: true}});
    const applies = new ScopeApplyStore(f.store, f.now);
    let n = 0;
    /** One settled dispatch record, `ageSeconds` old. */
    function record(kind: string, ageSeconds: number, batchState = 'spent', stepState = 'resolved') {
        const id = `batch_${kind}_${n++}`, at = f.now() - ageSeconds;
        f.store.run("INSERT INTO dispatch_batches(id,script_sha256,target_digest,generation,dispatch_epoch,approved_at,expires_at,state) VALUES(?,?,?,?,0,?,?,?)", id, String(n).padStart(64, '0'), 'target', 'g'.repeat(64), at, at + 60, batchState);
        f.store.run("INSERT INTO dispatch_steps(batch_id,ordinal,operation_id,kind,request_digest,argv_json,stdin_text,deadline_ms,state,claim_token,lease_until) VALUES(?,1,NULL,?,?,?,?,5000,?,?,?)", id, kind, 'digest', '[]', '', stepState, 'token', at + 60);
        return id;
    }
    const batches = (kind: string) => f.store.all<{id: string}>("SELECT b.id FROM dispatch_batches b JOIN dispatch_steps s ON s.batch_id=b.id WHERE s.kind=? ORDER BY b.id", kind).map(r => String(r.id));
    return {...f, applies, record, batches};
}

test('old settled scope dispatch records are removed; recent ones, the newest few, other kinds and unsettled ones stay', () => {
    const f = fixture();
    try {
        const old = SCOPE_DISPATCH_RETENTION_SECONDS + DAY;
        const stale = Array.from({length: SCOPE_DISPATCH_KEEP + 3}, (_, i) => f.record('scope', old + i));
        const recent = f.record('scope', DAY);
        const running = f.record('scope', old + 99, 'running', 'consumed');
        const observe = f.record('observe', old);
        const removed = f.applies.prune();
        // The newest SCOPE_DISPATCH_KEEP scope records (the recent one among them) stay; only settled ones beyond that go.
        assert.equal(removed, stale.length - (SCOPE_DISPATCH_KEEP - 1), 'only the settled records beyond the newest SCOPE_DISPATCH_KEEP are removed');
        const left = f.batches('scope');
        assert.ok(left.includes(recent) && left.includes(running), 'recent and unsettled records stay');
        assert.ok(!left.includes(stale[stale.length - 1]), 'the oldest stale record is gone');
        assert.deepEqual(f.batches('observe'), [observe], 'other step kinds are never touched');
        assert.equal(f.applies.prune(), 0, 'a second pass finds nothing');
    } finally { f.cleanup(); }
});

test('nothing is removed while an old change is still queued, sent or unknown', () => {
    const f = fixture();
    try {
        const old = SCOPE_DISPATCH_RETENTION_SECONDS + DAY;
        for (let i = 0; i < SCOPE_DISPATCH_KEEP + 2; i++) f.record('scope', old + i);
        f.applies.queue(actor, {action: 'add', mac: '02:aa:bb:cc:dd:01', personId: 'pilot'});
        f.advance(SCOPE_DISPATCH_RETENTION_SECONDS + DAY);
        const before = f.batches('scope').length;
        assert.equal(f.applies.prune(), 0);
        assert.equal(f.batches('scope').length, before);
    } finally { f.cleanup(); }
});

test('a change left unsettled by an earlier router generation does not stop pruning after a rebind', () => {
    const f = fixture();
    let reopened: IntegrationStore | undefined;
    try {
        const old = SCOPE_DISPATCH_RETENTION_SECONDS + DAY;
        for (let i = 0; i < SCOPE_DISPATCH_KEEP + 2; i++) f.record('scope', old + i);
        const sent = f.applies.queue(actor, {action: 'add', mac: '02:aa:bb:cc:dd:02', personId: 'pilot'});
        f.applies.claim(sent.id); f.applies.settleTransport(sent.id, 'possible', 'router_timeout');
        const waiting = f.applies.queue(actor, {action: 'add', mac: '02:aa:bb:cc:dd:01', personId: 'pilot'});
        f.store.stopDispatch(f.now());
        const next = {...f.config, router: {...f.config.router, generation: 'e'.repeat(64)}, manifestDigest: 'f'.repeat(64), targetDigest: '9'.repeat(64)};
        rebindIntegration(f.store, next, f.config.manifestDigest, next.manifestDigest, f.now());
        reopened = new IntegrationStore(next);
        const applies = new ScopeApplyStore(reopened, f.now);
        f.advance(old);
        // Nothing in the new generation will ever settle these two rows.
        applies.recoverStale(); applies.observe([]);
        assert.deepEqual([applies.get(waiting.id)!.state, applies.get(sent.id)!.state], ['queued', 'unknown']);
        assert.equal(applies.prune(), 2);
    } finally { reopened?.close(); f.cleanup(); }
});

test('scope_applies rows are never pruned, and the hourly wiring prune covers the scope records', () => {
    const f = fixture();
    try {
        const {id} = f.applies.queue(actor, {action: 'add', mac: '02:aa:bb:cc:dd:01', personId: 'pilot'});
        f.applies.claim(id); f.applies.settleReply(id, {ok: true});
        const old = SCOPE_DISPATCH_RETENTION_SECONDS + 2 * DAY;
        for (let i = 0; i < SCOPE_DISPATCH_KEEP + 2; i++) f.record('scope', old + i);
        f.advance(old);
        wireIntegration(f.config, f.store, f.router).prune();
        assert.equal(f.batches('scope').length, SCOPE_DISPATCH_KEEP);
        assert.equal(f.applies.get(id)!.state, 'done');
    } finally { f.cleanup(); }
});
