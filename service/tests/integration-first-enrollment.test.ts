import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { integrationFixture, actor, TestRouter } from './fixtures/integration.ts';
import type { FixtureOptions } from './fixtures/integration.ts';
import { Auth, issueOperatorBootstrap } from '../src/auth.ts';
import { ChildAdmin } from '../src/admin-children.ts';
import type { ChildAction } from '../src/admin-children.ts';
import { OBSERVATION_FRESH_SECONDS, IntegrationPolicy } from '../src/integration-policy.ts';
import { IntegrationStore } from '../src/integration-db.ts';
import { IntegrationWorker } from '../src/integration-worker.ts';
import { rebindIntegration } from '../src/integration-rebind.ts';
import { TestAuthenticator } from './authenticator.ts';

// The first device on a freshly installed router (empty accepted policy), in operator-dispatch mode. The app seeds the manifest's
// device as active while the router holds nobody, so the device is removed locally and added again to queue its enrollment.
// Fake router only: nothing here proves router or packet behavior.
const SEED = '02:10:20:30:40:50';
const origin = 'http://localhost:4273';
const code = (expected: string) => (error: {code?: string}) => error.code === expected;
const STALE = OBSERVATION_FRESH_SECONDS + 1;

/** A store, policy, worker and fake router bound to one manifest, with the router's policy emptied as an activation leaves it. */
function emptyRouterFixture(options: FixtureOptions = {}) {
    const f = integrationFixture(options);
    f.router.policy = {...f.router.policy, people: [], schedules: []};
    const auth = new Auth(f.store, origin, f.now, {provenance: f.config.provenance, rpName: 'Private integration test'});
    const admin = new ChildAdmin(auth, f.policy);
    async function signIn() {
        const key = new TestAuthenticator(), browser = randomBytes(32).toString('base64url');
        const registration = await auth.registrationOptions({token: issueOperatorBootstrap(f.store, 'operator', f.now())}, browser);
        const result = await auth.registrationVerify({challengeId: registration.challengeId, response: key.register(registration.options, origin)}, browser);
        return {key, session: () => auth.session(result.token, browser)};
    }
    async function act(who: Awaited<ReturnType<typeof signIn>>, action: ChildAction, target: string, params: Record<string, unknown> = {}) {
        const challenge = await admin.stepUpOptions(who.session(), {action, target, params});
        const stepUp = {challengeId: challenge.challengeId, response: who.key.login(challenge.options, origin)};
        return admin.perform(who.session(), action, target, {...params, stepUp}) as Promise<{status: number; body: Record<string, any>}>;
    }
    const people = () => f.policy.people(actor);
    const applies = () => f.router.calls.filter(call => call.kind === 'apply').length;
    return {...f, signIn, act, people, applies};
}

type Fixture = ReturnType<typeof emptyRouterFixture>;
const removeSeed = (f: Fixture, who: Awaited<ReturnType<Fixture['signIn']>>) => f.act(who, 'device_remove', 'phone', {precondition: null});
const addSeed = (f: Fixture, who: Awaited<ReturnType<Fixture['signIn']>>) =>
    f.act(who, 'device_add', 'pilot', {label: 'Explicit test device', mac: SEED, precondition: f.people().revisionToken});

test('an empty router leaves the seeded device stuck: no token, and adding it again is refused', async () => {
    const f = emptyRouterFixture();
    try {
        const operator = await f.signIn(); await f.observe();
        assert.equal(f.people().revisionToken, null);
        assert.ok(f.people().errors.includes('pilot_device_not_enrolled'));
        await assert.rejects(f.act(operator, 'device_add', 'pilot', {label: 'Again', mac: SEED, precondition: null}), code('device_already_enrolled'));
        assert.equal(f.applies(), 0);
    } finally { f.cleanup(); }
});

const MANIFESTS: readonly (readonly [string, FixtureOptions])[] = [
    ['no schedules', {}],
    ['a manifest weekly schedule', {crossMidnight: true}],
    ['editable schedules', {crossMidnight: true, schedules: {editable: true}}],
];
for (const [label, options] of MANIFESTS) {
    test(`removing the seeded device locally and adding it again enrolls it, then pause works (${label})`, async () => {
        const f = emptyRouterFixture(options);
        try {
            const operator = await f.signIn(); await f.observe();
            assert.deepEqual((await removeSeed(f, operator)).body, {removed: 'phone', routerChange: false});
            assert.ok(f.people().revisionToken);
            assert.ok(!f.people().errors.includes('pilot_device_not_enrolled'));

            const added = await addSeed(f, operator), id = added.body.operation.id as string;
            assert.equal(added.body.operation.action, 'enroll');
            assert.equal(f.applies(), 0, 'queuing sends nothing to the router');
            const plan = f.worker.prepare('apply', id); await f.worker.execute(plan, plan.scriptSha256);

            assert.equal(f.policy.operation(actor, id).state, 'confirmed');
            assert.deepEqual(f.router.policy.people, [{id: 'pilot', macs: [SEED]}]);
            assert.deepEqual(f.router.policy.schedules, f.config.enrollment.schedules);
            assert.equal(f.store.get<{state: string}>("SELECT state FROM devices WHERE identifier=?", SEED)!.state, 'active');

            f.advance(1); await f.observe();
            const pause = f.pause(0, 'first_pause_after_enroll').result.operation.id;
            const pausePlan = f.worker.prepare('apply', pause); await f.worker.execute(pausePlan, pausePlan.scriptSha256);
            assert.equal(f.policy.operation(actor, pause).state, 'confirmed');
            assert.deepEqual(f.router.policy.pauses, [{person: 'pilot', until: 0}]);
        } finally { f.cleanup(); }
    });
}

test('each step needs a fresh observation, and a permit prepared earlier still runs after a new one', async () => {
    const f = emptyRouterFixture();
    try {
        const operator = await f.signIn(); await f.observe(); f.advance(STALE);
        await assert.rejects(removeSeed(f, operator), code('approved_router_observation_required'));
        await f.observe(); await removeSeed(f, operator);

        // A page loaded while the observation was fresh still holds a token; the queue refuses it once the observation is old.
        const held = f.people().revisionToken;
        f.advance(STALE);
        await assert.rejects(f.act(operator, 'device_add', 'pilot', {label: 'Explicit test device', mac: SEED, precondition: held}), code('approved_router_observation_required'));
        // A page loaded afterwards gets no token at all.
        await assert.rejects(addSeed(f, operator), code('revision_precondition_required'));
        assert.equal(f.store.get('SELECT id FROM devices WHERE identifier=?', SEED), undefined);
        await f.observe();
        const id = (await addSeed(f, operator)).body.operation.id as string;

        // Review time between preparing and running the apply permit: far longer than the observation window, well inside the permit's.
        const plan = f.worker.prepare('apply', id); f.advance(600);
        await assert.rejects(f.worker.execute(plan, plan.scriptSha256), /approved_router_observation_required/);
        assert.equal(f.applies(), 0);
        await f.observe(); await f.worker.execute(plan, plan.scriptSha256);
        assert.equal(f.applies(), 1);
        assert.equal(f.policy.operation(actor, id).state, 'confirmed');
    } finally { f.cleanup(); }
});

// How the router refuses an absent device depends on whether the child has a schedule; tests/test-rpc.py shows both on the router side.
const ABSENT: readonly (readonly [string, FixtureOptions, string, boolean])[] = [
    ['no schedules', {}, 'incomplete_transition_address_coverage', true],
    ['a manifest weekly schedule', {crossMidnight: true}, 'incomplete_address_coverage', false],
];
for (const [label, options, refusal, recorded] of ABSENT) {
    test(`a refused enrollment removes the pending row, and the same device can be added again (${label})`, async () => {
        const f = emptyRouterFixture(options);
        try {
            const operator = await f.signIn(); await f.observe(); await removeSeed(f, operator);
            f.router.reject = refusal;
            const refused = (await addSeed(f, operator)).body.operation.id as string;
            const plan = f.worker.prepare('apply', refused); await f.worker.execute(plan, plan.scriptSha256);
            assert.equal(f.policy.operation(actor, refused).state, 'failed');
            assert.equal(f.store.get('SELECT id FROM devices WHERE identifier=?', SEED), undefined);
            assert.deepEqual(f.router.policy.people, []);

            f.router.reject = null; f.advance(1); await f.observe();
            if (recorded) {
                // The router stays unconfirmed, so the app gives no token until the router's minute job re-applies; clearing stands in for it.
                assert.equal(f.people().revisionToken, null);
                await assert.rejects(addSeed(f, operator), code('revision_precondition_required'));
                f.router.runtimeError = null; f.advance(1); await f.observe();
            }
            const id = (await addSeed(f, operator)).body.operation.id as string;
            const retry = f.worker.prepare('apply', id); await f.worker.execute(retry, retry.scriptSha256);
            assert.equal(f.policy.operation(actor, id).state, 'confirmed');
        } finally { f.cleanup(); }
    });
}

// The approval batch for operator dispatch: observe permits are prepared and reviewed ahead of time, then run next to each app step.
test('observe and apply permits prepared ahead of time are distinct and run next to each app step', async () => {
    const f = emptyRouterFixture();
    try {
        const operator = await f.signIn();
        // Two observe permits prepared in the same second are one permit: they render the same script, which runs once.
        assert.equal(f.worker.prepare('observe').scriptSha256, f.worker.prepare('observe').scriptSha256);
        const observes = [0, 1, 2].map(() => { f.advance(1); return f.worker.prepare('observe'); });
        assert.equal(new Set(observes.map(plan => plan.scriptSha256)).size, 3, 'permits prepared a second apart are distinct');
        const run = async (plan: (typeof observes)[number]) => { await f.worker.execute(plan, plan.scriptSha256); };
        f.advance(300); await run(observes[0]); await removeSeed(f, operator);
        f.advance(120); await run(observes[1]);
        const id = (await addSeed(f, operator)).body.operation.id as string;
        const apply = f.worker.prepare('apply', id);
        await assert.rejects(run(observes[1]), /dispatch_permit_already_consumed/);
        f.advance(120); await run(observes[2]); await f.worker.execute(apply, apply.scriptSha256);
        assert.equal(f.policy.operation(actor, id).state, 'confirmed');
        assert.deepEqual(f.router.policy.people, [{id: 'pilot', macs: [SEED]}]);
    } finally { f.cleanup(); }
});

test('after a rebind to a new installation, the seeded device enrolls the same way and the passkey survives', async () => {
    const f = emptyRouterFixture();
    let rebound: IntegrationStore | null = null;
    try {
        const operator = await f.signIn();
        const next = {...f.config, router: {...f.config.router, generation: 'e'.repeat(64)}, manifestDigest: '1'.repeat(64), targetDigest: '2'.repeat(64)};
        rebindIntegration(f.store, next, f.config.manifestDigest, next.manifestDigest, f.now());
        rebound = new IntegrationStore(next);
        const policy = new IntegrationPolicy(rebound, f.now), router = new TestRouter(rebound, f.now), worker = new IntegrationWorker(rebound, router, f.now);
        router.policy = {...router.policy, people: []};
        const auth = new Auth(rebound, origin, f.now, {provenance: next.provenance, rpName: 'Private integration test'});
        const admin = new ChildAdmin(auth, policy);
        assert.equal(rebound.get<{n: number}>("SELECT count(*) n FROM credentials WHERE account_id='operator' AND state='active'")!.n, 1);
        const browser = randomBytes(32).toString('base64url');
        const login = await auth.loginOptions({}, browser);
        const signedIn = await auth.loginVerify({challengeId: login.challengeId, response: operator.key.login(login.options, origin)}, browser);
        const session = () => auth.session(signedIn.token, browser);
        const act = async (action: ChildAction, target: string, params: Record<string, unknown>) => {
            const challenge = await admin.stepUpOptions(session(), {action, target, params});
            const stepUp = {challengeId: challenge.challengeId, response: operator.key.login(challenge.options, origin)};
            return admin.perform(session(), action, target, {...params, stepUp}) as Promise<{status: number; body: Record<string, any>}>;
        };
        const observe = async () => { const plan = worker.prepare('observe'); await worker.execute(plan, plan.scriptSha256); };

        await observe();
        await act('device_remove', 'phone', {precondition: null});
        const added = await act('device_add', 'pilot', {label: 'Explicit test device', mac: SEED, precondition: policy.people(actor).revisionToken});
        const plan = worker.prepare('apply', added.body.operation.id); await worker.execute(plan, plan.scriptSha256);
        assert.equal(policy.operation(actor, added.body.operation.id).state, 'confirmed');
        assert.deepEqual(router.policy.people, [{id: 'pilot', macs: [SEED]}]);
    } finally { rebound?.close(); f.cleanup(); }
});
