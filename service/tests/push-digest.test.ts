import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { actor, integrationFixture } from './fixtures/integration.ts';
import { NtfyPush, ntfySettings, pushText } from '../src/push-sender.ts';
import { heldKinds, startNotifications, weeklyCounts } from '../src/push-runtime.ts';
import { digestTick, inQuietHours, latestDigestSlot } from '../src/digest.ts';
import type { DigestDeps } from '../src/digest.ts';

const HOSTILE = 'Zed<script>alert(1)</script>Bobby';
const TOKEN = 'tk_secrettoken123456', TOPIC = 'couvre_topic_abc123456789';
interface Seen { url: string; headers: IncomingMessage['headers']; body: string }
async function fakeNtfy(handler: (seen: Seen, n: number, res: ServerResponse) => void = (_s, _n, res) => { res.statusCode = 200; res.end('{}'); }) {
    const seen: Seen[] = [];
    const server: Server = createServer((req, res) => {
        let body = ''; req.on('data', chunk => { body += chunk; });
        req.on('end', () => { seen.push({url: req.url!, headers: req.headers, body}); handler(seen[seen.length - 1], seen.length, res); });
    });
    server.listen(0, '127.0.0.1'); await once(server, 'listening');
    const url = `http://127.0.0.1:${(server.address() as {port: number}).port}`;
    return {seen, url, env: {COUVRE_NTFY_URL: url, COUVRE_NTFY_TOPIC: TOPIC, COUVRE_NTFY_TOKEN: TOKEN}, close: () => { server.closeAllConnections(); server.close(); }};
}
const utc = (...a: [number, number, number, number, number?]) => Date.UTC(a[0], a[1] - 1, a[2], a[3], a[4] ?? 0) / 1000;
const noSleep = async () => undefined;

test('ntfy settings are validated and never echoed', () => {
    assert.deepEqual(ntfySettings({COUVRE_NTFY_URL: 'http://127.0.0.1:2586', COUVRE_NTFY_TOPIC: TOPIC}), {baseUrl: 'http://127.0.0.1:2586', topic: TOPIC, token: null});
    for (const env of [{}, {COUVRE_NTFY_URL: 'ftp://x', COUVRE_NTFY_TOPIC: TOPIC}, {COUVRE_NTFY_URL: 'https://u:p@h/', COUVRE_NTFY_TOPIC: TOPIC}, {COUVRE_NTFY_URL: 'https://h/x', COUVRE_NTFY_TOPIC: TOPIC},
        {COUVRE_NTFY_URL: 'https://h', COUVRE_NTFY_TOPIC: 'a/b'}, {COUVRE_NTFY_URL: 'https://h', COUVRE_NTFY_TOPIC: 'only_nineteen_chars'}, {COUVRE_NTFY_URL: 'https://h', COUVRE_NTFY_TOPIC: TOPIC, COUVRE_NTFY_TOKEN: 'bad token\n'}]) {
        assert.throws(() => ntfySettings(env), error => /^invalid_ntfy_(url|topic|token)$/.test((error as Error).message) && !(error as Error).message.includes(TOPIC));
    }
});

test('a token never travels over plain http to a non-private host', () => {
    const base = {COUVRE_NTFY_TOPIC: TOPIC, COUVRE_NTFY_TOKEN: TOKEN};
    for (const url of ['http://ntfy.example.com', 'http://8.8.8.8:80', 'http://172.32.0.1', 'http://100.128.0.1', 'http://ntfy.lan']) {
        assert.throws(() => ntfySettings({...base, COUVRE_NTFY_URL: url}), /^Error: ntfy_token_requires_https$/);
    }
    for (const url of ['https://ntfy.example.com', 'http://127.0.0.1:2586', 'http://localhost', 'http://10.1.2.3', 'http://172.16.0.9', 'http://192.168.1.5', 'http://100.64.0.1']) {
        assert.equal(ntfySettings({...base, COUVRE_NTFY_URL: url}).token, TOKEN);
    }
    assert.equal(ntfySettings({COUVRE_NTFY_URL: 'http://ntfy.example.com', COUVRE_NTFY_TOPIC: TOPIC}).token, null, 'without a token plain http is allowed');
});

test('payloads are content-free: fixed alert text, digest numbers only', async () => {
    const f = integrationFixture(), ntfy = await fakeNtfy();
    try {
        // Hostile child, account, request-reason and alert-detail text all exist in the database.
        f.store.run('INSERT INTO request_links(id,person_id,token_hash,created_by,created_at) VALUES(?,?,?,?,?)', 'l1', 'pilot', 'h', 'operator', f.now());
        f.store.run("INSERT INTO time_requests(id,link_id,person_id,minutes,reason,state,created_at,expires_at,decided_at) VALUES('r1','l1','pilot',15,?,'approved',?,?,?)", HOSTILE, f.now() - 10, f.now() + 900, f.now() - 5);
        f.store.run("INSERT INTO parent_alerts(person_id,kind,severity,created_at,first_seen,last_seen,count,state,details) VALUES('pilot','enforcement_unhealthy','warning',?,?,?,1,'open',?)", f.now(), f.now(), f.now(), JSON.stringify({note: HOSTILE}));
        const n = startNotifications({...f.config, push: {enabled: true}}, f.store, {env: ntfy.env, options: {sleep: noSleep, log: () => undefined}})!;
        // Enabling starts from the current alert high-water mark: the existing alert is history, not a push.
        await n.tick(); assert.equal(ntfy.seen.length, 0);
        f.store.run("INSERT INTO parent_alerts(person_id,kind,severity,created_at,first_seen,last_seen,count,state,details) VALUES('pilot','possible_bypass','warning',?,?,?,1,'open',?)", f.now(), f.now(), f.now(), JSON.stringify({note: HOSTILE}));
        await n.tick(); await n.tick();
        n.stop();
        assert.equal(ntfy.seen.length, 1, 'one push for the new alert, none repeated');
        const all = JSON.stringify(ntfy.seen[0]);
        for (const forbidden of [HOSTILE, 'Zed', 'Bobby', 'script', 'pilot', 'operator', 'Explicit test', 'possible_bypass', 'enforcement']) assert.ok(!all.includes(forbidden), forbidden);
        assert.equal(ntfy.seen[0].body, 'New alert. Open the app to see it.');
        assert.equal(ntfy.seen[0].url, '/' + TOPIC);
        assert.equal(ntfy.seen[0].headers.authorization, `Bearer ${TOKEN}`);
        assert.equal(ntfy.seen[0].headers.click, 'http://localhost:4273/#home/requests', 'a fixed route: no id, name, kind or count');
        // Digest counts are bare integers drawn from the hostile database.
        const counts = weeklyCounts(f.store, f.now() - 86400, f.now() + 1);
        assert.deepEqual(counts, {requests: 1, grants: 1, pauses: 0});
        await f.observe(); f.pause();
        assert.equal(weeklyCounts(f.store, f.now() - 86400, f.now() + 1).pauses, 1);
        const text = pushText({kind: 'digest', counts: {requests: 3, grants: 2, pauses: 1}});
        assert.equal(text.body, 'Last 7 days: 3 requests, 2 grants, 1 pauses.');
        assert.equal(pushText({kind: 'digest', counts: {requests: -1, grants: NaN, pauses: 1.5}}).body, 'Last 7 days: 0 requests, 0 grants, 0 pauses.');
    } finally { ntfy.close(); f.cleanup(); }
});

test('the Click link is a fixed route: alerts open the pending requests, the digest and test push open the app', async () => {
    const ntfy = await fakeNtfy();
    try {
        const push = new NtfyPush(ntfySettings(ntfy.env), 'http://localhost:4273', {sleep: noSleep, log: () => undefined});
        await push.send({kind: 'alert'}); await push.send({kind: 'digest', counts: {requests: 1, grants: 1, pauses: 1}}); await push.send({kind: 'test'});
        assert.deepEqual(ntfy.seen.map(s => s.headers.click), ['http://localhost:4273/#home/requests', 'http://localhost:4273/', 'http://localhost:4273/']);
    } finally { ntfy.close(); }
});

test('retries: 5xx retried and bounded, 4xx not, success stops, token never logged', async () => {
    const logs: string[] = [];
    const flaky = await fakeNtfy((_s, n, res) => { res.statusCode = n < 3 ? 503 : 200; res.end('boom'); });
    const refused = await fakeNtfy((_s, _n, res) => { res.statusCode = 403; res.end(); });
    const down = await fakeNtfy((_s, _n, res) => { res.statusCode = 500; res.end(); });
    const make = (s: Awaited<ReturnType<typeof fakeNtfy>>) => new NtfyPush(ntfySettings(s.env), 'http://localhost:4273', {sleep: noSleep, log: line => logs.push(String(line))});
    try {
        assert.deepEqual(await make(flaky).send({kind: 'alert'}), {ok: true, attempts: 3, reason: 'sent'});
        assert.deepEqual(await make(refused).send({kind: 'alert'}), {ok: false, attempts: 1, reason: 'http_403'});
        assert.deepEqual(await make(down).send({kind: 'alert'}), {ok: false, attempts: 3, reason: 'http_500'});
        assert.equal(down.seen.length, 3);
        const out = logs.join('');
        assert.match(out, /push_failed http_403 attempts=1/);
        for (const secret of [TOKEN, TOPIC, '127.0.0.1']) assert.ok(!out.includes(secret));
    } finally { flaky.close(); refused.close(); down.close(); }
});

test('a hung endpoint times out and a dead one fails without throwing', async () => {
    const hang = await fakeNtfy(() => undefined), logs: string[] = [];
    try {
        const push = new NtfyPush(ntfySettings(hang.env), 'http://localhost:4273', {timeoutMs: 50, maxAttempts: 2, sleep: noSleep, log: line => logs.push(String(line))});
        assert.deepEqual(await push.send({kind: 'alert'}), {ok: false, attempts: 2, reason: 'timeout'});
        const url = hang.url; hang.close();
        const dead = new NtfyPush(ntfySettings({...hang.env, COUVRE_NTFY_URL: url}), 'http://localhost:4273', {timeoutMs: 200, maxAttempts: 2, sleep: noSleep, log: () => undefined});
        assert.equal((await dead.send({kind: 'alert'})).reason, 'network_error');
    } finally { hang.close(); }
});

test('a failing push never throws out of the notification pass', async () => {
    const f = integrationFixture(), down = await fakeNtfy((_s, _n, res) => { res.statusCode = 500; res.end(); });
    try {
        const n = startNotifications({...f.config, push: {enabled: true}}, f.store, {env: down.env, options: {sleep: noSleep, log: () => undefined}})!;
        f.store.run("INSERT INTO parent_alerts(person_id,kind,severity,created_at,first_seen,last_seen,count,state,details) VALUES('pilot','possible_bypass','warning',?,?,?,1,'open','{}')", f.now(), f.now(), f.now());
        await n.tick(); n.stop();
        assert.equal(down.seen.length, 3);
        assert.ok(f.policy.people(actor), 'policy reads are unaffected');
    } finally { down.close(); f.cleanup(); }
});

test('flags off: no network call, no timer, no table', async () => {
    const f = integrationFixture(), ntfy = await fakeNtfy(), real = globalThis.fetch;
    globalThis.fetch = (() => { throw new Error('network call with push off'); }) as typeof fetch;
    try {
        for (const config of [f.config, {...f.config, push: {enabled: false}}, {...f.config, digest: {enabled: true}}]) assert.equal(startNotifications(config, f.store, {env: ntfy.env}), null);
        assert.equal(f.store.get("SELECT name FROM sqlite_master WHERE name='notify_state'"), undefined);
        assert.equal(ntfy.seen.length, 0);
    } finally { globalThis.fetch = real; ntfy.close(); f.cleanup(); }
});

test('any notification init failure is logged by tag and leaves notifications off', () => {
    const f = integrationFixture(), logs: string[] = [], options = {log: (line: string) => logs.push(line)};
    try {
        assert.equal(startNotifications({...f.config, push: {enabled: true}}, f.store, {env: {}, options}), null);
        assert.equal(startNotifications({...f.config, push: {enabled: true}, digest: {enabled: true}}, f.store, {env: {COUVRE_NTFY_URL: 'http://127.0.0.1:1', COUVRE_NTFY_TOPIC: TOPIC}, options, slot: () => { throw new Error('secret detail 127.0.0.1'); }}), null);
        assert.deepEqual(logs, ['notifications_disabled invalid_ntfy_url\n', 'notifications_init_failed\n']);
    } finally { f.cleanup(); }
});

test('digest wiring: first enable sends nothing, the next slot sends once with digits only', async () => {
    const f = integrationFixture(), ntfy = await fakeNtfy(), slot = utc(2026, 11, 1, 23, 0);
    let clock = utc(2026, 11, 1, 22, 0);
    try {
        const n = startNotifications({...f.config, push: {enabled: true}, digest: {enabled: true}}, f.store, {env: ntfy.env, now: () => clock, options: {sleep: noSleep, log: () => undefined}})!;
        // Hostile rows inside the window: the digest may only count them.
        f.store.run('INSERT INTO request_links(id,person_id,token_hash,created_by,created_at) VALUES(?,?,?,?,?)', 'l1', 'pilot', 'h', 'operator', slot - 500);
        f.store.run("INSERT INTO time_requests(id,link_id,person_id,minutes,reason,state,created_at,expires_at,decided_at) VALUES('r1','l1','pilot',15,?,'approved',?,?,?)", HOSTILE, slot - 400, slot + 900, slot - 300);
        f.store.run("INSERT INTO parent_alerts(person_id,kind,severity,created_at,first_seen,last_seen,count,state,details) VALUES('pilot','possible_bypass','warning',?,?,?,1,'resolved',?)", slot, slot, slot, JSON.stringify({note: HOSTILE}));
        await n.tick(); assert.equal(ntfy.seen.length, 0, 'first enable: no catch-up digest');
        clock = slot; await n.tick(); await n.tick();
        assert.equal(ntfy.seen.length, 1);
        assert.equal(ntfy.seen[0].body, 'Last 7 days: 1 requests, 1 grants, 0 pauses.');
        assert.match(ntfy.seen[0].body, /^Last 7 days: \d+ requests, \d+ grants, \d+ pauses\.$/);
        const wire = JSON.stringify(ntfy.seen[0]);
        for (const forbidden of [HOSTILE, 'Zed', 'Bobby', 'script', 'pilot', 'operator', 'Explicit test']) assert.ok(!wire.includes(forbidden), forbidden);
        clock = slot + 7 * 86400; await n.tick();
        assert.equal(ntfy.seen.length, 2, 'the following Sunday sends one more');
        await n.stop();
    } finally { ntfy.close(); f.cleanup(); }
});

test('push on, digest off: no digest state and no digest ever runs', async () => {
    const f = integrationFixture(), ntfy = await fakeNtfy();
    let slotCalls = 0;
    try {
        const n = startNotifications({...f.config, push: {enabled: true}}, f.store, {env: ntfy.env, now: () => utc(2026, 11, 1, 23, 0), slot: epoch => { slotCalls++; return epoch; }, options: {sleep: noSleep, log: () => undefined}})!;
        await n.tick(); await n.stop();
        assert.equal(slotCalls, 0); assert.equal(ntfy.seen.length, 0);
        assert.equal(f.store.get("SELECT key FROM notify_state WHERE key='digest_slot'"), undefined);
    } finally { ntfy.close(); f.cleanup(); }
});

test('overlapping ticks share one pass and the guard clears afterwards', async () => {
    const f = integrationFixture(), slow = await fakeNtfy((_s, _n, res) => { setTimeout(() => { res.statusCode = 200; res.end(); }, 100); });
    try {
        const n = startNotifications({...f.config, push: {enabled: true}}, f.store, {env: slow.env, options: {sleep: noSleep, log: () => undefined}})!;
        const insert = (kind: string) => f.store.run("INSERT INTO parent_alerts(person_id,kind,severity,created_at,first_seen,last_seen,count,state,details) VALUES('pilot',?,'warning',?,?,?,1,'open','{}')", kind, f.now(), f.now(), f.now());
        insert('possible_bypass'); await Promise.all([n.tick(), n.tick()]);
        assert.equal(slow.seen.length, 1);
        insert('sync_failed'); await n.tick(); await n.stop();
        assert.equal(slow.seen.length, 2, 'not stuck behind a stale guard');
    } finally { slow.close(); f.cleanup(); }
});

test('stop() aborts a send to a hung endpoint and returns promptly, logging no secrets', async () => {
    const f = integrationFixture(), hang = await fakeNtfy(() => undefined), logs: string[] = [];
    try {
        const n = startNotifications({...f.config, push: {enabled: true}}, f.store, {env: hang.env, options: {sleep: noSleep, log: line => logs.push(line)}})!;
        f.store.run("INSERT INTO parent_alerts(person_id,kind,severity,created_at,first_seen,last_seen,count,state,details) VALUES('pilot','possible_bypass','warning',?,?,?,1,'open','{}')", f.now(), f.now(), f.now());
        const pass = n.tick();
        while (hang.seen.length === 0) await new Promise(resolve => setTimeout(resolve, 10));
        const began = Date.now();
        await n.stop(); await pass;
        assert.ok(Date.now() - began < 3000, 'stop returned within the bound');
        assert.equal(hang.seen.length, 1, 'an aborted send is not retried');
        const out = logs.join('');
        assert.match(out, /push_failed aborted attempts=1/);
        for (const secret of [TOKEN, TOPIC, '127.0.0.1']) assert.ok(!out.includes(secret));
    } finally { hang.close(); f.cleanup(); }
});

test('error reporting never throws: throwing logger, null/undefined/non-Error throws, no rejected tick', async () => {
    const f = integrationFixture(), down = await fakeNtfy((_s, _n, res) => { res.statusCode = 500; res.end(); });
    const boom = () => { throw new Error('log boom'); }, rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    try {
        const on = {...f.config, push: {enabled: true}, digest: {enabled: true}};
        assert.equal(startNotifications(on, f.store, {env: {}, options: {log: boom}}), null, 'bad settings with a throwing logger');
        for (const thrown of [null, undefined, 'text', 42]) {
            assert.equal(startNotifications(on, f.store, {env: down.env, options: {log: boom}, slot: () => { throw thrown; }}), null);
        }
        const n = startNotifications(on, f.store, {env: down.env, options: {sleep: noSleep, log: boom}})!;
        f.store.run("INSERT INTO parent_alerts(person_id,kind,severity,created_at,first_seen,last_seen,count,state,details) VALUES('pilot','possible_bypass','warning',?,?,?,1,'open','{}')", f.now(), f.now(), f.now());
        await n.tick(); await n.stop();
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(rejections, []);
    } finally { process.off('unhandledRejection', onRejection); down.close(); f.cleanup(); }
});

test('an async rejecting logger causes no unhandledRejection', async () => {
    const f = integrationFixture(), down = await fakeNtfy((_s, _n, res) => { res.statusCode = 500; res.end(); });
    const boom = async () => { throw new Error('async log boom'); }, rejections: unknown[] = [];
    const onRejection = (reason: unknown) => rejections.push(reason);
    process.on('unhandledRejection', onRejection);
    try {
        const on = {...f.config, push: {enabled: true}};
        assert.equal(startNotifications(on, f.store, {env: {}, options: {log: boom}}), null);
        const n = startNotifications(on, f.store, {env: down.env, options: {sleep: noSleep, log: boom}})!;
        f.store.run("INSERT INTO parent_alerts(person_id,kind,severity,created_at,first_seen,last_seen,count,state,details) VALUES('pilot','possible_bypass','warning',?,?,?,1,'open','{}')", f.now(), f.now(), f.now());
        await n.tick(); await n.stop();
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.deepEqual(rejections, []);
        const direct = new NtfyPush(ntfySettings(down.env), 'http://localhost:4273', {sleep: noSleep, log: boom});
        assert.equal((await direct.send({kind: 'alert'})).ok, false);
        await new Promise(resolve => setTimeout(resolve, 20));
        assert.deepEqual(rejections, []);
    } finally { process.off('unhandledRejection', onRejection); down.close(); f.cleanup(); }
});

test('digest_deferred is logged once per slot', async () => {
    const h = digestHarness(utc(2026, 11, 1, 22, 0)), deferralLogged = {slot: 0};
    h.deps.deferralLogged = deferralLogged;
    h.set(utc(2026, 11, 2, 3, 0)); await digestTick(h.deps);
    h.set(utc(2026, 11, 2, 5, 0)); await digestTick(h.deps);
    assert.equal(h.logs.filter(l => /digest_deferred/.test(l)).length, 1);
});

/** Independent oracle: every Sunday 18:00 New York wall time, found by trying both UTC offsets and checking the zone's own clock. */
const wall = new Intl.DateTimeFormat('en-US', {timeZone: 'America/New_York', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23'});
function oracle(t: number): number {
    let best = -Infinity;
    for (let day = -9; day <= 1; day++) {
        const d = new Date((Math.floor(t / 86400) + day) * 86400000);
        for (const offsetHours of [4, 5]) {
            const candidate = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), 18 + offsetHours) / 1000;
            const parts = Object.fromEntries(wall.formatToParts(new Date(candidate * 1000)).map(p => [p.type, p.value]));
            if (parts.weekday === 'Sun' && parts.hour === '18' && parts.minute === '00' && candidate <= t && candidate > best) best = candidate;
        }
    }
    return best;
}
test('latestDigestSlot is the most recent Sunday 18:00 ET across DST weeks (2026 and 2027), every 15 minutes', () => {
    const firstSunday = (year: number, month: number, nth: number) => { const d = new Date(Date.UTC(year, month, 1)); return 1 + ((7 - d.getUTCDay()) % 7) + 7 * (nth - 1); };
    for (const year of [2026, 2027]) {
        for (const [month, nth] of [[2, 2], [10, 1]] as const) { // second Sunday of March, first Sunday of November
            const start = Date.UTC(year, month, firstSunday(year, month, nth)) / 1000 - 86400;
            for (let t = start; t < start + 12 * 86400; t += 900) assert.equal(latestDigestSlot(t), oracle(t), new Date(t * 1000).toISOString());
        }
    }
    assert.equal(latestDigestSlot(utc(2026, 3, 9, 4, 30)), utc(2026, 3, 8, 22, 0));
    assert.equal(latestDigestSlot(utc(2026, 3, 15, 4, 30)), utc(2026, 3, 8, 22, 0));
});

// 21:00 New York as a UTC instant: the evenings before and of each DST change (2026-11-01 back, 2027-03-14 forward).
const QUIET_STARTS = [utc(2026, 11, 1, 1, 0), utc(2026, 11, 2, 2, 0), utc(2027, 3, 14, 2, 0), utc(2027, 3, 15, 1, 0)];

test('quiet hours: 21:00 to 07:00 New York, across DST', () => {
    // EDT (UTC-4): 20:59:59 open, 21:00 quiet, 06:59:59 quiet, 07:00 open.
    assert.equal(inQuietHours(utc(2026, 10, 29, 0, 59) + 59), false);
    assert.equal(inQuietHours(utc(2026, 10, 29, 1, 0)), true);
    assert.equal(inQuietHours(utc(2026, 10, 29, 10, 59) + 59), true);
    assert.equal(inQuietHours(utc(2026, 10, 29, 11, 0)), false);
    // EST (UTC-5) after the fall-back.
    assert.equal(inQuietHours(utc(2026, 11, 2, 1, 59) + 59), false);
    assert.equal(inQuietHours(utc(2026, 11, 2, 2, 0)), true);
    assert.equal(inQuietHours(utc(2026, 11, 2, 11, 59) + 59), true);
    assert.equal(inQuietHours(utc(2026, 11, 2, 12, 0)), false);
});

test('digest slot is Sunday 18:00 New York on both DST change Sundays', () => {
    // Fall back 2026-11-01: that Sunday 18:00 is EST = 23:00Z; the Sunday before is EDT = 22:00Z.
    assert.equal(latestDigestSlot(utc(2026, 11, 1, 23, 0)), utc(2026, 11, 1, 23, 0));
    assert.equal(latestDigestSlot(utc(2026, 11, 1, 22, 59) + 59), utc(2026, 10, 25, 22, 0));
    assert.equal(latestDigestSlot(utc(2026, 11, 7, 12, 0)), utc(2026, 11, 1, 23, 0));
    // Spring forward 2026-03-08: 18:00 EDT = 22:00Z; the Sunday before is EST = 23:00Z.
    assert.equal(latestDigestSlot(utc(2026, 3, 8, 22, 0)), utc(2026, 3, 8, 22, 0));
    assert.equal(latestDigestSlot(utc(2026, 3, 8, 21, 59) + 59), utc(2026, 3, 1, 23, 0));
    // Ordinary EDT Sunday.
    assert.equal(latestDigestSlot(utc(2026, 10, 25, 22, 0)), utc(2026, 10, 25, 22, 0));
});

function digestHarness(start: number) {
    let clock = start, stored = latestDigestSlot(start), fail = false;
    const sent: unknown[] = [], logs: string[] = [], windows: [number, number][] = [];
    const deps: DigestDeps = {now: () => clock, log: line => logs.push(String(line)), state: {read: () => stored, write: v => { stored = v; }},
        counts: (from, to) => { windows.push([from, to]); return {requests: 4, grants: 2, pauses: 1}; },
        send: async message => { sent.push(message); return fail ? {ok: false, attempts: 3, reason: 'http_500'} : {ok: true, attempts: 1, reason: 'sent'}; }};
    return {deps, sent, logs, windows, set: (t: number) => { clock = t; }, failing: (v: boolean) => { fail = v; }, stored: () => stored};
}

test('digest sends once at Sunday 18:00, not before, not twice', async () => {
    const h = digestHarness(utc(2026, 11, 1, 22, 0));
    assert.equal(await digestTick(h.deps), 'not_due'); // the previous Sunday's slot is already recorded
    h.set(utc(2026, 11, 1, 23, 0)); assert.equal(await digestTick(h.deps), 'sent');
    assert.equal(h.sent.length, 1);
    assert.deepEqual(h.windows[0], [utc(2026, 10, 25, 22, 0), utc(2026, 11, 1, 23, 0)], 'window starts at the previous slot (a 169-hour week)');
    h.set(utc(2026, 11, 1, 23, 30)); assert.equal(await digestTick(h.deps), 'not_due');
    assert.equal(h.sent.length, 1);
});

test('a digest due in quiet hours is deferred to 07:00, not dropped', async () => {
    const h = digestHarness(utc(2026, 11, 1, 22, 0));
    h.set(utc(2026, 11, 2, 3, 0)); // Sunday 22:00 EST: service was down at 18:00
    assert.equal(await digestTick(h.deps), 'deferred');
    h.set(utc(2026, 11, 2, 11, 59)); assert.equal(await digestTick(h.deps), 'deferred'); // 06:59
    assert.equal(h.sent.length, 0); assert.match(h.logs.join(''), /digest_deferred/);
    h.set(utc(2026, 11, 2, 12, 0)); assert.equal(await digestTick(h.deps), 'sent'); // Monday 07:00
    assert.equal(h.sent.length, 1);
    assert.equal(h.stored(), utc(2026, 11, 1, 23, 0));
});

test('a failed digest send is retried until it lands, and weeks missed collapse to one', async () => {
    const h = digestHarness(utc(2026, 11, 1, 22, 0));
    h.failing(true); h.set(utc(2026, 11, 1, 23, 5));
    assert.equal(await digestTick(h.deps), 'failed'); assert.equal(h.stored() < utc(2026, 11, 1, 23, 0), true);
    h.failing(false); h.set(utc(2026, 11, 1, 23, 20));
    assert.equal(await digestTick(h.deps), 'sent');
    h.set(utc(2026, 11, 23, 15, 0)); // three Sundays later
    assert.equal(await digestTick(h.deps), 'sent'); assert.equal(h.sent.length, 3, 'one failed attempt, then two landed: one per slot, three missed weeks collapsed');
});

// ---- Alert quiet hours (D3): low-urgency kinds are held until 07:00 New York; every other kind pushes at any hour. ----
const NIGHT = utc(2026, 11, 3, 4, 0), MORNING = utc(2026, 11, 3, 12, 0); // 23:00 and 07:00 EST
const alertRow = (f: ReturnType<typeof integrationFixture>, kind: string, state = 'open', details = '{}', severity = 'info', person = 'pilot') => f.store.run("INSERT INTO parent_alerts(person_id,kind,severity,created_at,first_seen,last_seen,count,state,details) VALUES(?,?,?,?,?,?,1,?,?)", person, kind, severity, f.now(), f.now(), f.now(), state, details);
const mark = (f: ReturnType<typeof integrationFixture>, key: string) => f.store.get<{value: number}>('SELECT value FROM notify_state WHERE key=?', key)?.value;
async function quiet(start: number, run: (h: {f: ReturnType<typeof integrationFixture>; ntfy: Awaited<ReturnType<typeof fakeNtfy>>; logs: string[]; set(t: number): void; boot(requestsAtNight?: boolean): ReturnType<typeof startNotifications> & {}}) => Promise<void>, handler?: Parameters<typeof fakeNtfy>[0]) {
    const f = integrationFixture(), ntfy = await fakeNtfy(handler), logs: string[] = [];
    let clock = start;
    const boot = (requestsAtNight?: boolean) => startNotifications({...f.config, push: {enabled: true, ...(requestsAtNight === undefined ? {} : {requestsAtNight})}}, f.store, {env: ntfy.env, now: () => clock, options: {sleep: noSleep, log: l => logs.push(String(l))}})!;
    try { await run({f, ntfy, logs, set: t => { clock = t; }, boot}); } finally { ntfy.close(); f.cleanup(); }
}

test('quiet hours: a held kind at 23:00 gives no push, an urgent kind in the same pass gives one', async () => {
    await quiet(NIGHT, async ({f, ntfy, logs, boot}) => {
        const n = boot(); await n.tick();
        alertRow(f, 'time_request_pending'); await n.tick();
        assert.equal(ntfy.seen.length, 0);
        assert.equal(logs.filter(l => l === 'push_alert_held quiet_hours\n').length, 1);
        await n.tick(); assert.equal(logs.filter(l => /push_alert_held/.test(l)).length, 1, 'logged once per held top');
        alertRow(f, 'possible_bypass'); await n.tick();
        assert.equal(ntfy.seen.length, 1); await n.stop();
    });
});
test('at 07:00 a held alert pushes exactly once; a repeat pass sends nothing', async () => {
    await quiet(NIGHT, async ({f, ntfy, set, boot}) => {
        const n = boot(); await n.tick();
        alertRow(f, 'repeated_blocked_attempts'); await n.tick(); assert.equal(ntfy.seen.length, 0);
        set(MORNING - 1); await n.tick(); assert.equal(ntfy.seen.length, 0, '06:59:59 is still quiet');
        set(MORNING); await n.tick(); await n.tick();
        assert.equal(ntfy.seen.length, 1); await n.stop();
    });
});
test('an alert resolved or acknowledged overnight is not pushed at 07:00', async () => {
    await quiet(NIGHT, async ({f, ntfy, set, boot}) => {
        const n = boot(); await n.tick();
        alertRow(f, 'time_request_pending'); alertRow(f, 'repeated_blocked_attempts'); await n.tick();
        f.store.run("UPDATE parent_alerts SET state='resolved' WHERE kind='time_request_pending'");
        f.store.run("UPDATE parent_alerts SET state='acknowledged' WHERE kind='repeated_blocked_attempts'");
        set(MORNING); await n.tick();
        assert.equal(ntfy.seen.length, 0); await n.stop();
    });
});
test('restart mid-quiet-hours: the held alert is kept and sent once after 07:00; the urgent mark does not pass it', async () => {
    await quiet(NIGHT, async ({f, ntfy, set, boot}) => {
        const first = boot(); await first.tick();
        alertRow(f, 'time_request_pending'); await first.tick(); await first.stop();
        const urgentBefore = mark(f, 'alert_push_id');
        const second = boot(); await second.tick();
        assert.equal(ntfy.seen.length, 0); assert.equal(mark(f, 'alert_push_id'), urgentBefore);
        set(MORNING); await second.tick(); await second.tick();
        assert.equal(ntfy.seen.length, 1); await second.stop();
        const third = boot(); await third.tick(); assert.equal(ntfy.seen.length, 1, 'no duplicate after another restart'); await third.stop();
    });
});
test('mixed: a lower-id held alert and a higher-id urgent one push once at night; the held one follows at 07:00 without re-sending the urgent one', async () => {
    await quiet(NIGHT, async ({f, ntfy, set, boot}) => {
        const n = boot(); await n.tick();
        alertRow(f, 'time_request_pending'); alertRow(f, 'new_device'); await n.tick(); await n.tick();
        assert.equal(ntfy.seen.length, 1);
        set(MORNING); await n.tick(); await n.tick();
        assert.equal(ntfy.seen.length, 2, 'held alert sent at 07:00, urgent not repeated'); await n.stop();
    });
});
test('a held and an urgent alert pending together at 07:00 send one push', async () => {
    await quiet(NIGHT, async ({f, ntfy, set, boot}) => {
        const n = boot(); await n.tick();
        alertRow(f, 'time_request_pending'); await n.tick();
        set(MORNING); alertRow(f, 'sync_failed'); await n.tick(); await n.tick();
        assert.equal(ntfy.seen.length, 1); await n.stop();
    });
});
test('quiet hours release at 07:00 local across both DST changes', async () => {
    for (const [night, release] of [[utc(2026, 11, 1, 3, 0), utc(2026, 11, 1, 12, 0)], [utc(2027, 3, 14, 3, 0), utc(2027, 3, 14, 11, 0)]]) {
        await quiet(night, async ({f, ntfy, set, boot}) => {
            const n = boot(); await n.tick();
            alertRow(f, 'time_request_pending'); await n.tick();
            set(release - 1); await n.tick(); assert.equal(ntfy.seen.length, 0, `still held at ${release - 1}`);
            set(release); await n.tick(); assert.equal(ntfy.seen.length, 1, `released at ${release}`); await n.stop();
        });
    }
});
test('a failed send moves neither watermark and the next pass retries', async () => {
    let failing = true;
    await quiet(MORNING, async ({f, ntfy, boot}) => {
        const n = boot(); await n.tick();
        const urgent = mark(f, 'alert_push_id'), held = mark(f, 'alert_request_push_id');
        alertRow(f, 'new_device'); alertRow(f, 'time_request_pending');
        await n.tick(); assert.equal(mark(f, 'alert_push_id'), urgent); assert.equal(mark(f, 'alert_request_push_id'), held);
        failing = false; const before = ntfy.seen.length; await n.tick();
        assert.equal(ntfy.seen.length, before + 1);
        assert.ok(mark(f, 'alert_push_id')! > urgent!); assert.ok(mark(f, 'alert_request_push_id')! > held!);
        await n.stop();
    }, (_s, _n, res) => { res.statusCode = failing ? 500 : 200; res.end('{}'); });
});
test('upgrade seeding: the held mark starts at the urgent mark, with no backlog replay and newer held alerts still held', async () => {
    await quiet(NIGHT, async ({f, ntfy, set, boot}) => {
        alertRow(f, 'time_request_pending'); alertRow(f, 'new_device');
        const top = f.store.get<{m: number}>('SELECT MAX(id) m FROM parent_alerts')!.m;
        f.store.run('CREATE TABLE IF NOT EXISTS notify_state (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT');
        f.store.run("INSERT INTO notify_state(key,value) VALUES('alert_push_id',?)", top);
        alertRow(f, 'repeated_blocked_attempts');
        const n = boot(); await n.tick();
        assert.equal(mark(f, 'alert_held_push_id'), top); assert.equal(mark(f, 'alert_request_push_id'), top);
        assert.equal(ntfy.seen.length, 0, 'old backlog not replayed, newer held alert held');
        set(MORNING); await n.tick(); assert.equal(ntfy.seen.length, 1); await n.stop();
    });
});
test('fresh enable seeds both marks from the newest alert', async () => {
    await quiet(MORNING, async ({f, ntfy, boot}) => {
        alertRow(f, 'time_request_pending'); alertRow(f, 'new_device');
        const n = boot(); await n.tick();
        const top = f.store.get<{m: number}>('SELECT MAX(id) m FROM parent_alerts')!.m;
        assert.equal(mark(f, 'alert_push_id'), top); assert.equal(mark(f, 'alert_held_push_id'), top); assert.equal(mark(f, 'alert_request_push_id'), top);
        assert.equal(ntfy.seen.length, 0); await n.stop();
    });
});
test('held pushes stay content-free and logs carry fixed tags only', async () => {
    await quiet(NIGHT, async ({f, ntfy, logs, set, boot}) => {
        const n = boot(); await n.tick();
        alertRow(f, 'time_request_pending', 'open', JSON.stringify({note: HOSTILE})); await n.tick();
        set(MORNING); await n.tick(); await n.stop();
        assert.equal(ntfy.seen.length, 1);
        assert.equal(ntfy.seen[0].body, 'New alert. Open the app to see it.');
        const all = JSON.stringify(ntfy.seen[0].body) + logs.join('');
        for (const forbidden of [HOSTILE, 'Zed', 'script', 'pilot', 'time_request_pending', TOPIC, TOKEN]) assert.ok(!all.includes(forbidden), forbidden);
        for (const l of logs) assert.match(l, /^[a-z_ ]+\n$/);
    });
});

test('filter_drift stays urgent for both causes (info and warning rows both push at night, nothing is held for 07:00)', async () => {
    await quiet(NIGHT, async ({f, ntfy, set, boot}) => {
        const n = boot(); await n.tick();
        alertRow(f, 'filter_drift', 'open', '{"cause":"unreachable"}', 'info'); await n.tick();
        assert.equal(ntfy.seen.length, 1, 'unreachable (info) pushes at night');
        alertRow(f, 'filter_drift', 'open', '{"cause":"changed"}', 'warning', 'kid2'); await n.tick();
        assert.equal(ntfy.seen.length, 2, 'changed (warning) pushes at once');
        set(MORNING); await n.tick();
        assert.equal(ntfy.seen.length, 2, 'nothing is left to release at 07:00'); await n.stop();
    });
});

test('held-path failure isolation: a throwing held query or quiet-hours check never blocks an urgent push', async () => {
    await quiet(NIGHT, async ({f, ntfy, logs}) => {
        // Only the held-kind query throws (the urgent one is `AND NOT kind IN`, the held one `AND kind IN`).
        const store = new Proxy(f.store, {get: (target, key) => {
            const value = Reflect.get(target, key, target);
            if (key !== 'get') return typeof value === 'function' ? value.bind(target) : value;
            return (sql: string, ...args: unknown[]) => {
                if (/AND kind IN/.test(sql)) throw new Error('held query failed');
                return (value as (...a: unknown[]) => unknown).call(target, sql, ...args);
            };
        }});
        const n = startNotifications({...f.config, push: {enabled: true}}, store as typeof f.store, {env: ntfy.env, now: () => NIGHT, options: {sleep: noSleep, log: l => logs.push(String(l))}})!;
        await n.tick();
        alertRow(f, 'possible_bypass'); await n.tick();
        assert.equal(ntfy.seen.length, 1, 'the urgent alert pushes although the held side fails');
        assert.ok(logs.includes('push_held_pass_failed\n'), 'the failure is logged as a fixed tag');
        assert.ok(logs.every(l => /^[a-z_ 0-9]+\n$/.test(l)), 'tags only, no error text');
        await n.stop();
    });
});

test('quiet hours start at exactly 21:00 New York, including the evenings around both DST changes', () => {
    for (const start of QUIET_STARTS) {
        assert.equal(inQuietHours(start - 1), false, `just before ${start}`);
        assert.equal(inQuietHours(start), true, `exactly at ${start}`);
        assert.equal(inQuietHours(start + 1), true, `just after ${start}`);
    }
});
test('a held alert pushes just before 21:00 and is held at and just after 21:00', async () => {
    for (const start of QUIET_STARTS) {
        await quiet(start - 1, async ({f, ntfy, set, boot}) => {
            const n = boot(); await n.tick();
            alertRow(f, 'time_request_pending'); await n.tick();
            assert.equal(ntfy.seen.length, 1, `pushed just before ${start}`);
            const pushed = mark(f, 'alert_held_push_id');
            set(start); alertRow(f, 'repeated_blocked_attempts'); await n.tick();
            assert.equal(ntfy.seen.length, 1, `held exactly at ${start}`);
            set(start + 1); await n.tick();
            assert.equal(ntfy.seen.length, 1, `held just after ${start}`);
            assert.equal(mark(f, 'alert_held_push_id'), pushed, 'the held alert stays pending'); await n.stop();
        });
    }
});

/** Leaves a held alert from overnight and a new urgent one, then runs the 07:00 pass with the held mark unwritable: the push is sent and only the urgent mark is stored. */
async function failBetweenMarks({f, ntfy, logs, boot}: Parameters<Parameters<typeof quiet>[1]>[0]) {
    const night = boot(); await night.tick();
    alertRow(f, 'time_request_pending'); await night.tick(); await night.stop();
    const heldBefore = mark(f, 'alert_request_push_id');
    alertRow(f, 'new_device');
    const urgentId = f.store.get<{m: number}>('SELECT MAX(id) m FROM parent_alerts')!.m;
    const store = new Proxy(f.store, {get: (target, key) => {
        const value = Reflect.get(target, key, target);
        if (key !== 'run') return typeof value === 'function' ? value.bind(target) : value;
        return (sql: string, ...args: unknown[]) => {
            if (args[0] === 'alert_request_push_id') throw new Error('stopped between the marks');
            return (value as (...a: unknown[]) => unknown).call(target, sql, ...args);
        };
    }});
    const failing = startNotifications({...f.config, push: {enabled: true}}, store as typeof f.store, {env: ntfy.env, now: () => MORNING, options: {sleep: noSleep, log: l => logs.push(String(l))}})!;
    await failing.tick();
    assert.equal(ntfy.seen.length, 1);
    assert.ok(logs.includes('push_alert_pass_failed\n'));
    assert.equal(mark(f, 'alert_push_id'), urgentId);
    assert.equal(mark(f, 'alert_request_push_id'), heldBefore);
    return {failing, urgentId};
}
// Intended at-least-once behaviour: a sent mark that was not saved before a restart cannot be known, so that held alert is pushed once more.
test('a failure between the two marks loses no held alert: after a restart it is pushed exactly once more (intended duplicate)', async () => {
    await quiet(NIGHT, async h => {
        const {failing, urgentId} = await failBetweenMarks(h); await failing.stop();
        const heldId = h.f.store.get<{id: number}>("SELECT id FROM parent_alerts WHERE kind='time_request_pending'")!.id;
        h.set(MORNING); const n = h.boot(); await n.tick(); await n.tick();
        assert.equal(h.ntfy.seen.length, 2, 'the held alert, whose mark was not stored, is pushed again, once');
        assert.equal(mark(h.f, 'alert_push_id'), urgentId);
        assert.equal(mark(h.f, 'alert_request_push_id'), heldId); await n.stop();
    });
});
test('a failure between the two marks does not repeat the urgent alert after a restart', async () => {
    await quiet(NIGHT, async h => {
        const {failing} = await failBetweenMarks(h); await failing.stop();
        h.f.store.run("UPDATE parent_alerts SET state='resolved' WHERE kind='time_request_pending'");
        h.set(MORNING); const n = h.boot(); await n.tick();
        assert.equal(h.ntfy.seen.length, 1, 'with the held alert resolved, nothing is left to send'); await n.stop();
    });
});
test('a held mark that stays unwritable does not push again on every pass', async () => {
    await quiet(NIGHT, async h => {
        const {failing} = await failBetweenMarks(h);
        try { await failing.tick(); await failing.tick(); assert.equal(h.ntfy.seen.length, 1); } finally { await failing.stop(); }
    });
});
test('with the held mark unwritable, a newer held alert still pushes once, a failed send is retried, and the mark is saved once writes work', async () => {
    let refuse = false;
    await quiet(MORNING, async h => {
        let writable = false;
        const store = new Proxy(h.f.store, {get: (target, key) => {
            const value = Reflect.get(target, key, target);
            if (key !== 'run') return typeof value === 'function' ? value.bind(target) : value;
            return (sql: string, ...args: unknown[]) => {
                if (!writable && (args[0] === 'alert_held_push_id' || args[0] === 'alert_request_push_id')) throw new Error('secret disk detail');
                return (value as (...a: unknown[]) => unknown).call(target, sql, ...args);
            };
        }}) as typeof h.f.store;
        const first = h.boot(); await first.tick(); await first.stop(); // seeds the marks while the store works
        const before = mark(h.f, 'alert_request_push_id'), heldBefore = mark(h.f, 'alert_held_push_id');
        const n = startNotifications({...h.f.config, push: {enabled: true}}, store, {env: h.ntfy.env, now: () => MORNING, options: {sleep: noSleep, log: l => h.logs.push(String(l))}})!;
        const newest = () => h.f.store.get<{m: number}>('SELECT MAX(id) m FROM parent_alerts')!.m;
        try {
            alertRow(h.f, 'time_request_pending'); await n.tick(); await n.tick();
            assert.equal(h.ntfy.seen.length, 1);
            const requestId = newest();
            assert.equal(mark(h.f, 'alert_request_push_id'), before, 'nothing claims the mark was saved');
            assert.ok(h.logs.includes('push_held_mark_unsaved\n'));
            refuse = true;
            alertRow(h.f, 'repeated_blocked_attempts'); await n.tick();
            const failed = h.ntfy.seen.length;
            assert.ok(failed > 1, 'the newer held alert is attempted');
            refuse = false; await n.tick();
            assert.equal(h.ntfy.seen.length, failed + 1, 'a failed send is not remembered as sent');
            await n.tick();
            assert.equal(h.ntfy.seen.length, failed + 1);
            assert.equal(mark(h.f, 'alert_held_push_id'), heldBefore);
            writable = true; await n.tick();
            assert.equal(mark(h.f, 'alert_request_push_id'), requestId);
            assert.equal(mark(h.f, 'alert_held_push_id'), newest(), 'saved without another push');
            assert.equal(h.ntfy.seen.length, failed + 1);
            assert.ok(!h.logs.join('').includes('secret'));
        } finally { await n.stop(); }
    }, (_s, _n, res) => { res.statusCode = refuse ? 500 : 200; res.end('{}'); });
});

// ---- push.requestsAtNight (owner decision RD1): extra-time requests push at any hour, for the whole installation. ----
test('requestsAtNight: a request pushes once during quiet hours, the other held kind still waits for 07:00', async () => {
    await quiet(NIGHT, async ({f, ntfy, set, logs, boot}) => {
        const n = boot(true); await n.tick();
        alertRow(f, 'repeated_blocked_attempts'); await n.tick(); assert.equal(ntfy.seen.length, 0);
        alertRow(f, 'time_request_pending', 'open', JSON.stringify({note: HOSTILE})); await n.tick(); await n.tick();
        assert.equal(ntfy.seen.length, 1, 'only the request is pushed, once');
        assert.equal(ntfy.seen[0].body, 'New alert. Open the app to see it.');
        for (const text of [JSON.stringify(ntfy.seen[0]), logs.join('')]) for (const forbidden of [HOSTILE, 'Zed', 'pilot', 'time_request']) assert.ok(!text.includes(forbidden), forbidden);
        set(MORNING); await n.tick(); await n.tick();
        assert.equal(ntfy.seen.length, 2, 'the held kind with the lower id was not lost'); await n.stop();
    });
});
test('requestsAtNight: absent and false hold the request like before', async () => {
    for (const option of [undefined, false]) await quiet(NIGHT, async ({f, ntfy, set, boot}) => {
        const n = boot(option); await n.tick();
        alertRow(f, 'time_request_pending'); await n.tick(); assert.equal(ntfy.seen.length, 0);
        set(MORNING); await n.tick(); assert.equal(ntfy.seen.length, 1); await n.stop();
    });
});
test('turning requestsAtNight on across a restart sends the waiting request once, even below newer urgent alerts', async () => {
    await quiet(NIGHT, async ({f, ntfy, set, boot}) => {
        const off = boot(false); await off.tick();
        alertRow(f, 'time_request_pending'); alertRow(f, 'repeated_blocked_attempts'); alertRow(f, 'new_device'); await off.tick(); await off.stop();
        assert.equal(ntfy.seen.length, 1, 'the urgent alert');
        const on = boot(true); await on.tick(); await on.tick();
        assert.equal(ntfy.seen.length, 2, 'the request held so far, once');
        set(MORNING); await on.tick(); await on.tick();
        assert.equal(ntfy.seen.length, 3, 'the other held kind at 07:00'); await on.stop();
    });
});
test('turning requestsAtNight off across a restart neither repeats a pushed request nor loses the next one', async () => {
    await quiet(NIGHT, async ({f, ntfy, set, boot}) => {
        const on = boot(true); await on.tick();
        alertRow(f, 'repeated_blocked_attempts'); alertRow(f, 'time_request_pending'); await on.tick(); await on.stop();
        assert.equal(ntfy.seen.length, 1);
        const off = boot(false); await off.tick(); assert.equal(ntfy.seen.length, 1, 'not repeated at night');
        alertRow(f, 'time_request_pending', 'open', '{}', 'info', 'kid2'); await off.tick(); assert.equal(ntfy.seen.length, 1, 'held again');
        set(MORNING); await off.tick(); await off.tick();
        assert.equal(ntfy.seen.length, 2, 'one push for both alerts still waiting'); await off.stop();
        const again = boot(true); await again.tick(); assert.equal(ntfy.seen.length, 2, 'nothing repeats when it is turned on again'); await again.stop();
    });
});
test('a daytime push is not repeated when requestsAtNight changes afterwards, in either direction', async () => {
    for (const first of [true, false]) await quiet(MORNING, async ({f, ntfy, set, boot}) => {
        const before = boot(first); await before.tick();
        alertRow(f, 'new_device'); alertRow(f, 'time_request_pending'); await before.tick(); await before.stop();
        assert.equal(ntfy.seen.length, 1);
        set(NIGHT + 86400); const after = boot(!first); await after.tick();
        set(MORNING + 86400); await after.tick();
        assert.equal(ntfy.seen.length, 1, `first ${first}`); await after.stop();
    });
});
test('upgrade with requestsAtNight on: requests already pushed under the shared held mark do not repeat, a waiting one is sent', async () => {
    await quiet(NIGHT, async ({f, ntfy, boot}) => {
        alertRow(f, 'time_request_pending');
        const pushed = f.store.get<{m: number}>('SELECT MAX(id) m FROM parent_alerts')!.m;
        f.store.run('CREATE TABLE IF NOT EXISTS notify_state (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT');
        for (const [key, value] of [['alert_push_id', 0], ['alert_held_push_id', pushed]] as const) f.store.run('INSERT INTO notify_state(key,value) VALUES(?,?)', key, value);
        const n = boot(true); await n.tick(); assert.equal(ntfy.seen.length, 0, 'no replay');
        assert.equal(mark(f, 'alert_request_push_id'), pushed);
        alertRow(f, 'time_request_pending', 'open', '{}', 'info', 'kid2'); await n.tick(); assert.equal(ntfy.seen.length, 1); await n.stop();
    });
});
test('heldKinds names the kinds the running options really hold', () => {
    assert.deepEqual(heldKinds(), ['time_request_pending', 'repeated_blocked_attempts']);
    assert.deepEqual(heldKinds({requestsAtNight: false}), ['time_request_pending', 'repeated_blocked_attempts']);
    assert.deepEqual(heldKinds({requestsAtNight: true}), ['repeated_blocked_attempts']);
});

// Last send outcome: integer epochs in notify_state, read by the settings route. Never reason text.
const OUTCOMES = ['last_alert_sent_at', 'last_alert_failed_at', 'last_digest_sent_at', 'last_digest_failed_at'] as const;
const outcomes = (f: ReturnType<typeof integrationFixture>) => OUTCOMES.map(key => mark(f, key));
async function outcomeWorld(run: (h: {f: ReturnType<typeof integrationFixture>; ntfy: Awaited<ReturnType<typeof fakeNtfy>>; logs: string[]; status: {value: number}; clock: {value: number}; boot(store?: ReturnType<typeof integrationFixture>['store']): NonNullable<ReturnType<typeof startNotifications>>}) => Promise<void>) {
    const status = {value: 200}, clock = {value: utc(2026, 11, 1, 22, 0)}, logs: string[] = [];
    const f = integrationFixture(), ntfy = await fakeNtfy((_s, _n, res) => { res.statusCode = status.value; res.end(); });
    const boot = (store = f.store) => startNotifications({...f.config, push: {enabled: true}, digest: {enabled: true}}, store, {env: ntfy.env, now: () => clock.value, options: {sleep: noSleep, log: l => logs.push(String(l))}})!;
    try { await run({f, ntfy, logs, status, clock, boot}); } finally { ntfy.close(); f.cleanup(); }
}
const SLOT = utc(2026, 11, 1, 23, 0);

test('outcomes: nothing is recorded when nothing was sent', async () => {
    await outcomeWorld(async h => {
        const n = h.boot(); await n.tick(); await n.stop();
        assert.deepEqual(outcomes(h.f), [undefined, undefined, undefined, undefined]);
    });
});

test('outcomes: an alert failure and a later success are both recorded with their own time', async () => {
    await outcomeWorld(async h => {
        const n = h.boot(); alertRow(h.f, 'new_device');
        h.status.value = 500; await n.tick();
        const first = h.clock.value;
        assert.deepEqual(outcomes(h.f), [undefined, first, undefined, undefined]);
        h.status.value = 200; h.clock.value = first + 60; await n.tick(); await n.stop();
        assert.deepEqual(outcomes(h.f), [first + 60, first, undefined, undefined]);
    });
});

test('outcomes: a digest failure and a later success are recorded', async () => {
    await outcomeWorld(async h => {
        const n = h.boot(); await n.tick();
        h.status.value = 403; h.clock.value = SLOT; await n.tick();
        assert.deepEqual(outcomes(h.f), [undefined, undefined, undefined, SLOT]);
        h.status.value = 200; h.clock.value = SLOT + 60; await n.tick(); await n.stop();
        assert.deepEqual(outcomes(h.f), [undefined, undefined, SLOT + 60, SLOT]);
    });
});

test('outcomes: a send aborted by shutdown is not recorded as a failure', async () => {
    const f = integrationFixture(), hang = await fakeNtfy(() => undefined);
    try {
        const n = startNotifications({...f.config, push: {enabled: true}}, f.store, {env: hang.env, options: {sleep: noSleep, log: () => undefined}})!;
        alertRow(f, 'new_device');
        const pass = n.tick();
        while (hang.seen.length === 0) await new Promise(resolve => setTimeout(resolve, 10));
        await n.stop(); await pass;
        assert.deepEqual(outcomes(f), [undefined, undefined, undefined, undefined]);
    } finally { hang.close(); f.cleanup(); }
});

test('outcomes: a failing outcome write never stops or repeats a send and leaves the watermarks as they would be', async () => {
    await outcomeWorld(async h => {
        const store = new Proxy(h.f.store, {get: (target, key) => {
            const value = Reflect.get(target, key, target);
            if (key !== 'run') return typeof value === 'function' ? value.bind(target) : value;
            return (sql: string, ...args: unknown[]) => {
                if (String(args[0]).startsWith('last_')) throw new Error('secret disk detail');
                return (value as (...a: unknown[]) => unknown).call(target, sql, ...args);
            };
        }}) as typeof h.f.store;
        const n = h.boot(store); await n.tick();
        alertRow(h.f, 'new_device');
        const top = h.f.store.get<{m: number}>('SELECT MAX(id) m FROM parent_alerts')!.m;
        h.clock.value = SLOT; await n.tick(); await n.tick(); await n.stop();
        assert.equal(h.ntfy.seen.length, 2, 'one alert and one digest, neither repeated');
        assert.equal(mark(h.f, 'alert_push_id'), top);
        assert.equal(mark(h.f, 'digest_slot'), SLOT);
        assert.ok(h.logs.includes('push_outcome_write_failed\n'));
        assert.ok(!h.logs.join('').includes('secret'));
    });
});
