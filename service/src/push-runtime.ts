import type { IntegrationConfig } from './integration-config.ts';
import type { IntegrationStore } from './integration-db.ts';
import { digestTick, inQuietHours, latestDigestSlot } from './digest.ts';
import type { DigestStateStore } from './digest.ts';
import { NtfyPush, ntfySettings, safeLog } from './push-sender.ts';
import type { DigestCounts, PushEnv, PushOptions, PushResult } from './push-sender.ts';
import type { BlockedWeek } from './digest-blocked.ts';

export const NOTIFY_POLL_MS = 60000;
/** Shutdown waits for a pass in flight at most this long (the service unit allows 30 s to stop). */
export const STOP_WAIT_MS = 2000;
/** Low-urgency alert kinds held during quiet hours (21:00 to 07:00 New York, owner decision D3). Every other kind, including any added later, is urgent and pushes at any hour. */
export const HELD_KINDS = ['time_request_pending', 'repeated_blocked_attempts'] as const;
// The held test uses only the immutable `kind`. A kind may be held only if its severity never rises while the alert is open: a severity-based
// split (filter_drift can go info -> warning on the same id) would let a row fall between the two watermarks. See docs/service-contract.md.
const HELD_SQL = HELD_KINDS.map(k => `'${k}'`).join(',');
const IS_HELD = `kind IN (${HELD_SQL})`;
type Db = Pick<IntegrationStore, 'run' | 'get'>;
const UPSERT = 'INSERT INTO notify_state(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value';

/** When each real send last succeeded and last failed (epoch seconds), kept in notify_state. Numbers only: never a reason, URL or topic. */
const OUTCOME_KEYS = {alert: {sentAt: 'last_alert_sent_at', failedAt: 'last_alert_failed_at'}, digest: {sentAt: 'last_digest_sent_at', failedAt: 'last_digest_failed_at'}} as const;
export interface LastOutcome { sentAt: number | null; failedAt: number | null }
export interface LastOutcomes { alert: LastOutcome; digest: LastOutcome }
/** A missing table (nothing ever ran) or a read error is null, never a failed request. */
export function lastOutcomes(db?: Pick<IntegrationStore, 'get'>): LastOutcomes {
    const read = (key: string): number | null => {
        try { return db?.get<{value: number}>('SELECT value FROM notify_state WHERE key=?', key)?.value ?? null; } catch { return null; }
    };
    const of = (keys: {sentAt: string; failedAt: string}): LastOutcome => ({sentAt: read(keys.sentAt), failedAt: read(keys.failedAt)});
    return {alert: of(OUTCOME_KEYS.alert), digest: of(OUTCOME_KEYS.digest)};
}

/** Created only when push is on, so a flag-off service does no extra database work. */
function stateStore(db: Db, key: string): DigestStateStore & {exists(): boolean} {
    db.run('CREATE TABLE IF NOT EXISTS notify_state (key TEXT PRIMARY KEY, value INTEGER NOT NULL) STRICT');
    const read = () => db.get<{value: number}>('SELECT value FROM notify_state WHERE key=?', key)?.value;
    return {exists: () => read() !== undefined, read: () => read() ?? 0, write: value => { db.run(UPSERT, key, value); }};
}

/** Numbers only: requests made, grants approved and pause operations in the window. No ids, names or text are selected. */
export function weeklyCounts(db: Pick<IntegrationStore, 'get'>, from: number, to: number, blocked?: (slot: number) => BlockedWeek, log?: (line: string) => unknown): DigestCounts {
    const n = (sql: string) => db.get<{n: number}>(sql, from, to)!.n;
    return {
        requests: n('SELECT count(*) n FROM time_requests WHERE created_at > ? AND created_at <= ?'),
        grants: n("SELECT count(*) n FROM time_requests WHERE state='approved' AND decided_at > ? AND decided_at <= ?"),
        pauses: n("SELECT count(*) n FROM operations WHERE action IN ('pause','pause_all') AND state IN ('pending','confirmed','unknown') AND created_at > ? AND created_at <= ?"),
        ...blockedPart(blocked, to, log)};
}
/** Counts failing or unreadable must never cost the digest: the line is simply left out. */
function blockedPart(blocked: ((slot: number) => BlockedWeek) | undefined, slot: number, log?: (line: string) => unknown): {blocked?: BlockedWeek} {
    if (!blocked) return {};
    try { return {blocked: blocked(slot)}; } catch { log?.('digest_blocked_failed\n'); return {}; }
}

export interface Notifications { tick(): Promise<void>; stop(): Promise<void> }
/** `blocked` reads the household week from the counts store; it is used only when contentFilter.counts.enabled is also true. */
export interface NotificationDeps { env?: PushEnv; options?: PushOptions; now?: () => number; slot?: (epoch: number) => number; blocked?: (slot: number) => BlockedWeek }
/** Setup errors with these fixed codes (from ntfySettings) may be named in the log; anything else is logged by tag only. */
const SETTING_CODE = /^(invalid_ntfy_(url|topic|token)|ntfy_token_requires_https)$/;

/**
 * Starts the push watcher and (if digest.enabled) the weekly digest. Returns null, creating no timer, table or connection, unless push.enabled.
 * Any initialisation failure (bad ntfy settings, unreadable state) is logged as a fixed tag and leaves notifications disabled: it never blocks policy startup.
 * Afterwards nothing here can throw into request handling: every pass is caught. Recipients are whoever holds the private ntfy topic; keep it to admins.
 */
export function startNotifications(config: IntegrationConfig, store: Db, deps: NotificationDeps = {}): Notifications | null {
    if (config.push?.enabled !== true) return null;
    const sink = deps.options?.log ?? ((line: string) => process.stderr.write(line));
    // Reporting a problem must never be a second problem.
    const log = safeLog(sink);
    try { return begin(config, store, deps, log); } catch (error) {
        const code = error instanceof Error ? error.message : '';
        log(SETTING_CODE.test(code) ? `notifications_disabled ${code}\n` : 'notifications_init_failed\n');
        return null;
    }
}

function begin(config: IntegrationConfig, store: Db, deps: NotificationDeps, log: (line: string) => unknown): Notifications {
    const push = new NtfyPush(ntfySettings(deps.env ?? process.env), config.origin, {...deps.options, log});
    const now = deps.now ?? (() => Math.floor(Date.now() / 1000)), slotOf = deps.slot ?? latestDigestSlot, digestOn = config.digest?.enabled === true, blockedOn = digestOn && config.contentFilter !== undefined && config.contentFilter.mode !== 'off' && config.contentFilter.counts?.enabled === true;
    const alerts = stateStore(store, 'alert_push_id'), held = stateStore(store, 'alert_held_push_id'), digest = digestOn ? stateStore(store, 'digest_slot') : null;
    // First enable starts from now: no backlog of old alerts and no catch-up digest for the week before. (Turning push or digest off and on again later keeps the old marks, so it sends one backlog push and one catch-up digest.)
    if (!alerts.exists()) alerts.write(store.get<{m: number}>('SELECT COALESCE(MAX(id),0) m FROM parent_alerts')!.m);
    // Upgrade: installs that predate the held mark start it where the urgent mark is, so the old backlog is not replayed.
    if (!held.exists()) held.write(alerts.read());
    if (digest && !digest.exists()) digest.write(slotOf(now()));
    const top = (last: number, held: boolean) => store.get<{m: number | null}>(`SELECT MAX(id) m FROM parent_alerts WHERE id > ? AND state='open' AND ${held ? '' : 'NOT '}${IS_HELD}`, last)!.m;
    const heldLogged = {top: 0};
    // The newest held alert this process has pushed. It is remembered apart from the stored mark, so a mark that cannot be written
    // does not repeat the push on every pass. Lost on restart, where the held alert is pushed once more (delivery is at least once).
    let heldPushed = 0;
    // Display only, so a failure here is logged and swallowed: it must never stop or repeat a send or touch a mark. A send cut off by shutdown is not a failure.
    const record = (kind: keyof LastOutcomes, result: PushResult): PushResult => {
        if (result.ok || (result.reason !== 'aborted' && result.reason !== 'not_sent')) {
            try { store.run(UPSERT, OUTCOME_KEYS[kind][result.ok ? 'sentAt' : 'failedAt'], now()); } catch { log('push_outcome_write_failed\n'); }
        }
        return result;
    };
    // Two marks over disjoint kind sets, so neither can pass an alert it has not pushed. Held kinds are looked at only outside quiet hours; one push covers whatever is pending.
    const alertPass = async () => {
        const urgentTop = top(alerts.read(), false);
        // The held side must never block an urgent push: if the quiet-hours check or the held query throws, nothing is released this pass
        // (the held mark does not move, so the alert is looked at again next pass) and the urgent push below still goes out.
        let releasable: number | null = null;
        // Save a mark that could not be written after its push. A failure here only means it is tried again next pass.
        try { if (heldPushed > held.read()) held.write(heldPushed); } catch { log('push_held_mark_unsaved\n'); }
        try {
            const quiet = inQuietHours(now()), heldTop = top(Math.max(held.read(), heldPushed), true);
            releasable = quiet ? null : heldTop;
            if (quiet && heldTop !== null && heldLogged.top !== heldTop) { heldLogged.top = heldTop; log('push_alert_held quiet_hours\n'); }
        } catch { log('push_held_pass_failed\n'); }
        if (urgentTop === null && releasable === null) return;
        if (!record('alert', await push.send({kind: 'alert'}, shutdown.signal)).ok) return;
        if (releasable !== null) heldPushed = releasable;
        if (urgentTop !== null) alerts.write(urgentTop);
        if (releasable !== null) held.write(releasable);
    };
    const deferralLogged = {slot: 0};
    let flight: Promise<void> | null = null;
    const shutdown = new AbortController();
    const pass = async () => {
        try { await alertPass(); } catch { log('push_alert_pass_failed\n'); }
        try { if (digest && !shutdown.signal.aborted) await digestTick({now, slot: slotOf, counts: (from, to) => weeklyCounts(store, from, to, blockedOn ? deps.blocked : undefined, log), send: async m => record('digest', await push.send(m, shutdown.signal)), state: digest, log, deferralLogged}); } catch { log('digest_pass_failed\n'); }
    };
    const tick = (): Promise<void> => {
        if (flight) return flight;
        // Never rejects: the interval discards this promise, and an unhandled rejection can end the process.
        const current = pass().catch(() => undefined).finally(() => { if (flight === current) flight = null; });
        flight = current;
        return current;
    };
    const timer = setInterval(() => { void tick(); }, NOTIFY_POLL_MS);
    timer.unref();
    // Aborts sends in flight and waits for the pass at most STOP_WAIT_MS, so shutdown cannot outlast the service unit's stop timeout.
    return {tick, stop: async () => {
        clearInterval(timer); shutdown.abort();
        let wait: ReturnType<typeof setTimeout> | undefined;
        const bound = new Promise<void>(resolve => { wait = setTimeout(resolve, STOP_WAIT_MS); wait.unref(); });
        try { await Promise.race([flight ?? Promise.resolve(), bound]); } finally { clearTimeout(wait); }
    }};
}
