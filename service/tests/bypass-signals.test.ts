import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/db.ts';
import { ParentAlerts, ACTIVITY_QUIET_SECONDS, ACTIVITY_CLEAR_SECONDS } from '../src/parent-alerts.ts';
import { BYPASS_BYTES } from '../src/alert-rules.ts';
import { bypassSignals, validBypassWindow, mergeBypass, NO_DNS_MIN_BYTES, NO_DNS_BYTES_PER_QUERY, FLOW_MIN_SECONDS, DNS_REJECT_MIN } from '../src/bypass-signals.ts';
import type { BypassWindow } from '../src/bypass-signals.ts';

const now = 1791691200, MIB = 1048576;
const win = (over: Partial<BypassWindow> = {}): BypassWindow => ({person: 'alex', windowStart: now - 60, windowEnd: now, totalBytes: 0, dnsQueries: 0,
    longestFlow: null, dnsRejects: null, offload: false, ...over});

test('traffic without DNS fires on many bytes and near-zero queries, not on a counter that is missing, offload, or a small volume', () => {
    const fired = bypassSignals([win({totalBytes: NO_DNS_MIN_BYTES, dnsQueries: 0})], now);
    assert.deepEqual(fired.map(c => [c.kind, c.personId, c.severity, c.details.trafficWithoutDns]), [['possible_bypass', 'alex', 'warning', true]]);
    assert.deepEqual(bypassSignals([win({totalBytes: NO_DNS_MIN_BYTES, dnsQueries: null})], now), []);
    assert.deepEqual(bypassSignals([win({totalBytes: NO_DNS_MIN_BYTES, dnsQueries: 0, offload: true})], now), []);
    assert.deepEqual(bypassSignals([win({totalBytes: NO_DNS_MIN_BYTES - 1, dnsQueries: 0})], now), []);
    // Ordinary browsing: plenty of queries per MiB.
    assert.deepEqual(bypassSignals([win({totalBytes: 100 * MIB, dnsQueries: 500})], now), []);
    // Boundary: exactly (queries+1) * ratio fires, one byte less does not.
    assert.equal(bypassSignals([win({totalBytes: 10 * NO_DNS_BYTES_PER_QUERY, dnsQueries: 9})], now).length, 1);
    assert.equal(bypassSignals([win({totalBytes: 10 * NO_DNS_BYTES_PER_QUERY - 1, dnsQueries: 9})], now).length, 0);
});

test('single long flow is info only and needs share, duration and volume', () => {
    const flow = (bytes: number, seconds: number, total = 100 * MIB) => bypassSignals([win({totalBytes: total, dnsQueries: 1000, longestFlow: {bytes, seconds}})], now);
    assert.deepEqual(flow(90 * MIB, FLOW_MIN_SECONDS).map(c => [c.severity, c.details.singleLongFlow]), [['info', true]]);
    assert.equal(flow(90 * MIB, FLOW_MIN_SECONDS - 1).length, 0);
    assert.equal(flow(79 * MIB, FLOW_MIN_SECONDS).length, 0);
    assert.equal(flow(80 * MIB, FLOW_MIN_SECONDS).length, 1);
    assert.equal(flow(MIB, FLOW_MIN_SECONDS, MIB).length, 0);
});

test('DNS rejects need attribution (null is not zero) and a minimum count', () => {
    assert.deepEqual(bypassSignals([win({dnsRejects: null})], now), []);
    assert.deepEqual(bypassSignals([win({dnsRejects: DNS_REJECT_MIN - 1})], now), []);
    assert.deepEqual(bypassSignals([win({dnsRejects: DNS_REJECT_MIN})], now).map(c => [c.severity, c.details.dnsRejects]), [['info', DNS_REJECT_MIN]]);
});

test('windows aggregate per child, children are independent, invalid windows are ignored', () => {
    const out = bypassSignals([win({dnsRejects: 3}), win({dnsRejects: 3, windowStart: now - 120, windowEnd: now - 60}), win({person: 'blair', dnsRejects: 3})], now);
    assert.deepEqual(out.map(c => [c.personId, c.details.dnsRejects, c.details.windowStart]), [['alex', 6, now - 120]]);
    const loud = {dnsRejects: 99, totalBytes: 99 * MIB};
    for (const bad of [win({...loud, person: 'AA'}), win({...loud, totalBytes: -1}), win({...loud, totalBytes: 1.5}), win({...loud, windowEnd: now - 60}), win({...loud, dnsRejects: NaN}),
        win({...loud, windowEnd: now + 3600}), win({dnsRejects: 99, longestFlow: {bytes: 10, seconds: 1}, totalBytes: 5}), win({...loud, offload: 'no' as unknown as boolean})]) {
        assert.equal(validBypassWindow(bad, now), false);
        assert.deepEqual(bypassSignals([bad], now), []);
    }
});

test('details carry integers and booleans only, never an identifier', () => {
    const [c] = bypassSignals([win({totalBytes: 100 * MIB, dnsQueries: 0, longestFlow: {bytes: 100 * MIB, seconds: 3600}, dnsRejects: 9})], now);
    for (const v of Object.values(c.details)) assert.ok(typeof v === 'number' || typeof v === 'boolean');
    assert.ok(JSON.stringify(c.details).length < 1024);
});

test('mergeBypass keeps one candidate per child, the higher severity, and the stronger rule\'s details', () => {
    const existing = [{kind: 'possible_bypass' as const, personId: 'alex', severity: 'critical' as const, details: {totalBytes: 5, thresholdBytes: BYPASS_BYTES}}];
    const merged = mergeBypass(existing, bypassSignals([win({totalBytes: 100 * MIB, dnsQueries: 0}), win({person: 'blair', dnsRejects: 7})], now));
    assert.equal(merged.length, 2);
    assert.equal(merged[0].severity, 'critical');
    assert.equal(merged[0].details.totalBytes, 5);
    assert.equal(merged[0].details.trafficWithoutDns, true);
});

const open = (store: Store) => store.all<{person_id: string; severity: string; details: string; state: string; count: number}>('SELECT * FROM parent_alerts ORDER BY id');

test('flag off: bypass input is ignored and a throwing source never alarms', () => {
    const store = new Store(':memory:'), alerts = new ParentAlerts(store, null, () => now);
    alerts.reconcile({now, bypass: [win({dnsRejects: 50})]});
    assert.deepEqual(open(store), []);
    const syncing = new ParentAlerts(store, {people: () => { throw new Error('x'); }, bypass: () => [win({dnsRejects: 50})]}, () => now);
    syncing.sync();
    assert.deepEqual(open(store), []);
});

test('flag on: possible_bypass opens, repeats without recounting, and clears only on a clean decided evaluation or silence', () => {
    let t = now;
    const store = new Store(':memory:'), alerts = new ParentAlerts(store, null, () => t, true);
    alerts.reconcile({now: t, bypass: [win({dnsRejects: 9})]});
    assert.equal(open(store).length, 1);
    t += 10; alerts.reconcile({now: t, bypass: [win({dnsRejects: 9, windowStart: t - 60, windowEnd: t})]});
    assert.deepEqual(open(store).map(r => [r.state, r.count]), [['open', 1]]);
    // A clean window right away does not clear (one quiet batch must not hide it).
    t += 10; alerts.reconcile({now: t, bypass: [win({dnsRejects: 0, windowStart: t - 60, windowEnd: t})]});
    assert.equal(open(store)[0].state, 'open');
    t += ACTIVITY_CLEAR_SECONDS; alerts.reconcile({now: t, bypass: [win({dnsRejects: 0, windowStart: t - 60, windowEnd: t})]});
    assert.equal(open(store)[0].state, 'resolved');
});

test('flag on: an unrelated child\'s clean window does not clear, but silence does; an omitted bypass input leaves alerts alone', () => {
    let t = now;
    const store = new Store(':memory:'), alerts = new ParentAlerts(store, null, () => t, true);
    alerts.reconcile({now: t, bypass: [win({dnsRejects: 9})]});
    t += ACTIVITY_CLEAR_SECONDS; alerts.reconcile({now: t, bypass: [win({person: 'blair', windowStart: t - 60, windowEnd: t})]});
    assert.equal(open(store)[0].state, 'open');
    alerts.reconcile({now: t + ACTIVITY_QUIET_SECONDS});
    assert.equal(open(store)[0].state, 'open');
    t += ACTIVITY_QUIET_SECONDS; alerts.reconcile({now: t, bypass: [win({person: 'blair', windowStart: t - 60, windowEnd: t})]});
    assert.equal(open(store)[0].state, 'resolved');
});

test('flag on: bytes-during-block and bypass signals share one critical row per child', () => {
    const store = new Store(':memory:'), alerts = new ParentAlerts(store, null, () => now, true);
    alerts.reconcile({now, activity: [{person: 'alex', mac: '02:00:00:00:02:01', windowStart: now - 60, windowEnd: now, txBytes: 2 * MIB, rxBytes: 0, blockedPackets: 0, enforcementActive: true}],
        bypass: [win({dnsRejects: 9})]});
    const rows = open(store);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].severity, 'critical');
    assert.equal(JSON.parse(rows[0].details).dnsRejects, 9);
    assert.equal(JSON.parse(rows[0].details).thresholdBytes, BYPASS_BYTES);
});

test('concurrent reconciles from interleaved sources never duplicate the row', async () => {
    const store = new Store(':memory:'), alerts = new ParentAlerts(store, null, () => now, true);
    await Promise.all(Array.from({length: 20}, async () => alerts.reconcile({now, bypass: [win({dnsRejects: 9})]})));
    assert.equal(open(store).length, 1);
});
