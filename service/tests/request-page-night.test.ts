import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { freePort } from './free-port.ts';
import { actor } from './fixtures/integration.ts';
import { world } from './fixtures/grant-world.ts';
import { Auth } from '../src/auth.ts';
import { appServer } from '../src/http.ts';
import { REQUEST_TTL_SECONDS } from '../src/time-requests.ts';

const BASE_FIELDS = ['allowanceUntil', 'canRequest', 'code', 'createdAt', 'expiresAt', 'grantedMinutes', 'minutes', 'retryAfter', 'state'];
type World = Awaited<ReturnType<typeof world>>;
const status = (w: World) => w.service.status(w.link.token, 'client-a');
const utc = (...a: [number, number, number, number, number, number]) => Date.UTC(a[0], a[1] - 1, a[2], a[3], a[4], a[5]) / 1000;
const at = (w: World, epoch: number) => w.f.advance(epoch - w.f.now());
const nextUtc = (w: World, hour: number) => { const day = Math.floor(w.f.now() / 86400) * 86400 + hour * 3600; return day > w.f.now() ? day : day + 86400; };

test('quietHours is present, and true, only from 21:00 to 07:00 New York by the service clock', async () => {
    const w = await world();
    try {
        // EST (UTC-5) and, after the March change, EDT (UTC-4).
        for (const [epoch, quiet] of [[utc(2030, 1, 16, 1, 59, 59), false], [utc(2030, 1, 16, 2, 0, 0), true], [utc(2030, 1, 16, 11, 59, 59), true], [utc(2030, 1, 16, 12, 0, 0), false],
            [utc(2030, 7, 16, 0, 59, 59), false], [utc(2030, 7, 16, 1, 0, 0), true], [utc(2030, 7, 16, 10, 59, 59), true], [utc(2030, 7, 16, 11, 0, 0), false]] as const) {
            at(w, epoch);
            const got = status(w);
            assert.equal(got.quietHours, quiet ? true : undefined, String(epoch));
            assert.deepEqual(Object.keys(got).sort(), quiet ? [...BASE_FIELDS, 'quietHours'].sort() : BASE_FIELDS, 'nothing else is added');
        }
    } finally { w.f.cleanup(); }
});

test('a night request still lapses after 15 minutes; the poll and the submit response both carry quietHours, and it goes at 07:00', async () => {
    const w = await world();
    try {
        at(w, nextUtc(w, 5));
        const asked = w.service.submit(w.link.token, 15, '', 'client-a');
        assert.equal(asked.state, 'pending'); assert.equal(asked.quietHours, true);
        assert.equal(asked.expiresAt! - asked.createdAt!, REQUEST_TTL_SECONDS);
        w.f.advance(REQUEST_TTL_SECONDS);
        const night = status(w);
        assert.equal(night.state, 'expired'); assert.equal(night.quietHours, true); assert.equal(night.canRequest, true);
        at(w, nextUtc(w, 13));
        const day = status(w);
        assert.equal(day.state, 'expired'); assert.equal(day.quietHours, undefined);
    } finally { w.f.cleanup(); }
});

async function served(w: World, mode: 'owner' | 'parents', ownerAccountId: string | undefined, run: (call: (path: string, body?: object) => Promise<Record<string, unknown>>) => Promise<void>) {
    const port = await freePort(), origin = `http://localhost:${port}`;
    const auth = new Auth(w.f.store, origin, w.f.now, {provenance: w.f.config.provenance, rpName: 'Private integration test'});
    const server = appServer(auth, w.f.policy, {...w.f.config, port, origin, host: `localhost:${port}`, timeRequests: {mode}, ...(ownerAccountId ? {ownerAccountId} : {})} as typeof w.f.config);
    server.listen(port, '127.0.0.1'); await once(server, 'listening');
    try {
        await run(async (path, body = {}) => {
            const response = await fetch(origin + path, {method: 'POST', headers: {'Content-Type': 'application/json', origin}, body: JSON.stringify({token: w.link.token, ...body})});
            assert.equal(response.status, 200); return await response.json() as Record<string, unknown>;
        });
    } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
}
const passkey = (w: World, state: string) => w.f.store.run("INSERT INTO credentials(id,account_id,public_key,counter,transports,state) VALUES(?,'parent',?,0,'[]',?)", `key_${state}`, new Uint8Array([1]), state);

test('owner mode: askDirectly is the same bare true whatever keeps the owner from deciding, and goes when the owner can', async () => {
    const w = await world();
    try {
        at(w, nextUtc(w, 17));
        const scope = w.f.store.get<{person_ids: string}>("SELECT person_ids FROM accounts WHERE id='parent'")!.person_ids;
        await served(w, 'owner', 'parent', async call => {
            const blocked = await call('/child/status');
            assert.equal(blocked.askDirectly, true, 'no passkey');
            assert.deepEqual(Object.keys(blocked).sort(), [...BASE_FIELDS, 'askDirectly'].sort());
            passkey(w, 'pending');
            assert.deepEqual(await call('/child/status'), blocked, 'a passkey waiting for approval cannot sign in');
            passkey(w, 'active');
            const open = await call('/child/status');
            assert.equal('askDirectly' in open, false);
            assert.deepEqual({...open, askDirectly: true}, blocked, 'nothing else differs');
            w.f.store.run("UPDATE accounts SET active=0 WHERE id='parent'");
            assert.deepEqual(await call('/child/status'), blocked, 'inactive');
            w.f.store.run("UPDATE accounts SET active=1,person_ids='[]' WHERE id='parent'");
            assert.deepEqual(await call('/child/status'), blocked, 'not assigned to this child');
            const asked = await call('/child/request', {minutes: 15});
            assert.equal(asked.state, 'pending'); assert.equal(asked.askDirectly, true, 'the submit response says so too');
            w.f.store.run("UPDATE accounts SET person_ids=? WHERE id='parent'", scope);
            assert.equal('askDirectly' in await call('/child/status'), false);
        });
        await served(w, 'owner', 'missing_account', async call => { assert.equal((await call('/child/status')).askDirectly, true, 'missing'); });
        await served(w, 'parents', undefined, async call => { assert.equal('askDirectly' in await call('/child/status'), false, 'parents mode makes no claim'); });
        await served(w, 'parents', 'missing_account', async call => { assert.equal('askDirectly' in await call('/child/status'), false, 'ownerAccountId is ignored outside owner mode'); });
    } finally { w.f.cleanup(); }
});

test('a failed owner read makes no claim and never breaks the ask or the poll', async () => {
    const w = await world();
    try {
        const { TimeRequestService } = await import('../src/time-requests.ts');
        const service = new TimeRequestService(w.f.store, w.f.policy, w.f.now, undefined, w.grants, () => { throw new Error('unreadable'); });
        const link = await service.issueLink(actor, 'pilot');
        assert.equal(service.status(link.token).askDirectly, undefined);
        const asked = service.submit(link.token, 15, '');
        assert.equal(asked.state, 'pending'); assert.equal(asked.askDirectly, undefined);
    } finally { w.f.cleanup(); }
});
