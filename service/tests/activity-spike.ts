// Offline half of the item 8 measurement spike: fictional traffic with known online minutes goes through the real reply parser,
// ActivityStore and daily estimator, and the difference is reported. Only the router model below is invented here; no estimation rule is
// copied. The same path replays a private capture for the live half (docs/runbooks/live-online-minutes-spike.md).
//   node service/tests/activity-spike.ts                                    print the tables
//   node service/tests/activity-spike.ts --write                            refresh docs/online-minutes-spike.md
//   node service/tests/activity-spike.ts --replay <capture> <mac-file> <start> <end> [<online-start> <online-end>]...
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { Store } from '../src/db.ts';
import { seedAccounts } from '../src/fixtures.ts';
import { ActivityStore, MAX_SAMPLE_INTERVAL_SECONDS } from '../src/activity-store.ts';
import { ACTIVE_MINUTE_THRESHOLD_BYTES, COVERED_MINUTE_SECONDS } from '../src/activity-report.ts';
import { parseRouterActivity } from '../../shared/src/router-activity.ts';
import type { RouterActivity } from '../../shared/src/router-activity.ts';

const CHILD = 'alex', DEVICE = '02:00:00:00:02:01', DAY = 86400;
/** The fictional window starts at a UTC midnight, so the whole reported day is the window. */
const START = Math.floor(1791691200 / DAY) * DAY;
export const WINDOW_MINUTES = 120;
export const CADENCE = 30, CADENCES = [15, 30, 60, 90];
/** Reads land this many seconds after a minute boundary, as real reads would not line up with minutes. */
const READ_OFFSET = 7;
/** Model assumption, not a router fact: the counters see this much of a flow before offload takes it over. */
const OFFLOAD_VISIBLE_SECONDS = 1;

type Span = readonly [start: number, end: number];
/** Bytes per second in each direction, from `at` for `seconds`. Times are seconds from the window start. */
interface Flow { at: number; seconds: number; down: number; up: number; family?: 4 | 6 }
export interface Case {
    id: string; title: string; online: Span[]; flows: Flow[];
    offloaded?: boolean; offloadReported?: 'on' | 'off'; resets?: number[]; missed?: (second: number, index: number) => boolean;
}
const every = (from: number, to: number, step: number, make: (second: number) => Flow): Flow[] =>
    Array.from({length: Math.ceil((to - from) / step)}, (_, i) => make(from + i * step));
const HOUR: Span[] = [[20 * 60, 80 * 60]], WHOLE = WINDOW_MINUTES * 60;
const video = (family: 4 | 6 = 4): Flow[] => [{at: 20 * 60, seconds: 3600, down: 40000, up: 800, family}];
const browsing = (family: 4 | 6): Flow[] => [{at: 20 * 60, seconds: 3600, down: 1500, up: 100, family}];
/** An idle phone: 3 kB every 30 s and a 15 kB sync every 10 minutes. */
const chatter = (): Flow[] => [...every(5, WHOLE, 30, at => ({at, seconds: 1, down: 2000, up: 1000})), ...every(200, WHOLE, 600, at => ({at, seconds: 3, down: 4500, up: 500}))];
const bursts = every(0, WHOLE, 300, at => ({at: at + at / 300 * 17 % 60, seconds: 10, down: 20000, up: 500}));

export const CASES: readonly Case[] = [
    {id: 'steady', title: 'Steady use: one hour of video', online: HOUR, flows: video()},
    {id: 'light', title: 'Steady light use: one hour of text chat, 24 kB per minute', online: HOUR, flows: [{at: 20 * 60, seconds: 3600, down: 350, up: 50}]},
    {id: 'bursts', title: 'Short bursts: 10 s of use every 5 minutes', online: bursts.map(f => [f.at, f.at + f.seconds]), flows: bursts},
    {id: 'background', title: 'Background only: idle phone chatter and small syncs', online: [], flows: chatter()},
    {id: 'background-download', title: 'Background only: chatter and a 10-minute app update', online: [], flows: [...chatter(), {at: 40 * 60, seconds: 600, down: 20000, up: 400}]},
    {id: 'idle', title: 'Idle: no traffic', online: [], flows: []},
    {id: 'reset', title: 'Counter reset: once during an hour of video', online: HOUR, flows: video(), resets: [50 * 60 + 20]},
    {id: 'reset-repeated', title: 'Counter reset: before every read for 10 minutes of the hour', online: HOUR, flows: video(), resets: Array.from({length: 20}, (_, i) => 50 * 60 + i * 30)},
    {id: 'missed-single', title: 'Missed reads: every second read for 10 minutes of the hour', online: HOUR, flows: video(), missed: (t, i) => t >= 50 * 60 && t < 60 * 60 && i % 2 === 1},
    {id: 'missed-outage', title: 'Missed reads: none for 10 minutes of the hour', online: HOUR, flows: video(), missed: t => t >= 50 * 60 && t < 60 * 60},
    {id: 'ipv4-browsing', title: 'IPv4 light browsing, 96 kB per minute (control for the next case)', online: HOUR, flows: browsing(4)},
    {id: 'ipv6-browsing', title: 'IPv6 only: the same light browsing', online: HOUR, flows: browsing(6)},
    {id: 'ipv6-video', title: 'IPv6 only: one hour of video', online: HOUR, flows: video(6)},
    {id: 'offload-long-flow', title: 'Offload on: one hour of video in one connection', online: HOUR, flows: video(), offloaded: true, offloadReported: 'on'},
    {id: 'offload-short-flows', title: 'Offload on: the same video in a new connection every 10 s', online: HOUR, flows: every(20 * 60, 80 * 60, 10, at => ({at, seconds: 10, down: 40000, up: 800})), offloaded: true, offloadReported: 'on'},
    {id: 'offload-unreported', title: 'Offload active but reported off: one hour of video in one connection', online: HOUR, flows: video(), offloaded: true, offloadReported: 'off'},
];

/** The invented router: cumulative IPv4 both ways, IPv6 outbound only, as docs/activity-counters.md says the real rules count. */
function counters(c: Case, second: number): {tx: number; rx: number} {
    let tx = 0, rx = 0;
    for (const f of c.flows) {
        const seen = Math.max(0, Math.min(second - f.at, f.seconds, c.offloaded ? OFFLOAD_VISIBLE_SECONDS : Infinity));
        tx += f.up * seen;
        if (f.family !== 6) rx += f.down * seen;
    }
    return {tx, rx};
}
/** What a poller would have written down: "<receipt time> <reply>", in the order read. A missed read is absent. */
export function captureLines(c: Case, person = CHILD, mac = DEVICE, cadence = CADENCE): {lines: string[]; start: number; end: number; online: Span[]} {
    const lines: string[] = [];
    for (let second = READ_OFFSET - cadence, index = 0; second < WHOLE + cadence; second += cadence, index++) {
        if (c.missed?.(second, index)) continue;
        const resets = (c.resets ?? []).filter(at => at <= second), base = counters(c, resets.at(-1) ?? -Infinity), now = counters(c, second);
        const device = (id: string, address: string, tx_bytes: number, rx_bytes: number) => ({person: id, mac: address, ip: null, neighbor: 'REACHABLE', tx_bytes, rx_bytes, tx_packets: 0, rx_packets: 0, blocked_packets: 0});
        // A second enrolled child is always busy: its traffic must not reach the measured child's figures.
        lines.push(`${START + second} ${JSON.stringify({version: 1, router_epoch: START + second, counter_epoch: 1 + resets.length, offload: c.offloadReported ?? 'off',
            devices: [device(person, mac, now.tx - base.tx, now.rx - base.rx), device('blair', '02:00:00:00:02:02', (second + DAY) * 5000, 0)], errors: []})}`);
    }
    return {lines, start: START, end: START + WHOLE, online: c.online.map(([from, to]) => [START + from, START + to] as const)};
}

export interface Result {
    known: number; estimated: number; error: number;
    /** Covered minutes with use that were not counted; counted minutes without use; minutes with use that were not covered. */
    missed: number; extra: number; knownInUnknown: number;
    covered: number; unknown: number; atLeast: boolean; possiblyUndercounted: boolean;
    reads: number; failedReads: number; readsWithErrors: number; samples: Record<'baseline' | 'valid' | 'reset' | 'gap', number>;
}
/** Feeds captured replies to a private in-memory store and compares each minute's verdict with the known use. Returns figures only. */
export function replay(lines: readonly string[], mac: string, start: number, end: number, online: readonly Span[]): Result {
    if ([start, end].some(t => !Number.isSafeInteger(t) || t % 60 !== 0) || end <= start) throw new Error('the window must be whole minutes');
    if (Math.floor(start / DAY) !== Math.floor((end - 1) / DAY)) throw new Error('the window must lie in one UTC day');
    if (online.some(([from, to]) => !(from >= start && to > from && to <= end))) throw new Error('online times must lie in the window');
    const store = new Store(':memory:');
    try {
        seedAccounts(store);
        // One day of retention reaches the whole window and keeps the estimator from walking seven empty days for every minute.
        const activity = new ActivityStore(store, {now: () => end, retentionDays: 1});
        let failedReads = 0, readsWithErrors = 0, seen = false;
        for (const line of lines) {
            const space = line.indexOf(' ');
            let reply: RouterActivity;
            try { reply = parseRouterActivity(line.slice(space + 1)); } catch { failedReads++; continue; }
            // Only the measured device goes on, under a fictional name and address.
            const devices = reply.devices.filter(d => d.mac === mac).map(d => ({...d, person: CHILD, mac: DEVICE, ip: null}));
            seen ||= devices.length > 0;
            if (activity.ingest({...reply, devices}, Number(line.slice(0, space))).skipped) readsWithErrors++;
        }
        if (!seen) throw new Error('the device is not in the capture');
        // The estimator's running totals up to a minute; their growth over a range is its own verdict on the minutes in that range.
        const today = Math.floor(start / DAY) * DAY, none = {covered: 0, online: 0};
        const upTo = (at: number) => {
            const day = at === today ? undefined : activity.dailyEstimates(CHILD, at)!.find(d => d.start === today);
            return day ? {covered: day.coveredMinutes, online: day.estimatedOnlineMinutes ?? 0} : none;
        };
        const r = {known: 0, estimated: 0, error: 0, missed: 0, extra: 0, knownInUnknown: 0, covered: 0, unknown: 0};
        const compare = (from: number, to: number, before: typeof none, after: typeof none): void => {
            const minutes = (to - from) / 60, covered = after.covered - before.covered, counted = after.online - before.online;
            if (![0, minutes].includes(covered) || ![0, minutes].includes(counted)) {
                // Mixed verdicts: halve the range until every minute in it got the same one.
                const middle = from + Math.floor(minutes / 2) * 60, half = upTo(middle);
                compare(from, middle, before, half); compare(middle, to, half, after);
                return;
            }
            r.covered += covered; r.unknown += minutes - covered; r.estimated += counted;
            for (let minute = from; minute < to; minute += 60) {
                const used = online.some(([begin, stop]) => begin < minute + 60 && stop > minute);
                if (used) r.known++;
                if (used && !covered) r.knownInUnknown++;
                if (used && covered && !counted) r.missed++;
                if (!used && counted) r.extra++;
            }
        };
        compare(start, end, upTo(start), upTo(end));
        r.error = r.estimated - r.known;
        const samples = {baseline: 0, valid: 0, reset: 0, gap: 0};
        for (const row of store.all<{state: keyof typeof samples; n: number}>('SELECT delta_state AS state, COUNT(*) AS n FROM activity_samples GROUP BY delta_state')) samples[row.state] = row.n;
        const day = activity.dailyEstimates(CHILD, end - 1)!.at(-1)!;
        return {...r, atLeast: r.covered > 0 && r.unknown > 0, possiblyUndercounted: day.possiblyUndercounted, reads: lines.length, failedReads, readsWithErrors, samples};
    } finally { store.db.close(); }
}
const measured = new Map<string, Result>();
export function measure(c: Case, cadence = CADENCE): Result {
    const key = `${c.id} ${cadence}`, {lines, start, end, online} = captureLines(c, CHILD, DEVICE, cadence);
    const result = measured.get(key) ?? replay(lines, DEVICE, start, end, online);
    measured.set(key, result);
    return result;
}

export const CADENCE_CASES = ['steady', 'bursts', 'background', 'background-download'];
const signed = (n: number) => n > 0 ? `+${n}` : `${n}`;
const errorText = (r: Result) => `${signed(r.error)}${r.known > 0 ? ` (${signed(Math.round(100 * r.error / r.known))}%)` : ''}`;
export function resultTables(): string {
    const out = [`Rules in force: a minute is online above ${ACTIVE_MINUTE_THRESHOLD_BYTES} bytes, covered from ${COVERED_MINUTE_SECONDS} s of valid intervals, and reads more than ${MAX_SAMPLE_INTERVAL_SECONDS} s apart are a gap. Window: ${WINDOW_MINUTES} minutes, one read every ${CADENCE} s. All figures are minutes.`, '',
        '| Synthetic case | Known online | Estimated | Error | Missed | Counted without use | Unknown (of these, in use) | Shown to the parent as |', '|---|---|---|---|---|---|---|---|'];
    for (const c of CASES) {
        const r = measure(c), flags = [r.atLeast ? '"at least"' : '', r.possiblyUndercounted ? '"possibly undercounted"' : ''].filter(Boolean).join(', ');
        out.push(`| ${c.title} | ${r.known} | ${r.estimated} | ${errorText(r)} | ${r.missed} | ${r.extra} | ${r.unknown} (${r.knownInUnknown}) | ${flags || 'no warning'} |`);
    }
    out.push('', 'Error in minutes by time between reads:', '', `| Synthetic case | ${CADENCES.map(s => `${s} s`).join(' | ')} |`, `|---|${CADENCES.map(() => '---|').join('')}`);
    for (const id of CADENCE_CASES) {
        const c = CASES.find(x => x.id === id)!;
        out.push(`| ${c.title} | ${CADENCES.map(s => signed(measure(c, s).error)).join(' | ')} |`);
    }
    return out.join('\n') + '\n';
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const [mode, ...args] = process.argv.slice(2);
    if (mode === undefined) process.stdout.write(resultTables());
    else if (mode === '--write' && args.length === 0) {
        const path = new URL('../../docs/online-minutes-spike.md', import.meta.url), text = readFileSync(path, 'utf8');
        const next = text.replace(/(<!-- results:begin[^>]*-->\n)[\s\S]*?(<!-- results:end -->)/, (_, begin: string, close: string) => begin + resultTables() + close);
        writeFileSync(path, next);
    } else if (mode === '--replay' && args.length >= 4 && args.length % 2 === 0) {
        const times = args.slice(2).map(Number), online: Span[] = [];
        for (let i = 2; i < times.length; i += 2) online.push([times[i], times[i + 1]]);
        const lines = readFileSync(args[0], 'utf8').split('\n').filter(line => line !== '');
        process.stdout.write(JSON.stringify(replay(lines, readFileSync(args[1], 'utf8').trim().toLowerCase(), times[0], times[1], online), null, 2) + '\n');
    } else { process.stderr.write('usage: activity-spike.ts [--write | --replay <capture> <mac-file> <start> <end> [<online-start> <online-end>]...]\n'); process.exitCode = 2; }
}
