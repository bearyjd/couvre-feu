// Per-child daily online time estimate (ROADMAP item 8), behind the manifest key quota (absent = off). Estimate only: no
// enforcement, no limits. Daily totals per child, kept 8 weeks. A day with no usable coverage is unknown (null), never zero.
import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { ActivityStore } from '../src/activity-store.ts';
import { Auth, issueOperatorBootstrap } from '../src/auth.ts';
import { appServer } from '../src/http.ts';
import { ONLINE_TIME_RETENTION_DAYS, pruneOnlineTime, readOnlineTime, rollupOnlineTime } from '../src/online-time.ts';
import { freePort } from './free-port.ts';
import { TestAuthenticator } from './authenticator.ts';
import { actor, integrationFixture } from './fixtures/integration.ts';

const PILOT = '02:10:20:30:40:50';
const MAC_PATTERN = /[0-9a-f]{2}([:-][0-9a-f]{2}){5}/i;
const DAY = 86400;
type Fixture = ReturnType<typeof integrationFixture>;
const today = (f: Fixture) => Math.floor(f.now() / DAY) * DAY;
const dateOf = (start: number) => new Date(start * 1000).toISOString().slice(0, 10);

/** `minutes` back-to-back valid 60 s samples starting at `start` (a minute boundary), each moving 100000 bytes: every minute is covered and online. */
function active(f: Fixture, start: number, minutes: number, bytes = 100000): void {
    for (let i = 1; i <= minutes; i++) {
        f.store.run("INSERT INTO activity_samples(person_id,mac,sampled_at,router_epoch,counter_epoch,offload,tx_bytes,rx_bytes,blocked_packets,delta_state,interval_seconds,delta_bytes,delta_blocked) VALUES('pilot',?,?,?,1,'off',1,1,0,'valid',60,?,0)",
            PILOT, start + i * 60, start + i * 60, bytes);
    }
}
const days = (f: Fixture, personIds = ['pilot']) => readOnlineTime(f.policy, f.worker.activity, {...actor, personIds});
const dayOf = (f: Fixture, daysAgo: number, personId = 'pilot') => days(f, ['pilot', 'kid2']).children.find(c => c.personId === personId)!.days.find(d => d.date === dateOf(today(f) - daysAgo * DAY))!;

test('a measured day is an estimate: partial coverage is "at least", and the figure carries its label', () => {
    const f = integrationFixture();
    try {
        active(f, today(f) - 2 * DAY + 36000, 10);
        const response = days(f);
        assert.equal(response.estimate, true);
        assert.equal(response.accuracy, 'unmeasured');
        assert.match(response.disclaimer, /estimate/i);
        assert.equal(response.retentionDays, ONLINE_TIME_RETENTION_DAYS);
        const [pilot] = response.children, day = dayOf(f, 2);
        assert.equal(pilot.days.length, ONLINE_TIME_RETENTION_DAYS);
        assert.equal(pilot.days.at(-1)!.date, dateOf(today(f)));
        assert.deepEqual([day.coverage, day.estimatedOnlineMinutes, day.coveredMinutes, day.atLeast, day.source], ['partial', 10, 10, true, 'live']);
        assert.ok(day.unknownMinutes > 1000);
    } finally { f.cleanup(); }
});

test('unknown stays unknown: days with no coverage, gap-only days and a child the policy does not hold are null, never zero', () => {
    const f = integrationFixture();
    try {
        f.store.run("INSERT INTO people(id,name,kind,active,created_at) VALUES('kid2','Kid kid2','child',1,?)", f.now());
        f.store.run("INSERT INTO activity_samples(person_id,mac,sampled_at,router_epoch,counter_epoch,offload,tx_bytes,rx_bytes,blocked_packets,delta_state,interval_seconds,delta_bytes,delta_blocked) VALUES('pilot',?,?,1,1,'off',1,1,0,'gap',NULL,NULL,NULL)", PILOT, today(f) - DAY + 40000);
        const response = days(f, ['pilot', 'kid2']);
        for (const child of response.children) {
            for (const d of child.days) {
                assert.equal(d.estimatedOnlineMinutes, null, `${child.personId} ${d.date}`);
                assert.equal(d.coverage, 'none');
                assert.equal(d.atLeast, false);
                assert.equal(d.source, 'none');
            }
        }
    } finally { f.cleanup(); }
});

test('a covered quiet day is a measured zero, distinct from an unmeasured one', () => {
    const f = integrationFixture();
    try {
        active(f, today(f) - DAY + 36000, 5, 10);
        const day = dayOf(f, 1);
        assert.deepEqual([day.coverage, day.estimatedOnlineMinutes, day.coveredMinutes], ['partial', 0, 5]);
        assert.equal(dayOf(f, 3).estimatedOnlineMinutes, null);
    } finally { f.cleanup(); }
});

test('totals are kept 8 weeks as daily rows after the samples are gone; older days and unknown children are removed', () => {
    const f = integrationFixture();
    try {
        f.store.run("INSERT INTO people(id,name,kind,active,created_at) VALUES('kid2','Kid kid2','child',1,?)", f.now());
        active(f, today(f) - 3 * DAY + 36000, 12);
        rollupOnlineTime(f.store, f.worker.activity);
        f.store.run('DELETE FROM activity_samples');
        const kept = dayOf(f, 3);
        assert.deepEqual([kept.estimatedOnlineMinutes, kept.coveredMinutes, kept.source, kept.atLeast], [12, 12, 'stored', true]);
        rollupOnlineTime(f.store, f.worker.activity);
        assert.equal(dayOf(f, 3).estimatedOnlineMinutes, 12, 'a rollup with the samples gone never erases a stored day');
        f.store.run("INSERT INTO online_time_days(person_id,day,expected_minutes,covered_minutes,online_minutes,undercounted,updated_at) VALUES('pilot',?,1440,1440,100,0,?)", dateOf(today(f) - 60 * DAY), f.now());
        f.store.run("INSERT INTO online_time_days(person_id,day,expected_minutes,covered_minutes,online_minutes,undercounted,updated_at) VALUES('gone',?,1440,1440,100,0,?)", dateOf(today(f) - DAY), f.now());
        f.store.run("INSERT INTO online_time_days(person_id,day,expected_minutes,covered_minutes,online_minutes,undercounted,updated_at) VALUES('pilot',?,1440,1440,100,0,?)", dateOf(today(f) - 40 * DAY), f.now());
        assert.equal(pruneOnlineTime(f.store, f.now()), 2, 'older than 8 weeks, and a person who is not an active child');
        const left = f.store.all<{person_id: string; day: string}>('SELECT person_id,day FROM online_time_days ORDER BY day').map(r => `${r.person_id} ${r.day}`);
        assert.deepEqual(left, [`pilot ${dateOf(today(f) - 40 * DAY)}`, `pilot ${dateOf(today(f) - 3 * DAY)}`]);
    } finally { f.cleanup(); }
});

test('a day the sample retention has partly cut is not written: it would read as a complete, shorter day', () => {
    const f = integrationFixture();
    try {
        // The fixture clock is 04:00 UTC, so with 3 days of samples the day 3 days ago starts before the window.
        const short = new ActivityStore(f.store, {retentionDays: 3, now: f.now});
        active(f, today(f) - 3 * DAY + 36000, 6);
        active(f, today(f) - 2 * DAY + 36000, 7);
        rollupOnlineTime(f.store, short);
        assert.deepEqual(f.store.all<{day: string}>('SELECT day FROM online_time_days').map(r => r.day), [dateOf(today(f) - 2 * DAY)]);
    } finally { f.cleanup(); }
});

test('a live day the sample retention has partly cut reads as partial against the whole day, never complete or zero', () => {
    const f = integrationFixture();
    try {
        // The fixture clock is 04:00 UTC, so with 3 days of samples the window starts at 04:00 three days ago.
        const short = new ActivityStore(f.store, {retentionDays: 3, now: f.now});
        const start = today(f) - 3 * DAY;
        active(f, start + 4 * 3600, 20 * 60);
        const read = () => readOnlineTime(f.policy, short, {...actor, personIds: ['pilot']}).children[0].days;
        const day = (back: number) => read().find(d => d.date === dateOf(today(f) - back * DAY))!;
        const cut = day(3);
        assert.deepEqual([cut.coverage, cut.expectedMinutes, cut.coveredMinutes, cut.unknownMinutes, cut.atLeast, cut.estimatedOnlineMinutes, cut.source],
            ['partial', 1440, 1200, 240, true, 1200, 'live']);
        const gone = day(4);
        assert.deepEqual([gone.coverage, gone.estimatedOnlineMinutes, gone.source], ['none', null, 'none']);
        // A measured, fully covered day inside the window still reads as complete.
        active(f, today(f) - 2 * DAY, 1440);
        assert.deepEqual([day(2).coverage, day(2).atLeast], ['complete', false]);
    } finally { f.cleanup(); }
});

const row = (f: Fixture, daysAgo: number) => f.store.get<{covered_minutes: number; online_minutes: number}>('SELECT covered_minutes,online_minutes FROM online_time_days WHERE day=?', dateOf(today(f) - daysAgo * DAY))!;
const figures = (f: Fixture, daysAgo: number) => { const d = dayOf(f, daysAgo); return [d.source, d.coveredMinutes, d.estimatedOnlineMinutes]; };

test('a stored day that covers more minutes than the samples now do is kept, by the read and by the rollup', () => {
    const f = integrationFixture();
    try {
        const start = today(f) - 2 * DAY + 36000;
        active(f, start, 12);
        rollupOnlineTime(f.store, f.worker.activity);
        f.store.run('DELETE FROM activity_samples WHERE sampled_at>?', start + 5 * 60);
        assert.deepEqual(figures(f, 2), ['stored', 12, 12]);
        rollupOnlineTime(f.store, f.worker.activity);
        assert.deepEqual({...row(f, 2)}, {covered_minutes: 12, online_minutes: 12});
    } finally { f.cleanup(); }
});

test('equal coverage is a tie and the current samples win; more coverage replaces the stored day', () => {
    const f = integrationFixture();
    try {
        const start = today(f) - 2 * DAY + 36000;
        active(f, start, 12);
        rollupOnlineTime(f.store, f.worker.activity);
        f.store.run('UPDATE activity_samples SET delta_bytes=10');
        assert.deepEqual(figures(f, 2), ['live', 12, 0]);
        rollupOnlineTime(f.store, f.worker.activity);
        assert.deepEqual({...row(f, 2)}, {covered_minutes: 12, online_minutes: 0});
        active(f, start + 3600, 3);
        assert.deepEqual(figures(f, 2), ['live', 15, 3]);
        rollupOnlineTime(f.store, f.worker.activity);
        assert.deepEqual({...row(f, 2)}, {covered_minutes: 15, online_minutes: 3});
    } finally { f.cleanup(); }
});

test('unassigning a device can lower a kept total: the remaining devices cover as much and its online minutes are gone', () => {
    const f = integrationFixture();
    const assign = (macs: string[]) => {
        const policy = JSON.parse(f.store.get<{desired_json: string}>('SELECT desired_json FROM service_state WHERE singleton=1')!.desired_json);
        policy.people.find((p: {id: string}) => p.id === 'pilot').macs = macs;
        f.store.run('UPDATE service_state SET desired_json=? WHERE singleton=1', JSON.stringify(policy));
    };
    try {
        const start = today(f) - 2 * DAY + 36000, second = '02:10:20:30:40:51';
        assign([PILOT, second]);
        active(f, start, 12);
        f.store.run('UPDATE activity_samples SET mac=?', second);
        active(f, start, 12, 10);
        rollupOnlineTime(f.store, f.worker.activity);
        assert.deepEqual({...row(f, 2)}, {covered_minutes: 12, online_minutes: 12});
        assign([PILOT]);
        assert.equal(f.worker.activity.purgeUnenrolled(), 12);
        rollupOnlineTime(f.store, f.worker.activity);
        assert.deepEqual({...row(f, 2)}, {covered_minutes: 12, online_minutes: 0});
        assert.deepEqual(figures(f, 2), ['live', 12, 0]);
    } finally { f.cleanup(); }
});

test('a total stored while its day was still running never reads as complete once more of the day has passed', () => {
    const f = integrationFixture();
    try {
        rollupOnlineTime(f.store, f.worker.activity); // creates the table
        for (const daysAgo of [0, 1, 20]) {
            f.store.run("INSERT INTO online_time_days(person_id,day,expected_minutes,covered_minutes,online_minutes,undercounted,updated_at) VALUES('pilot',?,60,60,9,0,?)", dateOf(today(f) - daysAgo * DAY), f.now());
        }
        for (const [daysAgo, expected] of [[0, (f.now() - today(f)) / 60], [1, 1440], [20, 1440]]) {
            const d = dayOf(f, daysAgo);
            assert.deepEqual([d.source, d.expectedMinutes, d.unknownMinutes, d.coverage, d.atLeast], ['stored', expected, expected - 60, 'partial', true], `${daysAgo} days ago`);
        }
    } finally { f.cleanup(); }
});

test('the offload state is carried: counters that may undercount say so', () => {
    const f = integrationFixture();
    try {
        active(f, today(f) - DAY + 36000, 3);
        f.store.run("UPDATE activity_samples SET offload='on'");
        assert.equal(dayOf(f, 1).possiblyUndercounted, true);
        rollupOnlineTime(f.store, f.worker.activity);
        f.store.run('DELETE FROM activity_samples');
        assert.equal(dayOf(f, 1).possiblyUndercounted, true, 'also from the stored row');
    } finally { f.cleanup(); }
});

test('only the viewer scope is returned, and the response holds no address, name or device label', () => {
    const f = integrationFixture();
    try {
        f.store.run("INSERT INTO people(id,name,kind,active,created_at) VALUES('kid2','Kid kid2','child',1,?)", f.now());
        active(f, today(f) - DAY + 36000, 4);
        const all = days(f, ['pilot', 'kid2']);
        assert.deepEqual(all.children.map(c => c.personId), ['pilot', 'kid2']);
        assert.deepEqual(days(f, ['kid2']).children.map(c => c.personId), ['kid2']);
        assert.deepEqual(days(f, []).children, []);
        f.store.run("UPDATE people SET active=0 WHERE id='kid2'");
        assert.deepEqual(days(f, ['pilot', 'kid2']).children.map(c => c.personId), ['pilot']);
        const text = JSON.stringify(all);
        assert.doesNotMatch(text, MAC_PATTERN);
        assert.doesNotMatch(text, /Kid kid2|Explicit|192\.168/);
        assert.deepEqual(Object.keys(all.children[0].days[0]).sort(), ['atLeast', 'coverage', 'coveredMinutes', 'date', 'estimatedOnlineMinutes', 'expectedMinutes', 'possiblyUndercounted', 'source', 'unknownMinutes']);
    } finally { f.cleanup(); }
});

test('reading writes nothing and does not run the purging activity report', (t) => {
    const f = integrationFixture();
    try {
        active(f, today(f) - DAY + 36000, 4);
        f.store.run("INSERT INTO activity_samples(person_id,mac,sampled_at,router_epoch,counter_epoch,offload,tx_bytes,rx_bytes,blocked_packets,delta_state) VALUES('pilot','02:10:20:30:40:99',?,1,1,'off',1,1,0,'baseline')", f.now() - 5);
        const changes = () => f.store.get<{n: number}>('SELECT total_changes() AS n')!.n, before = changes(), run = t.mock.method(f.store, 'run');
        days(f);
        assert.equal(run.mock.callCount(), 0);
        assert.equal(changes(), before);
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
        for (const entry of response.headers.getSetCookie()) { const [key, value] = entry.split(';')[0].split('='); cookies.set(key, value); }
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

test('HTTP: flag absent or false is 404 with no /people field; on, each parent reads their own children only', async () => {
    const f = integrationFixture();
    const port = await freePort(), origin = 'http://localhost:' + port;
    const auth = new Auth(f.store, origin, f.now, {provenance: f.config.provenance, rpName: 'Private integration test'});
    const server = appServer(auth, f.policy, {...f.config, port, origin, host: 'localhost:' + port}, undefined, f.worker.activity);
    server.listen(port, '127.0.0.1');
    await once(server, 'listening');
    try {
        f.store.run("INSERT INTO people(id,name,kind,active,created_at) VALUES('kid2','Kid kid2','child',1,?)", f.now());
        f.store.run("UPDATE accounts SET person_ids=? WHERE id='operator'", '["pilot","kid2"]');
        const operator = await signIn(f, origin, 'operator'), parent = await signIn(f, origin, 'parent');
        const off = await operator('/online-time');
        assert.equal(off.status, 404);
        assert.equal((await off.json()).error.code, 'route_not_found');
        const plain = await (await operator('/people')).json();
        assert.equal('onlineTime' in plain, false);
        f.config.quota = {enabled: false};
        assert.equal((await operator('/online-time')).status, 404);
        f.config.quota = {enabled: true};
        assert.deepEqual(await (await operator('/people')).json(), {...plain, onlineTime: true}, 'the only /people difference');
        const all = await operator('/online-time');
        assert.equal(all.status, 200);
        assert.equal(all.headers.get('cache-control'), 'no-store');
        assert.deepEqual((await all.json()).children.map((c: {personId: string}) => c.personId), ['pilot', 'kid2']);
        const own = await (await parent('/online-time')).text();
        assert.deepEqual(JSON.parse(own).children.map((c: {personId: string}) => c.personId), ['pilot']);
        const anonymous = await fetch(origin + '/online-time');
        assert.equal(anonymous.status, 401);
        await anonymous.json();
    } finally {
        server.close(); server.closeAllConnections(); await once(server, 'close');
        f.cleanup();
    }
});

test('flag off leaves no online_time_days table; prune and read tolerate its absence; the first rollup creates it', () => {
    const f = integrationFixture();
    const has = () => f.store.all("SELECT 1 FROM sqlite_master WHERE name='online_time_days'").length;
    try {
        assert.equal(has(), 0);
        assert.equal(pruneOnlineTime(f.store, f.now()), 0);
        dayOf(f, 1);
        assert.equal(has(), 0);
        rollupOnlineTime(f.store, f.worker.activity);
        assert.equal(has(), 1);
    } finally { f.cleanup(); }
});
