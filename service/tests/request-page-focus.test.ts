import test from 'node:test';
import { freePort } from './free-port.ts';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { actor } from './fixtures/integration.ts';
import { world, bedtime } from './fixtures/grant-world.ts';
import { RouterTransportError } from '../src/router-transport.ts';
import { Auth } from '../src/auth.ts';
import { appServer } from '../src/http.ts';

const BASE_FIELDS = ['allowanceUntil', 'canRequest', 'code', 'createdAt', 'expiresAt', 'grantedMinutes', 'minutes', 'retryAfter', 'state'];
type World = Awaited<ReturnType<typeof world>>;
const token = (w: World) => w.f.policy.people(actor).revisionToken!;
const status = (w: World) => w.service.status(w.link.token, 'client-a');
/** Starts and applies a focus window; returns the deadline the router holds. */
async function startFocus(w: World, minutes = 60, key = 'focus_key_12345678901') {
    w.f.config.focus = {enabled: true};
    await w.dispatch(w.f.policy.focus(actor, 'pilot', minutes, token(w), key).result.operation.id);
    return w.f.router.policy.pauses.find(p => p.person === 'pilot')!.until;
}

test('the child status carries only focusUntil during a focus window, on the poll and on the submit response', async () => {
    const w = await world();
    try {
        assert.deepEqual(Object.keys(status(w)).sort(), BASE_FIELDS, 'absent without a focus window');
        const until = await startFocus(w);
        const polled = status(w);
        assert.equal(polled.focusUntil, until);
        assert.deepEqual(Object.keys(polled).sort(), [...BASE_FIELDS, 'focusUntil'].sort(), 'nothing else is disclosed');
        const ops = () => w.f.store.get<{n: number}>('SELECT count(*) n FROM operations')!.n, before = ops();
        const asked = w.service.submit(w.link.token, 15, 'homework', 'client-a');
        assert.equal(asked.state, 'pending', 'an ask during focus waits for a parent; it is not unsupported');
        assert.equal(asked.focusUntil, until);
        await w.service.advance();
        assert.equal(ops(), before, 'the ask queued nothing');
        assert.equal(w.f.router.policy.pauses[0].until, until, 'the ask did not end or shorten focus');
        assert.equal(status(w).focusUntil, until);
    } finally { w.f.cleanup(); }
});

test('the end time disappears at expiry, on a parent Resume and when a manual pause replaces the window', async () => {
    const w = await world();
    try {
        const until = await startFocus(w, 15);
        // Observed 5 s before the end, read 5 s after it: the observation is still fresh and still lists the window.
        w.f.advance(until - 5 - w.f.now());
        await w.f.observe();
        assert.equal(status(w).focusUntil, until);
        w.f.advance(10);
        assert.equal(w.f.policy.routerHealthy(), true, 'only the deadline can hide the window here');
        assert.equal(w.f.store.observation().value!.status.effectivePauses[0].until, until);
        assert.equal(status(w).focusUntil, undefined, 'over by the service clock before the next observation');
        await w.f.observe();
        assert.equal(status(w).focusUntil, undefined);
        await startFocus(w, 15, 'focus_key_second_1234');
        assert.notEqual(status(w).focusUntil, undefined);
        await w.dispatch(w.f.policy.mutate(actor, 'pilot', 'resume', {}, token(w), 'resume_key_1234567890').result.operation.id);
        assert.equal(status(w).focusUntil, undefined);
        await startFocus(w, 15, 'focus_key_third_12345');
        await w.dispatch(w.f.policy.mutate(actor, 'pilot', 'pause', {until: w.f.now() + 1200}, token(w), 'manual_key_1234567890').result.operation.id);
        assert.equal(status(w).focusUntil, undefined, 'a manual pause is never disclosed to the child');
    } finally { w.f.cleanup(); }
});

test('a manual pause, a bedtime and a queued focus window that the router has not applied are not disclosed', async () => {
    for (const over of [{pauses: [{person: 'pilot', until: 0}]}, bedtime]) {
        const w = await world(over);
        try { w.f.config.focus = {enabled: true}; assert.deepEqual(Object.keys(status(w)).sort(), BASE_FIELDS); } finally { w.f.cleanup(); }
    }
    const w = await world();
    try {
        w.f.config.focus = {enabled: true};
        w.f.policy.focus(actor, 'pilot', 30, token(w), 'focus_key_12345678901');
        assert.equal(status(w).focusUntil, undefined);
    } finally { w.f.cleanup(); }
});

test('flag off or a stale router observation: no field, and the rest of the status still answers', async () => {
    const w = await world();
    try {
        const until = await startFocus(w);
        for (const flag of [undefined, {enabled: false}]) { w.f.config.focus = flag; assert.deepEqual(Object.keys(status(w)).sort(), BASE_FIELDS); }
        w.f.config.focus = {enabled: true};
        assert.equal(status(w).focusUntil, until);
        w.f.advance(600);
        assert.equal(status(w).focusUntil, undefined, 'stale observation');
        assert.equal(status(w).state, 'none');
    } finally { w.f.cleanup(); }
});

test('an unreadable focus label never breaks the ask or the poll', async () => {
    const w = await world();
    try {
        await startFocus(w);
        w.f.store.run("UPDATE operations SET request_json='not json' WHERE action='pause'");
        const asked = w.service.submit(w.link.token, 15, '', 'client-a');
        assert.equal(asked.state, 'pending'); assert.equal(asked.focusUntil, undefined);
        assert.equal(status(w).state, 'pending');
    } finally { w.f.cleanup(); }
});

test('"approving" stays hidden: the focus field does not change between the ask and the router taking the grant', async () => {
    const w = await world();
    try {
        const until = await startFocus(w), id = w.ask(15), before = status(w);
        await w.service.approve(actor, id, 15);
        assert.equal(w.row(id).state, 'approving');
        const during = status(w);
        assert.equal(during.state, 'pending'); assert.equal(during.focusUntil, until); assert.equal(during.allowanceUntil, null);
        // grantedMinutes already changes with the approval without this field; the focus notice adds no further difference.
        assert.deepEqual({...during, grantedMinutes: null}, {...before, grantedMinutes: null});
        await w.dispatch(w.row(id).grant_operation_id!);
        await w.service.advance();
        const approved = status(w);
        assert.equal(approved.state, 'approved'); assert.equal(approved.focusUntil, undefined, 'the allowance lifts the window');
        w.f.advance(15 * 60 + 1); await w.f.observe();
        assert.equal(status(w).focusUntil, until, 'the window blocks again when the grant ends');
    } finally { w.f.cleanup(); }
});

test('an unconfirmed apply of the grant drops the field while the request is still approving, and reports no allowance', async () => {
    const faults: [string, (w: World) => void][] = [
        ['apply timeout', w => { w.f.router.failure = new RouterTransportError('ssh_timeout'); }],
        ['confirmation one revision behind', w => { w.f.router.transform = o => ({...o, status: {...o.status, confirmedRevision: o.status.desiredRevision! - 1}}); }],
    ];
    for (const [name, fault] of faults) {
        const w = await world();
        try {
            const until = await startFocus(w), id = w.ask(15);
            await w.service.approve(actor, id, 15);
            assert.equal(status(w).focusUntil, until, name);
            fault(w);
            await w.dispatch(w.row(id).grant_operation_id!);
            assert.equal(w.row(id).state, 'approving', name);
            const after = status(w);
            assert.equal(after.state, 'pending', name); assert.equal(after.allowanceUntil, null, name);
            assert.equal(after.focusUntil, undefined, name);
        } finally { w.f.cleanup(); }
    }
});

test('HTTP: /child/status carries focusUntil only with time requests on; off is 404', async () => {
    for (const mode of ['parents', 'owner', 'off'] as const) {
        const w = await world();
        try {
            const until = await startFocus(w), port = await freePort(), origin = `http://localhost:${port}`;
            w.f.config.timeRequests = {mode};
            if (mode === 'owner') w.f.config.ownerAccountId = 'operator';
            const auth = new Auth(w.f.store, origin, w.f.now, {provenance: w.f.config.provenance, rpName: 'Private integration test'});
            const server = appServer(auth, w.f.policy, {...w.f.config, port, origin, host: `localhost:${port}`});
            server.listen(port, '127.0.0.1'); await once(server, 'listening');
            try {
                const response = await fetch(`${origin}/child/status`, {method: 'POST', headers: {'Content-Type': 'application/json', origin}, body: JSON.stringify({token: w.link.token})});
                const body = await response.json() as {focusUntil?: number};
                assert.equal(response.status, mode === 'off' ? 404 : 200, mode);
                assert.equal(body.focusUntil, mode === 'off' ? undefined : until, mode);
            } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
        } finally { w.f.cleanup(); }
    }
});
