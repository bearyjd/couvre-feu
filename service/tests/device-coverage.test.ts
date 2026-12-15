// Per-child device coverage counts (ROADMAP item 13), behind the manifest key deviceCoverage (absent = off). Read-only; counts only.
import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { ActivityStore } from '../src/activity-store.ts';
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
function sample(f: Fixture, person: string, mac: string, at: number, state: 'valid' | 'baseline' | 'reset' | 'gap' = 'valid', bytes = 500): void {
    const valid = state === 'valid';
    f.store.run("INSERT INTO activity_samples(person_id,mac,sampled_at,router_epoch,counter_epoch,offload,tx_bytes,rx_bytes,blocked_packets,delta_state,interval_seconds,delta_bytes,delta_blocked) VALUES(?,?,?,1,1,'off',1,1,0,?,?,?,?)",
        person, mac, at, state, valid ? 30 : null, valid ? bytes : null, valid ? 0 : null);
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
const unread = {lastRead: null, lastMeasured: null, lastUnmeasured: null, lastTraffic: null};
const admin = {...actor, personIds: ['pilot', 'kid2', 'kid3']};
const empty = {inRouterRules: 0, notInRouterRules: 0, unknown: 0, countedLastDay: 0, noRecentCount: 0, unmeasuredLastDay: 0, changingAddress: 0, devices: 0};

test('counts per child: routed, pending enrol, changing address, no device; counters never read is null', async () => {
    const f = integrationFixture();
    try {
        await household(f);
        assert.deepEqual(readDeviceCoverage(f.policy, admin), {generatedAt: f.now(), countersReadAt: null, children: [
            {personId: 'pilot', ...empty, devices: 1, inRouterRules: 1, noRecentCount: 1, unmeasuredLastDay: 1, changingAddress: 1},
            {personId: 'kid2', ...empty, devices: 2, inRouterRules: 1, notInRouterRules: 1, noRecentCount: 2, unmeasuredLastDay: 2, changingAddress: 1},
            {personId: 'kid3', ...empty},
        ]});
    } finally { f.cleanup(); }
});

test('only an active device the router holds is in the rules: pending add, move and removal are not', () => {
    const counts = buildDeviceCoverage({generatedAt: 100, routerUsable: true, children: [{personId: 'pilot', routed: [PILOT, SPARE, FIXED],
        devices: (['active', 'enrolling', 'moving', 'removing'] as const).map((state, i) => ({mac: [PILOT, SPARE, FIXED, OTHER][i], state, ...unread, stableConfirmed: false}))}]});
    assert.deepEqual([counts.children[0].inRouterRules, counts.children[0].notInRouterRules, counts.children[0].unknown], [1, 3, 0]);
    const absent = buildDeviceCoverage({generatedAt: 100, routerUsable: true, children: [{personId: 'pilot', routed: [], devices: [{mac: PILOT, state: 'active', ...unread, stableConfirmed: false}]}]});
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

test('counted in the last day: valid samples with bytes moved, newer than 24 hours, for this child and this address only', async () => {
    const f = integrationFixture();
    try {
        await household(f);
        const day = 86400, read = () => readDeviceCoverage(f.policy, admin);
        const counted = () => read().children.map(c => [c.countedLastDay, c.noRecentCount, c.unmeasuredLastDay]);
        sample(f, 'kid2', PILOT, f.now() - 7); // another child's row for the pilot's address
        sample(f, 'pilot', FIXED, f.now() - 6); // the pilot's row for another child's address
        assert.deepEqual(counted(), [[0, 1, 1], [0, 2, 2], [0, 0, 0]]);
        assert.equal(read().countersReadAt, null);
        sample(f, 'pilot', PILOT, f.now() - day);
        assert.deepEqual(counted()[0], [0, 1, 1], 'exactly 24 hours old is not recent');
        assert.equal(read().countersReadAt, f.now() - day, 'the newest sample at any age');
        sample(f, 'pilot', PILOT, f.now() - day + 1, 'valid', 0);
        assert.deepEqual(counted()[0], [0, 1, 0], 'measured, and nothing moved');
        sample(f, 'pilot', PILOT, f.now() - day + 2, 'valid', 1);
        assert.deepEqual(counted()[0], [1, 0, 0]);
    } finally { f.cleanup(); }
});

test('baseline, gap and reset rows are reads of the counters but measure no traffic', async () => {
    for (const state of ['baseline', 'gap', 'reset'] as const) {
        const f = integrationFixture();
        try {
            await household(f);
            sample(f, 'pilot', PILOT, f.now() - 9, state);
            const response = readDeviceCoverage(f.policy, admin), [pilot] = response.children;
            assert.equal(response.countersReadAt, f.now() - 9, state);
            assert.deepEqual([pilot.countedLastDay, pilot.unmeasuredLastDay], [0, 1], state);
            sample(f, 'pilot', PILOT, f.now() - 100);
            const mixed = readDeviceCoverage(f.policy, admin);
            assert.equal(mixed.countersReadAt, f.now() - 9, 'a later ' + state + ' row is the last read');
            assert.equal(mixed.children[0].countedLastDay, 1);
        } finally { f.cleanup(); }
    }
});

test('through ingest: unchanged counters are not traffic, and spaced polls still count as read', async () => {
    const polls = (at: number, tx: number) => ({version: 1, router_epoch: 1, counter_epoch: 1, offload: 'off', errors: [],
        devices: [{person: 'pilot', mac: PILOT, tx_bytes: tx, rx_bytes: 0, tx_packets: 0, rx_packets: 0, blocked_packets: 0, ip: null, neighbor: 'ABSENT'}], at});
    for (const [spacing, moved, expected] of [[30, 0, [0, 1, 0]], [3600, 5_000_000, [1, 0, 0]], [3600, 0, [0, 1, 1]], [30, 500, [1, 0, 0]]] as const) {
        const f = integrationFixture();
        try {
            await household(f);
            const activity = new ActivityStore(f.store, {now: f.now});
            for (const {at, ...poll} of [polls(f.now() - spacing, 1000), polls(f.now(), 1000 + moved)]) assert.equal(activity.ingest(poll, at).stored, 1);
            const response = readDeviceCoverage(f.policy, admin), [pilot] = response.children;
            assert.equal(response.countersReadAt, f.now());
            assert.deepEqual([pilot.countedLastDay, pilot.noRecentCount, pilot.unmeasuredLastDay], expected, `${spacing}s, ${moved} bytes`);
        } finally { f.cleanup(); }
    }
});

// One stored read as ActivityStore.ingest sees it. On the real router router_epoch is its clock at read time, so it differs on every poll.
interface Read { ago: number; tx: number; counter?: number; router?: number }
test('through ingest: a rise between reads is traffic, and an unmeasured stretch is never a measured zero', async () => {
    const cases: [string, Read[], [number, number]][] = [
        ['quiet pair, then a rise across a gap', [{ago: 80000, tx: 1000}, {ago: 79970, tx: 1000}, {ago: 60, tx: 5_000_000_000}], [1, 0]],
        ['rise between reads stored as reset by a moving router clock', [{ago: 80000, tx: 1000, router: 1}, {ago: 60, tx: 5000, router: 2}], [1, 0]],
        ['quiet pair, then unchanged across a gap', [{ago: 80000, tx: 1000}, {ago: 79970, tx: 1000}, {ago: 60, tx: 1000}], [0, 1]],
        ['quiet pair, then a counter reset', [{ago: 80000, tx: 1000}, {ago: 79970, tx: 1000}, {ago: 60, tx: 5000, counter: 2}], [0, 1]],
        ['a lower counter in the same epoch', [{ago: 90, tx: 1000}, {ago: 60, tx: 10}, {ago: 30, tx: 10}], [0, 1]],
        ['a rise from a read older than the window', [{ago: 90000, tx: 1000}, {ago: 60, tx: 5000}], [0, 1]],
        ['only quiet measured intervals', [{ago: 90, tx: 1000}, {ago: 60, tx: 1000}, {ago: 30, tx: 1000}], [0, 0]],
    ];
    for (const [name, reads, expected] of cases) {
        const f = integrationFixture();
        try {
            await household(f);
            const activity = new ActivityStore(f.store, {now: f.now});
            for (const {ago, tx, counter = 1, router = 1} of reads) {
                const poll = {version: 1, router_epoch: router, counter_epoch: counter, offload: 'off', errors: [],
                    devices: [{person: 'pilot', mac: PILOT, tx_bytes: tx, rx_bytes: 0, tx_packets: 0, rx_packets: 0, blocked_packets: 0, ip: null, neighbor: 'ABSENT'}]};
                assert.equal(activity.ingest(poll, f.now() - ago).stored, 1, name);
            }
            const [pilot] = readDeviceCoverage(f.policy, admin).children;
            assert.deepEqual([pilot.countedLastDay, pilot.unmeasuredLastDay], expected, name);
        } finally { f.cleanup(); }
    }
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
            assert.deepEqual(Object.keys(c).sort(), ['changingAddress', 'countedLastDay', 'devices', 'inRouterRules', 'noRecentCount', 'notInRouterRules', 'personId', 'unknown', 'unmeasuredLastDay']);
            for (const [key, value] of Object.entries(c)) if (key !== 'personId') assert.ok(Number.isSafeInteger(value) && (value as number) >= 0, key);
            assert.equal(c.inRouterRules + c.notInRouterRules + c.unknown, c.devices);
            assert.equal(c.countedLastDay + c.noRecentCount, c.devices);
        }
    } finally { f.cleanup(); }
});

// Activity polls fill the table for the whole retention period, so the counter scan must not grow with it.
test('the counter scan is an index range over the window; only the newest read time is looked up at any age', async (t) => {
    const f = integrationFixture();
    try {
        await household(f);
        const get = t.mock.method(f.store, 'get');
        readDeviceCoverage(f.policy, {...actor, personIds: ['pilot']});
        const [call, ...more] = get.mock.calls.map(c => c.arguments as [string, ...number[]]).filter(([sql]) => sql.includes('activity_samples'));
        assert.equal(more.length, 0, 'one statement per device');
        const plan = f.store.all<{detail: string}>(`EXPLAIN QUERY PLAN ${call[0]}`, ...call.slice(1)).map(row => row.detail).filter(d => d.includes('activity_samples'));
        assert.deepEqual(plan.map(d => d.slice(d.indexOf('('))).sort(), ['(person_id=? AND mac=? AND sampled_at>?)', '(person_id=? AND mac=?)']);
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
