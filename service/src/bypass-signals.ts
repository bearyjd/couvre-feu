// Bypass signals (PRP-006 C5, ROADMAP item 13), behind the manifest key bypassDetection (absent = off). Pure rules over counts.
// Nothing here reads a router or a counter: the C3 per-MAC DNS counter, the scoped conntrack read and the per-MAC DNS-reject rules
// do not exist yet, so no live producer feeds BypassWindow. Thresholds are placeholders until the C0 measurement spike publishes
// numbers (PRP-006 G6); they are named constants, not findings. Hints only: every signal has ordinary explanations.
import type { AlertCandidate, AlertDetails } from './alert-rules.ts';
import { MAX_WINDOW_SECONDS } from './alert-rules.ts';

/**
 * One child over one evaluation window, integers only. A counter that is not available is `null`, never 0: a missing counter must
 * not read as "no DNS queries" or "no rejects".
 */
export interface BypassWindow {
    person: string; windowStart: number; windowEnd: number;
    /** Bytes the child's devices moved in the window (rpc-activity). */
    totalBytes: number;
    /** DNS queries counted for the child's devices (C3 counter); null = no such counter. */
    dnsQueries: number | null;
    /** The largest single conntrack entry of the window; null = not read. */
    longestFlow: {bytes: number; seconds: number} | null;
    /** Hits on the child's DoH/DoT/DoQ/IPv6-53 reject rules, attributed per MAC; null = not attributed. */
    dnsRejects: number | null;
    /** Flow offload undercounts bytes, which makes the bytes-per-query ratio unreliable. */
    offload: boolean;
}

/** Minimum bytes before the ratio means anything. Placeholder pending C0. */
export const NO_DNS_MIN_BYTES = 8 * 1048576;
/** Bytes per DNS query at or above which traffic counts as "without DNS". Placeholder pending C0. */
export const NO_DNS_BYTES_PER_QUERY = 1048576;
/** One flow must carry at least this share (percent) of the window's bytes. Placeholder pending C0. */
export const FLOW_SHARE_PERCENT = 80;
export const FLOW_MIN_SECONDS = 1800;
export const FLOW_MIN_BYTES = 8 * 1048576;
/** Reject hits per window at or above which attempts are reported. */
export const DNS_REJECT_MIN = 5;
const PERSON = /^[a-z][a-z0-9_]{0,31}$/;
const nat = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0;
const natOrNull = (v: unknown): v is number | null => v === null || nat(v);

export function validBypassWindow(w: BypassWindow, now: number): boolean {
    return PERSON.test(w?.person) && nat(w.windowStart) && nat(w.windowEnd) && w.windowEnd > w.windowStart &&
        w.windowEnd - w.windowStart <= MAX_WINDOW_SECONDS && w.windowEnd <= now + 60 && w.windowEnd > now - MAX_WINDOW_SECONDS &&
        nat(w.totalBytes) && natOrNull(w.dnsQueries) && natOrNull(w.dnsRejects) && typeof w.offload === 'boolean' &&
        (w.longestFlow === null || (w.longestFlow !== undefined && nat(w.longestFlow.bytes) && nat(w.longestFlow.seconds) && w.longestFlow.bytes <= w.totalBytes));
}

/** People with at least one valid window: only they are "decided" for auto-resolution. */
export const bypassEvaluated = (windows: BypassWindow[], now: number): Set<string> =>
    new Set(windows.filter(w => validBypassWindow(w, now)).map(w => w.person));

/** One candidate per child: `possible_bypass` is one row per (kind, person), so the signals share it and say which fired. */
export function bypassSignals(windows: BypassWindow[], now: number): AlertCandidate[] {
    const sum = new Map<string, {bytes: number; queries: number | null; rejects: number | null; offload: boolean; flow: BypassWindow['longestFlow']; start: number; end: number}>();
    for (const w of windows) {
        if (!validBypassWindow(w, now)) continue;
        const t = sum.get(w.person);
        const add = (a: number | null, b: number | null) => a === null ? b : b === null ? a : a + b;
        if (!t) { sum.set(w.person, {bytes: w.totalBytes, queries: w.dnsQueries, rejects: w.dnsRejects, offload: w.offload, flow: w.longestFlow, start: w.windowStart, end: w.windowEnd}); continue; }
        t.bytes += w.totalBytes; t.queries = add(t.queries, w.dnsQueries); t.rejects = add(t.rejects, w.dnsRejects); t.offload ||= w.offload;
        if (w.longestFlow && (!t.flow || w.longestFlow.bytes > t.flow.bytes)) t.flow = w.longestFlow;
        t.start = Math.min(t.start, w.windowStart); t.end = Math.max(t.end, w.windowEnd);
    }
    const out: AlertCandidate[] = [];
    for (const [personId, t] of sum) {
        const details: AlertDetails = {windowStart: t.start, windowEnd: t.end};
        let severity: AlertCandidate['severity'] | null = null;
        const raise = (s: AlertCandidate['severity']) => { if (severity === null || (s === 'warning' && severity === 'info')) severity = s; };
        // Suppressed when offload is on (bytes undercount) or no DNS counter exists: absence of a counter is not absence of DNS.
        if (t.queries !== null && !t.offload && t.bytes >= NO_DNS_MIN_BYTES && t.bytes >= (t.queries + 1) * NO_DNS_BYTES_PER_QUERY) {
            details.trafficWithoutDns = true; details.totalBytes = t.bytes; details.dnsQueries = t.queries; raise('warning');
        }
        if (t.flow && t.flow.seconds >= FLOW_MIN_SECONDS && t.flow.bytes >= FLOW_MIN_BYTES && t.flow.bytes * 100 >= t.bytes * FLOW_SHARE_PERCENT) {
            details.singleLongFlow = true; details.flowBytes = t.flow.bytes; details.flowSeconds = t.flow.seconds; raise('info');
        }
        if (t.rejects !== null && t.rejects >= DNS_REJECT_MIN) { details.dnsRejects = t.rejects; raise('info'); }
        if (severity !== null) out.push({kind: 'possible_bypass', personId, severity, details});
    }
    return out;
}

/**
 * Fold bypass candidates into the candidates already produced for the same child: one `possible_bypass` row per person.
 * Severity is the higher of the two; existing keys win on collision (the bytes-during-block rule is the stronger evidence).
 */
export function mergeBypass(existing: AlertCandidate[], bypass: AlertCandidate[]): AlertCandidate[] {
    const rank = {info: 0, warning: 1, critical: 2};
    const out = [...existing];
    for (const b of bypass) {
        const i = out.findIndex(c => c.kind === b.kind && c.personId === b.personId);
        if (i < 0) { out.push(b); continue; }
        const e = out[i];
        out[i] = {...e, severity: rank[b.severity] > rank[e.severity] ? b.severity : e.severity, details: {...b.details, ...e.details}};
    }
    return out;
}
