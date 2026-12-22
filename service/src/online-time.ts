// Per-child daily online-time estimate (ROADMAP item 8), behind the manifest key quota (absent = off). Estimate only: it never
// pauses, grants or limits anything. "Online" is the existing activity rule: forwarded traffic above a byte threshold within a
// minute (activity-report.ts). Daily totals per child, kept 8 weeks as minutes only; no address, device, domain or hourly detail.
// A day without coverage is unknown (null), never zero. Accuracy against real use is unmeasured on the router.
import type { Actor, ActivityDayDTO, OnlineTimeDayDTO, OnlineTimeDTO } from '../../shared/src/contracts.ts';
import type { ActivityStore } from './activity-store.ts';
import { activeChildren } from './integration-children.ts';
import type { IntegrationPolicy } from './integration-policy.ts';
import type { Store } from './db.ts';
import { readFileSync } from 'node:fs';

export const ONLINE_TIME_RETENTION_DAYS = 56;
export const ONLINE_TIME_DISCLAIMER = 'Estimate from router traffic counters: a minute counts as online when the child\'s devices moved enough data in it. Not screen time or app use. Minutes the router could not measure are unknown, so a figure marked "at least" can be higher. Accuracy has not been measured.';
const DAY = 86400;

const tableExists = (store: Store): boolean => store.all<{n: number}>("SELECT 1 AS n FROM sqlite_master WHERE type='table' AND name='online_time_days'").length > 0;
/** The table is made only once the quota flag has put a rollup to work, so with the flag off the database keeps main's exact tables. */
function ensureTable(store: Store): void {
    if (!tableExists(store)) store.run(readFileSync(new URL('../migrations/online-time.sql', import.meta.url), 'utf8'));
}

interface StoredDay { day: string; expected_minutes: number; covered_minutes: number; online_minutes: number; undercounted: number }
const dateOf = (start: number): string => new Date(start * 1000).toISOString().slice(0, 10);
const none = (date: string): OnlineTimeDayDTO => ({date, expectedMinutes: 0, coveredMinutes: 0, unknownMinutes: 0, coverage: 'none', estimatedOnlineMinutes: null, atLeast: false, possiblyUndercounted: false, source: 'none'});
/** `elapsed` is how much of the day has passed by now. With fewer than 8 days of samples, retention cuts the oldest live day and
 * its expected minutes shrink with it, so it is measured against `elapsed`: the cut part is unknown. Only called with coverage. */
function fromLive(d: ActivityDayDTO, elapsed: number): OnlineTimeDayDTO {
    const expected = Math.max(d.expectedMinutes, elapsed), partial = d.coveredMinutes < expected;
    return {date: d.date, expectedMinutes: expected, coveredMinutes: d.coveredMinutes, unknownMinutes: expected - d.coveredMinutes, coverage: partial ? 'partial' : 'complete',
        estimatedOnlineMinutes: d.estimatedOnlineMinutes, atLeast: partial, possiblyUndercounted: d.possiblyUndercounted, source: 'live'};
}
/** A total stored while its day was running covers only part of `elapsed`. */
function fromStored(r: StoredDay, elapsed: number): OnlineTimeDayDTO {
    const expected = Math.max(r.expected_minutes, elapsed);
    return {date: r.day, expectedMinutes: expected, coveredMinutes: r.covered_minutes, unknownMinutes: expected - r.covered_minutes,
        coverage: r.covered_minutes >= expected ? 'complete' : 'partial', estimatedOnlineMinutes: r.online_minutes,
        atLeast: r.covered_minutes < expected, possiblyUndercounted: r.undercounted === 1, source: 'stored'};
}

/**
 * Keeps the daily totals: upserts every recent day that has coverage, from the stored samples. A stored day is replaced only by one
 * covering at least as many minutes (a tie takes the newer figures), so its covered minutes never go down. Its online minutes can,
 * for example after a device is unassigned. A day with no coverage now is left as it was. Returns rows written.
 */
export function rollupOnlineTime(store: Store, activity: ActivityStore, at: number = activity.now()): number {
    let written = 0;
    ensureTable(store);
    for (const child of activeChildren(store)) {
        const recent = activity.dailyEstimates(child.id, at);
        if (!recent) continue;
        for (const d of recent) {
            // A day that begins before the raw retention window is only partly in the samples: leave its stored total alone.
            if (d.coverage === 'none' || d.start < at - activity.retentionDays * DAY) continue;
            written += Number(store.run(`INSERT INTO online_time_days(person_id,day,expected_minutes,covered_minutes,online_minutes,undercounted,updated_at) VALUES(?,?,?,?,?,?,?)
                ON CONFLICT(person_id,day) DO UPDATE SET expected_minutes=excluded.expected_minutes, covered_minutes=excluded.covered_minutes, online_minutes=excluded.online_minutes, undercounted=excluded.undercounted, updated_at=excluded.updated_at
                WHERE excluded.covered_minutes>=online_time_days.covered_minutes`,
                child.id, d.date, d.expectedMinutes, d.coveredMinutes, d.estimatedOnlineMinutes ?? 0, d.possiblyUndercounted ? 1 : 0, at).changes);
        }
    }
    return written;
}

/** Retention: deletes days older than 8 weeks and every row of a person who is not an active child. Returns rows deleted. */
export function pruneOnlineTime(store: Store, at: number): number {
    if (!tableExists(store)) return 0;
    const oldest = dateOf(Math.floor(at / DAY) * DAY - (ONLINE_TIME_RETENTION_DAYS - 1) * DAY);
    const old = Number(store.run('DELETE FROM online_time_days WHERE day<?', oldest).changes);
    return old + Number(store.run('DELETE FROM online_time_days WHERE person_id NOT IN (SELECT id FROM people WHERE active=1)').changes);
}

/**
 * The viewer's active children only, 8 weeks ending today (UTC days). Read-only: SELECT statements, no router call. The recent days
 * come from the samples when they cover anything and at least as many minutes as the kept total, otherwise from that total; a day
 * with neither is unknown.
 */
export function readOnlineTime(policy: IntegrationPolicy, activity: ActivityStore, actor: Actor): OnlineTimeDTO {
    const {store} = policy, generatedAt = policy.now(), today = Math.floor(generatedAt / DAY) * DAY;
    const children = activeChildren(store).filter(child => actor.personIds.includes(child.id)).map(child => {
        const stored = new Map((tableExists(store) ? store.all<StoredDay>('SELECT day,expected_minutes,covered_minutes,online_minutes,undercounted FROM online_time_days WHERE person_id=? AND day>=?',
            child.id, dateOf(today - (ONLINE_TIME_RETENTION_DAYS - 1) * DAY)) : []).map(r => [r.day, r] as const));
        const live = new Map((activity.dailyEstimates(child.id, generatedAt) ?? []).map(d => [d.date, d] as const));
        const days: OnlineTimeDayDTO[] = [];
        for (let back = ONLINE_TIME_RETENTION_DAYS - 1; back >= 0; back--) {
            const date = dateOf(today - back * DAY), l = live.get(date), s = stored.get(date);
            const elapsed = Math.min(1440, Math.floor(generatedAt / 60) - (today - back * DAY) / 60);
            days.push(l && l.coverage !== 'none' && l.coveredMinutes >= (s?.covered_minutes ?? 0) ? fromLive(l, elapsed) : s && s.covered_minutes > 0 ? fromStored(s, elapsed) : none(date));
        }
        return {personId: child.id, days};
    });
    return {generatedAt, estimate: true, accuracy: 'unmeasured', disclaimer: ONLINE_TIME_DISCLAIMER, retentionDays: ONLINE_TIME_RETENTION_DAYS, children};
}
