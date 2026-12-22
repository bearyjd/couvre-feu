import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { CADENCE, CADENCE_CASES, CADENCES, CASES, captureLines, measure, replay, resultTables } from './activity-spike.ts';

const doc = readFileSync(new URL('../../docs/online-minutes-spike.md', import.meta.url), 'utf8');
const run = (id: string, cadence?: number) => {
    const found = CASES.find(c => c.id === id);
    assert.ok(found, `missing case ${id}`);
    return measure(found, cadence);
};

test('the published offline results are exactly what the current store and estimator produce', () => {
    const block = /<!-- results:begin[^>]*-->\n([\s\S]*?)<!-- results:end -->/.exec(doc);
    assert.ok(block, 'results block missing');
    assert.equal(block[1], resultTables(), 'rerun: node service/tests/activity-spike.ts --write');
    assert.match(doc, /synthetic/i);
    assert.match(doc, /not a measurement of the real router/i);
});
test('every result accounts for the whole window and its error is explained by missed, unknown and false minutes', () => {
    for (const c of CASES) for (const cadence of CADENCE_CASES.includes(c.id) ? CADENCES : [CADENCE]) {
        const r = measure(c, cadence);
        assert.equal(r.covered + r.unknown, 120, `${c.id} at ${cadence}s`);
        assert.equal(r.error, r.extra - r.missed - r.knownInUnknown, `${c.id} at ${cadence}s`);
        assert.equal(r.estimated, r.known + r.error, `${c.id} at ${cadence}s`);
    }
});
test('the traces reach the paths they are named after', () => {
    assert.deepEqual([run('idle').estimated, run('idle').unknown], [0, 0]);
    assert.equal(run('background').estimated, 0);
    assert.ok(run('background-download').extra >= 10, 'a download nobody watches counts as online');
    assert.equal(run('reset').samples.reset, 1);
    assert.equal(run('reset-repeated').samples.valid < run('reset').samples.valid, true);
    assert.ok(run('missed-outage').samples.gap === 1 && run('missed-outage').knownInUnknown > 0 && run('missed-outage').atLeast);
    assert.equal(run('missed-single').unknown, 0);
    // The same light traffic is seen over IPv4 and missed over IPv6, because the router does not count inbound IPv6.
    assert.equal(run('ipv4-browsing').missed, 0);
    assert.equal(run('ipv6-browsing').missed, 60);
});
test('offload hides use from a fully covered window, and only a reported offload raises the undercount flag', () => {
    const flagged = run('offload-long-flow'), silent = run('offload-unreported');
    for (const r of [flagged, silent]) { assert.ok(r.missed > 50); assert.equal(r.unknown, 0); assert.equal(r.atLeast, false); }
    assert.deepEqual([flagged.possiblyUndercounted, silent.possiblyUndercounted], [true, false]);
});
test('a capture replays through the same path and gives the same figures without naming the device or child', () => {
    for (const id of ['steady', 'reset', 'missed-outage', 'offload-long-flow']) {
        const c = CASES.find(x => x.id === id)!, direct = measure(c), {lines, start, end, online} = captureLines(c, 'casey', '02:00:00:00:07:01');
        // Another enrolled child's traffic in the same payload must not leak into the figures.
        const r = replay(lines, '02:00:00:00:07:01', start, end, online);
        for (const key of ['known', 'estimated', 'error', 'missed', 'extra', 'unknown', 'possiblyUndercounted'] as const) assert.equal(r[key], direct[key], `${id} ${key}`);
        assert.doesNotMatch(JSON.stringify(r), /casey|02:00/i);
    }
});
test('a failed read in a capture stays a missing read, and a window the estimator cannot answer is refused', () => {
    const c = CASES.find(x => x.id === 'steady')!, {lines, start, end, online} = captureLines(c, 'casey', '02:00:00:00:07:01');
    const broken = lines.map((line, i) => i > 80 && i < 101 ? line.split(' ')[0] + ' ' : line);
    const r = replay(broken, '02:00:00:00:07:01', start, end, online);
    assert.equal(r.failedReads, 20);
    assert.ok(r.unknown >= 9);
    assert.throws(() => replay(lines, '02:00:00:00:07:01', start, start + 86460, online), /one UTC day/);
    assert.throws(() => replay(lines, '02:00:00:00:07:01', start + 1, end, online), /whole minutes/);
    assert.throws(() => replay(lines, '02:00:00:00:07:99', start, end, online), /not in the capture/);
});
test('a window may start inside a day and may end at midnight', () => {
    const c = CASES.find(x => x.id === 'steady')!, mac = '02:00:00:00:07:01', {lines, start, end, online} = captureLines(c, 'casey', mac);
    const inside = replay(lines, mac, start + 600, end - 600, online);
    assert.deepEqual([inside.known, inside.estimated, inside.unknown, inside.covered], [60, 62, 0, 100]);
    const later = 86400 - (end - start), moved = lines.map(line => line.replace(/^[0-9]+/, t => String(Number(t) + later)));
    const last = replay(moved, mac, start + later, end + later, online.map(([a, b]) => [a + later, b + later] as const));
    assert.deepEqual([last.known, last.estimated, last.unknown, last.covered], [60, 62, 0, 120]);
});
