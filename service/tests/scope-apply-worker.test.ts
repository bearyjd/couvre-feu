import test from 'node:test';
import assert from 'node:assert/strict';
import { AutomaticDispatch } from '../src/integration-automatic.ts';
import { RouterTransportError } from '../src/router-transport.ts';
import { SCOPE_APPLY_ATTEMPTS } from '../src/integration-scope-apply.ts';
import { scopeDigest } from '../../shared/src/router-rpc.ts';
import { actor, integrationFixture } from './fixtures/integration.ts';

const NEW = '02:aa:bb:cc:dd:01', OTHER = '02:aa:bb:cc:dd:02';
function fixture(scopeApply = true) {
    const f = integrationFixture(scopeApply ? {scopeApply: {enabled: true}} : {});
    f.config.dispatch = {enabled: true, pollSeconds: 2, maxBackoffSeconds: 8};
    f.router.reportScope = true; f.router.scopeSeen.add(NEW); f.router.scopeSeen.add(OTHER);
    const automatic = new AutomaticDispatch(f.worker), applies = f.worker.scopeApplies;
    return {...f, automatic, applies, cleanup: () => { void automatic.stop(); f.cleanup(); },
        ask: (action: 'add' | 'remove', mac = NEW) => { const request = action === 'add' ? f.worker.scope.request(actor, 'pilot', mac) : null; return applies.queue(actor, {action, mac, personId: 'pilot', requestId: request?.id ?? null}); },
        tick: async (seconds = 1) => { f.advance(seconds); await automatic.tick(); },
        scopeCalls: () => f.router.calls.filter(c => c.kind === 'scope'),
        changes: () => f.store.all<{outcome: string}>("SELECT outcome FROM audit WHERE action='router_scope_change' ORDER BY id").map(r => JSON.parse(r.outcome) as {result: string})};
}

test('an add settles in one cycle from a fresh observation: one scope call against the observed base, the row done, the request observed next cycle', async () => {
    const f = fixture();
    try {
        await f.tick();                               // first observation seeds the scope
        const {id} = f.ask('add');
        await f.tick();
        assert.equal(f.scopeCalls().length, 1);
        assert.equal(f.scopeCalls()[0]!.scope!.base, scopeDigest(['02:10:20:30:40:50']));
        assert.equal(f.applies.get(id)!.state, 'done');
        assert.ok(f.router.scope.includes(NEW));
        await f.tick();                               // the next observation shows it
        assert.equal(f.store.get<{state: string}>("SELECT state FROM scope_requests WHERE mac=?", NEW)!.state, 'observed');
        assert.deepEqual(f.changes().map(c => c.result), ['matched']);
        assert.equal(f.scopeCalls().length, 1, 'never re-sent');
        assert.equal(f.store.get<{n: number}>("SELECT count(*) n FROM audit WHERE action='automatic_scope_apply'")!.n, 2, 'claimed and settled');
        assert.equal(f.store.get<{n: number}>("SELECT count(*) n FROM automatic_read_summary WHERE kind='scope'")!.n, 0);
        assert.equal(f.store.get<{state: string}>("SELECT state FROM dispatch_steps WHERE kind='scope'")!.state, 'resolved');
    } finally { f.cleanup(); }
});
test('the router refuses under its lock: the row is refused with the router code and is not retried', async () => {
    const f = fixture();
    try {
        f.router.scopeSeen.delete(NEW);
        await f.tick(); const {id} = f.ask('add');
        await f.tick(); await f.tick(); await f.tick();
        assert.equal(f.scopeCalls().length, 1);
        const row = f.applies.get(id)!; assert.deepEqual([row.state, row.error], ['refused', 'scope_no_evidence']);
        assert.deepEqual(f.router.scope, ['02:10:20:30:40:50']);
    } finally { f.cleanup(); }
});
test('a lost reply after the router committed is unknown, then done from the next observation, and is never re-sent', async () => {
    const f = fixture();
    try {
        f.router.scopeReplyLost = true;
        await f.tick(); const {id} = f.ask('add');
        await f.tick();
        assert.equal(f.applies.get(id)!.state, 'unknown');
        assert.equal(f.store.get<{state: string}>("SELECT state FROM dispatch_steps WHERE kind='scope'")!.state, 'resolved', 'the step never blocks a rebind');
        await f.tick();
        assert.equal(f.applies.get(id)!.state, 'done');
        assert.equal(f.scopeCalls().length, 1);
    } finally { f.cleanup(); }
});
test('a possibly delivered failure that never landed is retried under the cap, then refused as unconfirmed', async () => {
    const f = fixture();
    try {
        f.router.scopeFailure = new RouterTransportError('ssh_timeout', 'possible');
        await f.tick(); const {id} = f.ask('add');
        for (let i = 0; i < SCOPE_APPLY_ATTEMPTS + 2; i++) await f.tick();
        assert.equal(f.scopeCalls().length, SCOPE_APPLY_ATTEMPTS);
        const row = f.applies.get(id)!; assert.deepEqual([row.state, row.error], ['refused', 'scope_apply_unconfirmed']);
        assert.ok(!f.router.scope.includes(NEW));
    } finally { f.cleanup(); }
});
test('a never-delivered failure requeues, and the change lands once the router answers', async () => {
    const f = fixture();
    try {
        f.router.scopeFailure = new RouterTransportError('ssh_spawn_failed', 'not_delivered');
        await f.tick(); const {id} = f.ask('add');
        await f.tick(); assert.equal(f.applies.get(id)!.state, 'queued');
        f.router.scopeFailure = null; await f.tick();
        assert.equal(f.applies.get(id)!.state, 'done'); assert.equal(f.scopeCalls().length, 2);
    } finally { f.cleanup(); }
});
test('an old router that silently ignores the verb never changes scope and ends refused, not stuck', async () => {
    const f = fixture();
    try {
        f.router.scopeOldRouter = true;
        await f.tick(); const {id} = f.ask('add');
        for (let i = 0; i < SCOPE_APPLY_ATTEMPTS + 2; i++) await f.tick();
        assert.equal(f.applies.get(id)!.state, 'refused'); assert.deepEqual(f.router.scope, ['02:10:20:30:40:50']);
    } finally { f.cleanup(); }
});
test('the router scope moved after the observation: the stale base is refused by the router and the change lands on the next cycle', async () => {
    const f = fixture();
    try {
        await f.tick(); const {id} = f.ask('add');
        f.router.onReturn = kind => { if (kind === 'observe') { f.router.onReturn = null; f.router.scope = [...f.router.scope, OTHER].sort(); } };
        await f.tick();
        assert.equal(f.scopeCalls().length, 1); assert.equal(f.applies.get(id)!.state, 'queued'); assert.equal(f.applies.get(id)!.error, 'scope_base_conflict');
        assert.ok(!f.router.scope.includes(NEW));
        await f.tick();
        assert.equal(f.applies.get(id)!.state, 'done'); assert.ok(f.router.scope.includes(NEW) && f.router.scope.includes(OTHER));
        assert.equal(f.scopeCalls()[1]!.scope!.base, scopeDigest(['02:10:20:30:40:50', OTHER]));
    } finally { f.cleanup(); }
});
test('a removal the service sent is explained (info), a removal nobody asked for is not', async () => {
    const f = fixture();
    try {
        await f.tick(); f.ask('add'); await f.tick(); await f.tick();
        f.ask('remove'); await f.tick(); await f.tick();
        assert.ok(!f.router.scope.includes(NEW));
        assert.deepEqual(f.changes().map(c => c.result), ['matched', 'matched']);
        // An admin removes another device on the router by hand.
        f.router.scopeSeen.add(OTHER); f.router.scope = [...f.router.scope, OTHER].sort(); await f.tick();
        f.router.scope = f.router.scope.filter(m => m !== OTHER); await f.tick();
        assert.deepEqual(f.changes().map(c => c.result), ['matched', 'matched', 'unmatched', 'unmatched']);
    } finally { f.cleanup(); }
});
test('with the flag off nothing is sent and the scope table stays empty', async () => {
    const f = fixture(false);
    try {
        await f.tick(); await f.tick();
        assert.equal(f.scopeCalls().length, 0);
        await f.automatic.stop();
        assert.deepEqual(f.applies.nextQueued(), undefined);
        await f.worker.applyNextScope(f.automatic.owner); assert.equal(f.scopeCalls().length, 0);
    } finally { f.cleanup(); }
});
test('nothing is sent from a stale observation or while an operation is in flight', async () => {
    const f = fixture();
    try {
        await f.tick(); const {id} = f.ask('add');
        f.advance(120);                                 // the observation is no longer fresh
        await f.worker.applyNextScope(f.automatic.owner);
        assert.equal(f.scopeCalls().length, 0); assert.equal(f.applies.get(id)!.state, 'queued');
        await f.tick();                                 // fresh again: the first change goes out
        assert.equal(f.applies.get(id)!.state, 'done');
        const before = f.scopeCalls().length;
        const queued = f.pause().result.operation;      // an operation is now in flight (no cycle has run since)
        const second = f.ask('add', OTHER);
        await f.worker.applyNextScope(f.automatic.owner);
        assert.equal(f.scopeCalls().length, before, `operation ${queued.id} in flight blocks a scope send`);
        assert.deepEqual([f.applies.get(second.id)!.state, f.applies.get(second.id)!.attempts], ['queued', 0]);
    } finally { f.cleanup(); }
});
test('a scope change has no operator-approved or ad-hoc path', async () => {
    const f = fixture();
    try {
        await f.tick();
        const {id} = f.ask('add'), plan = f.worker.prepare('scope', undefined, {id, action: 'add', mac: NEW, base: scopeDigest(f.router.scope)});
        await assert.rejects(f.worker.execute(plan, plan.scriptSha256), /scope_requires_automatic_permit/);
        await assert.rejects(f.worker.executeAutomatic('scope', f.automatic.owner), /scope_requires_queued_change/);
        assert.throws(() => f.worker.prepare('scope'), /scope_change_required/);
        assert.throws(() => f.worker.prepare('observe', undefined, {id, action: 'add', mac: NEW, base: scopeDigest(f.router.scope)}), /scope_change_required/);
        assert.equal(f.scopeCalls().length, 0);
        // The same plan through the automatic path still re-checks the row: a claimed or unknown row is refused at claim.
        f.applies.claim(id);
        await assert.rejects((f.worker as unknown as {run: (p: unknown, o: unknown) => Promise<void>}).run(plan, f.automatic.owner), /scope_apply_not_queued/);
        assert.equal(f.scopeCalls().length, 0);
    } finally { f.cleanup(); }
});
test('a queued add is authorized again when it is sent: a deactivated or demoted admin, a retired child or a closed request cancels it unsent', async () => {
    const cases: [string, (f: ReturnType<typeof fixture>) => void][] = [
        ['admin deactivated', f => f.store.run("UPDATE accounts SET active=0 WHERE id='operator'")],
        ['admin demoted', f => f.store.run("UPDATE accounts SET role='parent' WHERE id='operator'")],
        ['child dropped from the admin scope', f => f.store.run("UPDATE accounts SET person_ids='[]' WHERE id='operator'")],
        ['child retired', f => f.store.run("UPDATE people SET active=0 WHERE id='pilot'")],
        ['request no longer pending', f => f.store.run("UPDATE scope_requests SET state='cancelled'")],
    ];
    for (const [name, change] of cases) {
        const f = fixture();
        try {
            await f.tick(); const {id} = f.ask('add');
            change(f);
            await f.tick(); await f.tick();
            const row = f.applies.get(id)!;
            assert.equal(f.scopeCalls().length, 0, `${name}: nothing sent`);
            assert.deepEqual([row.state, row.error], ['cancelled', 'scope_apply_not_authorized'], name);
            assert.deepEqual(f.router.scope, ['02:10:20:30:40:50'], name);
            assert.equal(f.store.get<{n: number}>("SELECT count(*) n FROM dispatch_steps WHERE kind='scope'")!.n, 0, `${name}: no step claimed`);
        } finally { f.cleanup(); }
    }
});
test('a queued removal needs no continued approval: it only narrows the scope', async () => {
    const f = fixture();
    try {
        await f.tick(); f.ask('add'); await f.tick(); await f.tick();
        f.ask('remove'); f.store.run("UPDATE accounts SET active=0 WHERE id='operator'");
        await f.tick(); await f.tick();
        assert.ok(!f.router.scope.includes(NEW));
    } finally { f.cleanup(); }
});

type Runner = {run: (plan: unknown, owner: unknown) => Promise<void>};
test('the claim itself refuses a change whose base is not the scope the service last observed', async () => {
    const f = fixture();
    try {
        await f.tick(); const {id} = f.ask('add');
        // A plan prepared against a scope that is not the observed one (the observation moved on, or the plan is stale): the invocation is
        // internally consistent, so only the claim's own comparison with the stored observation can refuse it.
        const plan = f.worker.prepare('scope', undefined, {id, action: 'add', mac: NEW, base: scopeDigest([...f.router.scope, OTHER].sort())});
        await assert.rejects((f.worker as unknown as Runner).run(plan, f.automatic.owner), (e: {code?: string}) => e.code === 'scope_base_changed');
        assert.equal(f.scopeCalls().length, 0); assert.deepEqual([f.applies.get(id)!.state, f.applies.get(id)!.attempts], ['queued', 0]);
    } finally { f.cleanup(); }
});
test('an operation that became active after the plan was prepared blocks the claim', async () => {
    const f = fixture();
    try {
        await f.tick(); const {id} = f.ask('add');
        const plan = f.worker.prepare('scope', undefined, {id, action: 'add', mac: NEW, base: scopeDigest(f.router.scope)});
        f.pause();                                       // an operation is active now
        await assert.rejects((f.worker as unknown as Runner).run(plan, f.automatic.owner), (e: {code?: string}) => e.code === 'scope_apply_operation_active');
        assert.equal(f.scopeCalls().length, 0); assert.deepEqual([f.applies.get(id)!.state, f.applies.get(id)!.attempts], ['queued', 0]);
    } finally { f.cleanup(); }
});
test('only a removal this service actually sent explains a removal, and only once', async () => {
    for (const state of ['queued', 'refused', 'cancelled'] as const) {
        const f = fixture();
        try {
            await f.tick(); f.ask('add'); await f.tick(); await f.tick();
            f.store.run("INSERT INTO scope_applies(id,action,mac,person_id,requested_by,state,error,attempts,generation,created_at,updated_at) VALUES('scope_apply_aaaaaaaaaaaa','remove',?,'pilot','operator',?,NULL,1,?,?,?)", NEW, state, f.config.router.generation, f.now(), f.now());
            f.router.scope = f.router.scope.filter(m => m !== NEW); await f.tick();    // someone else removed it
            assert.equal(f.changes().at(-1)!.result, 'unmatched', `a ${state} removal row explains nothing`);
        } finally { f.cleanup(); }
    }
    const f = fixture();
    try {
        await f.tick(); f.ask('add'); await f.tick(); await f.tick();
        f.ask('remove'); await f.tick(); await f.tick();
        assert.equal(f.changes().at(-1)!.result, 'matched', 'the removal it sent');
        f.router.scopeSeen.add(NEW); f.router.scope = [...f.router.scope, NEW].sort(); await f.tick();   // an administrator puts it back
        assert.equal(f.changes().at(-1)!.result, 'unmatched');
        f.router.scope = f.router.scope.filter(m => m !== NEW); await f.tick();                         // and removes it again within the hour
        assert.equal(f.changes().at(-1)!.result, 'unmatched', 'the earlier service removal does not explain this one');
    } finally { f.cleanup(); }
    const g = fixture();
    try {
        await g.tick(); g.ask('add'); await g.tick(); await g.tick(); g.ask('remove'); await g.tick(); await g.tick();
        g.router.scopeSeen.add(NEW); g.router.scope = [...g.router.scope, NEW].sort(); await g.tick();
        g.advance(3700); g.router.scope = g.router.scope.filter(m => m !== NEW); await g.tick();
        assert.equal(g.changes().at(-1)!.result, 'unmatched', 'older than the window');
    } finally { g.cleanup(); }
});
test('a reply that arrives after the installation generation changed is not applied to the row; the stale sweep and a fresh observation settle it', async () => {
    const f = fixture();
    try {
        await f.tick(); const {id} = f.ask('add');
        let release!: () => void;
        f.router.scopeDefer = new Promise<void>(resolve => { release = resolve; });
        f.advance(1);
        const cycle = f.automatic.tick();
        for (let i = 0; i < 50 && f.router.scopeCalls.length === 0; i++) await new Promise(resolve => setImmediate(resolve));
        assert.equal(f.scopeCalls().length, 1, 'the send is in flight');
        assert.equal(f.applies.get(id)!.state, 'sent');
        // The generation moves while the reply is outstanding (a rebind), then the router answers ok.
        f.store.run("UPDATE integration_state SET generation=? WHERE singleton=1", 'f'.repeat(64));
        release(); await cycle;
        assert.equal(f.applies.get(id)!.state, 'sent', 'the reply says nothing about this installation, so the row is not settled by it');
        assert.equal(f.store.get<{state: string}>("SELECT state FROM dispatch_steps WHERE kind='scope'")!.state, 'resolved', 'the step still settles, so nothing is left blocking');
        assert.equal(f.store.get<{n: number}>("SELECT count(*) n FROM audit WHERE action='automatic_scope_apply' AND outcome LIKE '%:done'")!.n, 0, 'and no done line is written for it');
        f.advance(120); f.applies.recoverStale();
        assert.deepEqual([f.applies.get(id)!.state, f.applies.get(id)!.error], ['unknown', 'scope_apply_interrupted']);
    } finally { f.cleanup(); }
});

test('a resend of an add needs the same authority as the first send; a removal only needs dispatch not to be stopped', async () => {
    const cases: [string, 'add' | 'remove', (f: ReturnType<typeof fixture>) => void, boolean][] = [
        ['admin disabled', 'add', f => f.store.run("UPDATE accounts SET active=0 WHERE id='operator'"), false],
        ['request no longer pending', 'add', f => f.store.run("UPDATE scope_requests SET state='cancelled'"), false],
        ['dispatch stopped', 'add', f => f.store.stopDispatch(), false],
        ['dispatch stopped, removal', 'remove', f => f.store.stopDispatch(), false],
        ['admin disabled, removal', 'remove', f => f.store.run("UPDATE accounts SET active=0 WHERE id='operator'"), true],
    ];
    for (const [name, action, change, after] of cases) {
        const f = fixture();
        try {
            if (action === 'remove') f.router.scope.push(NEW);
            await f.tick(); f.ask(action);
            const answers: boolean[] = [];
            f.router.duringSend = mayResend => { answers.push(mayResend()); change(f); answers.push(mayResend()); };
            await f.tick();
            assert.deepEqual(answers, [true, after], name);
        } finally { f.cleanup(); }
    }
});

