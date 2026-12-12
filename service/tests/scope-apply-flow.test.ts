import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { integrationFixture, actor as operatorActor } from './fixtures/integration.ts';
import { Auth, issueOperatorBootstrap } from '../src/auth.ts';
import { ChildAdmin } from '../src/admin-children.ts';
import type { ChildAction } from '../src/admin-children.ts';
import { AutomaticDispatch } from '../src/integration-automatic.ts';
import { TestAuthenticator } from './authenticator.ts';

// Placeholder, locally administered unicast MACs only.
const SEED = '02:10:20:30:40:50', NEW = '02:10:20:30:41:01';
const origin = 'http://localhost:4273';
const MAC_LIKE = /[0-9a-f]{2}(?::[0-9a-f]{2}){5}/i;

function fixture(scopeApply = true) {
    const f = integrationFixture(scopeApply ? {scopeApply: {enabled: true}} : {});
    f.config.dispatch = {enabled: true, pollSeconds: 2, maxBackoffSeconds: 8};
    f.router.reportScope = true; f.router.scopeSeen.add(NEW);
    const auth = new Auth(f.store, origin, f.now, {provenance: f.config.provenance, rpName: 'Private integration test'});
    const admin = new ChildAdmin(auth, f.policy), automatic = new AutomaticDispatch(f.worker);
    async function signIn() {
        const key = new TestAuthenticator(), browser = randomBytes(32).toString('base64url');
        const options = await auth.registrationOptions({token: issueOperatorBootstrap(f.store, 'operator', f.now())}, browser);
        const result = await auth.registrationVerify({challengeId: options.challengeId, response: key.register(options.options, origin)}, browser);
        return {key, session: () => auth.session(result.token, browser)};
    }
    type Who = Awaited<ReturnType<typeof signIn>>;
    async function act(who: Who, action: ChildAction, target: string, params: Record<string, unknown> = {}) {
        const options = await admin.stepUpOptions(who.session(), {action, target, params});
        const stepUp = {challengeId: options.challengeId, response: who.key.login(options.options, origin)};
        return admin.perform(who.session(), action, target, {...params, stepUp}) as Promise<{status: number; body: Record<string, any>; operation?: {id: string}}>;
    }
    const token = () => f.policy.people(operatorActor).revisionToken!;
    const tick = async () => { f.advance(1); await automatic.tick(); };
    const pending = () => (admin.list(operatorActor) as unknown as {pendingScope: Record<string, any>[]}).pendingScope;
    const applyRows = () => f.store.all<{action: string; state: string; error: string | null}>('SELECT action,state,error FROM scope_applies ORDER BY created_at,rowid').map(r => ({...r}));
    return {...f, admin, automatic, signIn, act, token, tick, pending, applyRows, cleanup: () => { void automatic.stop(); f.cleanup(); }};
}

test('flag on: an unknown device queues one router change, says so in words, and lists the state without any address', async () => {
    const f = fixture();
    try {
        const op = await f.signIn(); await f.tick();
        const first = await f.act(op, 'device_add', 'pilot', {label: 'Phone', mac: NEW, precondition: f.token()});
        assert.equal(first.status, 409); assert.equal(first.body.error.code, 'device_pending_router_scope');
        assert.match(first.body.error.message, /asking the router/i); assert.ok(!/cfctl/.test(first.body.error.message));
        const again = await f.act(op, 'device_add', 'pilot', {label: 'Phone', mac: NEW, precondition: f.token()});
        assert.equal(again.body.error.requestId, first.body.error.requestId);
        assert.deepEqual(f.applyRows(), [{action: 'add', state: 'queued', error: null}], 'asking twice queues once');
        const [row] = f.pending();
        assert.deepEqual(row.apply, {state: 'adding'}); assert.ok(!MAC_LIKE.test(JSON.stringify(f.pending())));
    } finally { f.cleanup(); }
});
test('flag on: the router is asked, the device becomes addable, and the second Add enrolls it', async () => {
    const f = fixture();
    try {
        const op = await f.signIn(); await f.tick();
        await f.act(op, 'device_add', 'pilot', {label: 'Phone', mac: NEW, precondition: f.token()});
        await f.tick(); await f.tick();                     // send, then observe the new scope
        assert.deepEqual(f.applyRows(), [{action: 'add', state: 'done', error: null}]);
        assert.deepEqual(f.pending(), [], 'the request left the waiting list: the UI reports it as approved');
        const added = await f.act(op, 'device_add', 'pilot', {label: 'Phone', mac: NEW, precondition: f.token()});
        assert.notEqual(added.status, 409);
        assert.equal(f.store.get<{state: string}>('SELECT state FROM devices WHERE identifier=?', NEW)!.state, 'enrolling');
        for (let i = 0; i < 4; i++) await f.tick();
        assert.equal(f.store.get<{state: string}>('SELECT state FROM devices WHERE identifier=?', NEW)!.state, 'active');
        assert.ok(f.router.policy.people.some(p => p.macs.includes(NEW)));
    } finally { f.cleanup(); }
});
test('flag on: a router refusal shows as declined with its code, and asking again queues a fresh try', async () => {
    const f = fixture();
    try {
        f.router.scopeSeen.delete(NEW);
        const op = await f.signIn(); await f.tick();
        await f.act(op, 'device_add', 'pilot', {label: 'Phone', mac: NEW, precondition: f.token()});
        await f.tick();
        assert.deepEqual(f.pending()[0]!.apply, {state: 'refused', reason: 'scope_no_evidence'});
        f.router.scopeSeen.add(NEW);
        const retry = await f.act(op, 'device_add', 'pilot', {label: 'Phone', mac: NEW, precondition: f.token()});
        assert.equal(retry.status, 409); assert.equal(f.applyRows().length, 2);
        await f.tick(); await f.tick();
        assert.deepEqual(f.applyRows().map(r => r.state), ['refused', 'done']);
    } finally { f.cleanup(); }
});
test('flag off: the manual router-administrator path is exactly as before, with no apply state anywhere', async () => {
    const f = fixture(false);
    try {
        const op = await f.signIn(); await f.tick();
        const result = await f.act(op, 'device_add', 'pilot', {label: 'Phone', mac: NEW, precondition: f.token()});
        assert.equal(result.status, 409); assert.match(result.body.error.message, /cfctl scope-add/);
        await f.tick(); await f.tick();
        assert.equal(f.router.calls.filter(c => c.kind === 'scope').length, 0);
        assert.equal(f.store.get<{n: number}>('SELECT count(*) n FROM scope_applies')!.n, 0);
        assert.ok(!('apply' in f.pending()[0]!));
    } finally { f.cleanup(); }
});
test('removing a confirmed device also takes it out of the router scope; the install-time floor stays', async () => {
    const f = fixture();
    try {
        const op = await f.signIn(); await f.tick();
        await f.act(op, 'device_add', 'pilot', {label: 'Phone', mac: NEW, precondition: f.token()});
        await f.tick(); await f.tick();
        await f.act(op, 'device_add', 'pilot', {label: 'Phone', mac: NEW, precondition: f.token()});
        for (let i = 0; i < 4; i++) await f.tick();
        const device = f.store.get<{id: string}>('SELECT id FROM devices WHERE identifier=?', NEW)!.id;
        assert.ok(f.router.scope.includes(NEW));
        await f.act(op, 'device_remove', device, {precondition: f.token()});
        for (let i = 0; i < 6; i++) await f.tick();
        assert.ok(!f.router.policy.people.some(p => p.macs.includes(NEW)), 'unenrolled on the router');
        assert.ok(!f.router.scope.includes(NEW), 'and out of the router scope');
        assert.deepEqual(f.applyRows().map(r => `${r.action}:${r.state}`), ['add:done', 'remove:done']);
        assert.ok(f.router.scope.includes(SEED), 'the floor is never touched');
    } finally { f.cleanup(); }
});
test('removing a device that was never in the service-managed scope queues nothing', async () => {
    const f = fixture();
    try {
        const op = await f.signIn(); await f.tick();
        const seed = f.store.get<{id: string}>('SELECT id FROM devices WHERE identifier=?', SEED)!.id;
        await f.act(op, 'device_remove', seed, {precondition: f.token()});
        for (let i = 0; i < 6; i++) await f.tick();
        assert.equal(f.store.get<{n: number}>("SELECT count(*) n FROM scope_applies WHERE action='remove'")!.n, 0, 'a floor address is never queued for removal');
        assert.ok(f.router.scope.includes(SEED));
    } finally { f.cleanup(); }
});
test('deleting a device the router never held also takes back the scope the service gave it', async () => {
    const f = fixture();
    try {
        const op = await f.signIn(); await f.tick();
        await f.act(op, 'device_add', 'pilot', {label: 'Phone', mac: NEW, precondition: f.token()});
        await f.tick(); await f.tick();
        assert.ok(f.router.scope.includes(NEW));
        // The enrollment never reached the router's policy (a refused or superseded one), but the device row is there.
        f.store.run("INSERT INTO devices(id,person_id,label,identifier_kind,identifier,state,created_at) VALUES('d_local','pilot','Phone','mac',?,'active',?)", NEW, f.now());
        const removed = await f.act(op, 'device_remove', 'd_local', {precondition: f.token()});
        assert.equal(removed.body.routerChange, false);
        await f.tick(); await f.tick(); await f.tick();
        assert.ok(!f.router.scope.includes(NEW), 'the address left the router scope too');
        assert.deepEqual(f.applyRows().map(r => `${r.action}:${r.state}`), ['add:done', 'remove:done']);
    } finally { f.cleanup(); }
});
test('a change cancelled before it was sent shows as declined with its code, not as a manual-approval wait', async () => {
    const f = fixture();
    try {
        const op = await f.signIn(); await f.tick();
        await f.act(op, 'device_add', 'pilot', {label: 'Phone', mac: NEW, precondition: f.token()});
        f.store.run("UPDATE scope_applies SET state='cancelled',error='scope_apply_not_authorized'");
        assert.deepEqual(f.pending()[0]!.apply, {state: 'refused', reason: 'scope_apply_not_authorized'});
        f.store.run("UPDATE scope_applies SET state='cancelled',error=NULL");
        assert.ok(!('apply' in f.pending()[0]!));
    } finally { f.cleanup(); }
});
test('flag on but nothing can send (automatic authority fenced): the manual router-administrator path is shown and nothing is queued', async () => {
    const f = fixture();
    try {
        const op = await f.signIn(); await f.tick();
        await f.automatic.stop();                          // a stopped service has automatic_dispatch.enabled=0
        const result = await f.act(op, 'device_add', 'pilot', {label: 'Phone', mac: NEW, precondition: f.token()});
        assert.equal(result.status, 409); assert.match(result.body.error.message, /cfctl scope-add/); assert.doesNotMatch(result.body.error.message, /asking the router/i);
        assert.equal(f.store.get<{n: number}>('SELECT count(*) n FROM scope_applies')!.n, 0, 'nothing waits for a sender that does not exist');
        assert.ok(!('apply' in f.pending()[0]!), 'and the list never says the router is being asked');
    } finally { f.cleanup(); }
});
