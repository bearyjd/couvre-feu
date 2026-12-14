// Per-child device coverage counts (ROADMAP item 13), behind the manifest key deviceCoverage (absent = off). Read-only; counts only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { Auth, issueOperatorBootstrap } from '../src/auth.ts';
import { appServer } from '../src/http.ts';
import { buildDeviceCoverage, readDeviceCoverage } from '../src/device-coverage.ts';
import { freePort } from './free-port.ts';
import { TestAuthenticator } from './authenticator.ts';
import { actor, integrationFixture } from './fixtures/integration.ts';
import { normalizePolicy } from '../../shared/src/router-schema.ts';

// Placeholder addresses. PILOT and SPARE have the locally administered bit ("private"); FIXED does not.
const PILOT = '02:10:20:30:40:50', SPARE = '02:10:20:30:40:62', FIXED = '00:10:20:30:40:63', OTHER = '02:10:20:30:40:64';
const MAC_PATTERN = /[0-9a-f]{2}([:-][0-9a-f]{2}){5}/i;
type Fixture = ReturnType<typeof integrationFixture>;

function child(f: Fixture, id: string): void {
    f.store.run("INSERT INTO people(id,name,kind,active,created_at) VALUES(?,?,'child',1,?)", id, `Kid ${id}`, f.now());
}
function device(f: Fixture, person: string, id: string, mac: string, state = 'active'): void {
    f.store.run("INSERT INTO devices(id,person_id,label,identifier_kind,identifier,state,created_at) VALUES(?,?,?,'mac',?,?,?)", id, person, `Label ${id}`, mac, state, f.now());
}
function sample(f: Fixture, person: string, mac: string, at: number, state: 'valid' | 'baseline' | 'reset' | 'gap' = 'valid'): void {
    const valid = state === 'valid';
    f.store.run("INSERT INTO activity_samples(person_id,mac,sampled_at,router_epoch,counter_epoch,offload,tx_bytes,rx_bytes,blocked_packets,delta_state,interval_seconds,delta_bytes,delta_blocked) VALUES(?,?,?,1,1,'off',1,1,0,?,?,?,?)",
        person, mac, at, state, valid ? 30 : null, valid ? 0 : null, valid ? 0 : null);
}
function stable(f: Fixture, mac: string, confirmed: 0 | 1, generation = f.config.router.generation): void {
    f.store.run('INSERT INTO inventory_devices(generation,mac,ipv4_json,hostname,source,first_seen,last_seen) VALUES(?,?,?,?,?,?,?)', generation, mac, '[]', null, 'lease', f.now(), f.now());
    f.store.run("INSERT INTO inventory_decisions(generation,mac,role,stable_confirmed,stable_at,decided_by,decided_at) VALUES(?,?,'kid',?,?,'operator',?)", generation, mac, confirmed, confirmed ? f.now() : null, f.now());
}
/** pilot: one routed private device. kid2: a routed fixed device and a pending enrol. kid3: no device. */
async function household(f: Fixture): Promise<void> {
    child(f, 'kid2'); child(f, 'kid3');
    device(f, 'kid2', 'fixed', FIXED);
    device(f, 'kid2', 'spare', SPARE, 'enrolling');
    f.router.policy = normalizePolicy({version: 1, revision: 1, people: [{id: 'pilot', macs: [PILOT]}, {id: 'kid2', macs: [FIXED]}], pauses: [], schedules: []}, f.config.protectedMacs);
    await f.observe();
}
const admin = {...actor, personIds: ['pilot', 'kid2', 'kid3']};
const empty = {inRouterRules: 0, notInRouterRules: 0, unknown: 0, countedLastDay: 0, noRecentCount: 0, changingAddress: 0, devices: 0};

test('counts per child: routed, pending enrol, changing address, no device; counters never read is null', async () => {
    const f = integrationFixture();
    try {
        await household(f);
        assert.deepEqual(readDeviceCoverage(f.policy, admin), {generatedAt: f.now(), countersReadAt: null, children: [
            {personId: 'pilot', ...empty, devices: 1, inRouterRules: 1, noRecentCount: 1, changingAddress: 1},
            {personId: 'kid2', ...empty, devices: 2, inRouterRules: 1, notInRouterRules: 1, noRecentCount: 2, changingAddress: 1},
            {personId: 'kid3', ...empty},
        ]});
    } finally { f.cleanup(); }
});

test('only an active device the router holds is in the rules: pending add, move and removal are not', () => {
    const counts = buildDeviceCoverage({generatedAt: 100, routerUsable: true, children: [{personId: 'pilot', routed: [PILOT, SPARE, FIXED],
        devices: (['active', 'enrolling', 'moving', 'removing'] as const).map((state, i) => ({mac: [PILOT, SPARE, FIXED, OTHER][i], state, lastSample: null, stableConfirmed: false}))}]});
    assert.deepEqual([counts.children[0].inRouterRules, counts.children[0].notInRouterRules, counts.children[0].unknown], [1, 3, 0]);
    const absent = buildDeviceCoverage({generatedAt: 100, routerUsable: true, children: [{personId: 'pilot', routed: [], devices: [{mac: PILOT, state: 'active', lastSample: null, stableConfirmed: false}]}]});
    assert.equal(absent.children[0].notInRouterRules, 1);
});

test('a stale, failed or unhealthy router observation makes every device unknown', async () => {
    const cases: [string, (f: Fixture) => Promise<void> | void][] = [
        ['older than 30 seconds', f => f.advance(31)],
        ['observation error', f => { f.store.run("UPDATE integration_state SET observation_error='ssh_timeout' WHERE singleton=1"); }],
        ['router-reported error', async f => { f.router.transform = o => ({...o, errors: ['ambiguous_wan']}); f.advance(1); await f.observe(); }],
        ['drift', async f => { f.router.transform = o => ({...o, status: {...o.status, drift: true}}); f.advance(1); await f.observe(); }],
    ];
    for (const [name, spoil] of cases) {
        const f = integrationFixture();
        try {
            await household(f);
            await spoil(f);
            for (const c of readDeviceCoverage(f.policy, admin).children) {
                assert.deepEqual([c.inRouterRules, c.notInRouterRules, c.unknown], [0, 0, c.devices], name);
            }
        } finally { f.cleanup(); }
    }
    const f = integrationFixture();
    try {
        const counts = readDeviceCoverage(f.policy, actor);
        assert.equal(counts.children[0].unknown, 1, 'never observed');
    } finally { f.cleanup(); }
});

test('only children in the viewer scope are counted, and only theirs set countersReadAt', async () => {
    const f = integrationFixture();
    try {
        await household(f);
        sample(f, 'pilot', PILOT, f.now() - 500);
        sample(f, 'kid2', FIXED, f.now() - 100);
        const scoped = readDeviceCoverage(f.policy, {...actor, role: 'parent', personIds: ['pilot']});
        assert.deepEqual(scoped.children.map(c => c.personId), ['pilot']);
        assert.equal(scoped.countersReadAt, f.now() - 500);
        assert.equal(readDeviceCoverage(f.policy, admin).countersReadAt, f.now() - 100);
        f.store.run("UPDATE people SET active=0 WHERE id='kid2'");
        assert.deepEqual(readDeviceCoverage(f.policy, admin).children.map(c => c.personId), ['pilot', 'kid3'], 'an inactive child is left out');
    } finally { f.cleanup(); }
});

test('counted in the last day: valid samples newer than 24 hours, for this child and this address only', async () => {
    const f = integrationFixture();
    try {
        await household(f);
        const day = 86400, counted = () => readDeviceCoverage(f.policy, admin).children.map(c => [c.countedLastDay, c.noRecentCount]);
        sample(f, 'pilot', PILOT, f.now() - 10, 'baseline');
        sample(f, 'pilot', PILOT, f.now() - 9, 'gap');
        sample(f, 'pilot', PILOT, f.now() - 8, 'reset');
        sample(f, 'kid2', PILOT, f.now() - 7); // another child's row for the pilot's address
        sample(f, 'pilot', FIXED, f.now() - 6); // the pilot's row for another child's address
        assert.deepEqual(counted(), [[0, 1], [0, 2], [0, 0]]);
        assert.equal(readDeviceCoverage(f.policy, admin).countersReadAt, null);
        sample(f, 'pilot', PILOT, f.now() - day);
        assert.deepEqual(counted()[0], [0, 1], 'exactly 24 hours old is not recent');
        assert.equal(readDeviceCoverage(f.policy, admin).countersReadAt, f.now() - day, 'the newest valid sample at any age');
        sample(f, 'pilot', PILOT, f.now() - day + 1);
        assert.deepEqual(counted()[0], [1, 0]);
    } finally { f.cleanup(); }
});

test('a private address is changing until this generation has a stable confirmation', async () => {
    const f = integrationFixture();
    try {
        await household(f);
        const changing = () => readDeviceCoverage(f.policy, admin).children.map(c => c.changingAddress);
        assert.deepEqual(changing(), [1, 1, 0]);
        stable(f, PILOT, 1, 'f'.repeat(64)); // another router generation
        assert.deepEqual(changing(), [1, 1, 0]);
        stable(f, SPARE, 0);
        assert.deepEqual(changing(), [1, 1, 0]);
        stable(f, PILOT, 1);
        assert.deepEqual(changing(), [0, 1, 0]);
    } finally { f.cleanup(); }
});

test('the response holds integers and child ids only, and reading writes nothing', async (t) => {
    const f = integrationFixture();
    try {
        await household(f);
        sample(f, 'pilot', PILOT, f.now() - 5);
        sample(f, 'pilot', OTHER, f.now() - 5); // unenrolled: ActivityStore.report() would purge it
        const changes = () => f.store.get<{n: number}>('SELECT total_changes() AS n')!.n, before = changes(), run = t.mock.method(f.store, 'run');
        const response = readDeviceCoverage(f.policy, admin), text = JSON.stringify(response);
        assert.equal(run.mock.callCount(), 0);
        assert.equal(changes(), before);
        assert.doesNotMatch(text, MAC_PATTERN);
        assert.doesNotMatch(text, /Label|Explicit|192\.168/);
        for (const c of response.children) {
            assert.deepEqual(Object.keys(c).sort(), ['changingAddress', 'countedLastDay', 'devices', 'inRouterRules', 'noRecentCount', 'notInRouterRules', 'personId', 'unknown']);
            for (const [key, value] of Object.entries(c)) if (key !== 'personId') assert.ok(Number.isSafeInteger(value) && (value as number) >= 0, key);
            assert.equal(c.inRouterRules + c.notInRouterRules + c.unknown, c.devices);
            assert.equal(c.countedLastDay + c.noRecentCount, c.devices);
        }
    } finally { f.cleanup(); }
});

async function signIn(f: Fixture, origin: string, account: string) {
    const cookies = new Map<string, string>();
    async function send(path: string, body?: unknown) {
        const response = await fetch(origin + path, {
            method: body === undefined ? 'GET' : 'POST',
            headers: {Origin: origin, 'Content-Type': 'application/json', Cookie: [...cookies].map(([key, value]) => key + '=' + value).join('; ')},
            ...(body === undefined ? {} : {body: JSON.stringify(body)}),
        });
        for (const entry of response.headers.getSetCookie()) {
            const [key, value] = entry.split(';')[0].split('=');
            cookies.set(key, value);
        }
        return response;
    }
    const options = await send('/auth/register/options', {token: issueOperatorBootstrap(f.store, account, f.now())});
    assert.equal(options.status, 200);
    const {challengeId, options: credential} = await options.json();
    const verified = await send('/auth/register/verify', {challengeId, response: new TestAuthenticator().register(credential, origin)});
    assert.equal(verified.status, 200);
    await verified.json();
    return send;
}

test('HTTP: flag absent is 404 with no /people field; on, any signed-in parent gets their own children only', async () => {
    const f = integrationFixture();
    const port = await freePort(), origin = 'http://localhost:' + port;
    const auth = new Auth(f.store, origin, f.now, {provenance: f.config.provenance, rpName: 'Private integration test'});
    const server = appServer(auth, f.policy, {...f.config, port, origin, host: 'localhost:' + port});
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    try {
        await household(f);
        f.store.run("UPDATE accounts SET person_ids=? WHERE id='operator'", '["pilot","kid2","kid3"]');
        const operator = await signIn(f, origin, 'operator'), parent = await signIn(f, origin, 'parent');
        const off = await operator('/coverage');
        assert.equal(off.status, 404);
        assert.equal((await off.json()).error.code, 'route_not_found');
        const plain = await (await operator('/people')).json();
        assert.equal('deviceCoverage' in plain, false);
        f.config.deviceCoverage = {enabled: false};
        assert.equal((await operator('/coverage')).status, 404);
        assert.equal('deviceCoverage' in await (await operator('/people')).json(), false);
        f.config.deviceCoverage = {enabled: true};
        assert.deepEqual(await (await operator('/people')).json(), {...plain, deviceCoverage: true}, 'the only /people difference');
        const all = await operator('/coverage');
        assert.equal(all.status, 200);
        assert.equal(all.headers.get('cache-control'), 'no-store');
        assert.deepEqual((await all.json()).children.map((c: {personId: string}) => c.personId), ['pilot', 'kid2', 'kid3']);
        const own = await (await parent('/coverage')).text();
        assert.deepEqual(JSON.parse(own).children.map((c: {personId: string}) => c.personId), ['pilot']);
        assert.doesNotMatch(own, MAC_PATTERN);
        const anonymous = await fetch(origin + '/coverage');
        assert.equal(anonymous.status, 401);
        await anonymous.json();
    } finally {
        server.close();
        server.closeAllConnections();
        await once(server, 'close');
        f.cleanup();
    }
});
