import { randomBytes } from 'node:crypto';
import { AppError } from '../../shared/src/errors.ts';
import type { ScopeAction } from '../../shared/src/router-scope.ts';
import { routerScopeOf } from './integration-config.ts';
import type { IntegrationStore } from './integration-db.ts';

/** At most this many tries per change; each one is guarded by the router's compare-and-swap on the base hash, so a repeat cannot double-apply. */
export const SCOPE_APPLY_ATTEMPTS = 3;
/** Router scope changes one installation may queue in 24 hours (adds and removes together). */
export const SCOPE_APPLIES_PER_DAY = 20;
/** A `sent` row with no live claim after this long was lost with its process: its outcome is unknown. */
export const SCOPE_SENT_STALE_SECONDS = 60;
/** Settled scope dispatch records are kept for this long (and the newest SCOPE_DISPATCH_KEEP always), then removed. */
export const SCOPE_DISPATCH_RETENTION_SECONDS = 30 * 86400;
export const SCOPE_DISPATCH_KEEP = 64;

export type ScopeApplyState = 'queued' | 'sent' | 'done' | 'refused' | 'unknown' | 'cancelled';
export interface ScopeApplyRow {
    id: string; action: ScopeAction; mac: string; person_id: string | null; requested_by: string; request_id: string | null;
    state: ScopeApplyState; error: string | null; attempts: number; generation: string; created_at: number; updated_at: number;
}
const ACTIVE = ['queued', 'sent', 'unknown'];

/**
 * Durable queue of router scope changes a parent asked for in the web UI. HTTP only persists the intent here; the automatic dispatch
 * loop sends it. A scope change is idempotent under the router's compare-and-swap and its present/absent refusals, so when delivery is
 * uncertain the answer is to re-read the router's scope (`observe`), never to trust or repeat the transport blindly.
 */
export class ScopeApplyStore {
    readonly store: IntegrationStore;
    readonly now: () => number;
    constructor(store: IntegrationStore, now = () => Math.floor(Date.now() / 1000)) { this.store = store; this.now = now; }
    enabled(): boolean { return this.store.config.scopeApply?.enabled === true; }
    /**
     * Enabled AND something can actually send: the manifest turns automatic dispatch on and its owner authorization is live right now (a
     * stopped or fenced service has `automatic_dispatch.enabled=0`). The parent flow asks the router only then; otherwise it keeps the manual path.
     */
    live(): boolean {
        return this.enabled() && this.store.config.dispatch?.enabled === true && this.store.get<{enabled: number}>('SELECT enabled FROM automatic_dispatch WHERE singleton=1')?.enabled === 1;
    }
    private atomic<T>(work: () => T): T { return this.store.db.isTransaction ? work() : this.store.transaction(work); }

    /** One active change per device. The same change again returns the existing row; the opposite one is refused until it settles. */
    queue(actor: {id: string}, input: {action: ScopeAction; mac: string; personId: string | null; requestId?: string | null}): {id: string; created: boolean} {
        if (!this.enabled()) throw new AppError(409, 'scope_apply_disabled');
        return this.atomic(() => {
            const now = this.now(), generation = this.store.config.router.generation;
            const active = this.store.get<ScopeApplyRow>(`SELECT * FROM scope_applies WHERE mac=? AND generation=? AND state IN (${ACTIVE.map(() => '?').join(',')})`, input.mac, generation, ...ACTIVE);
            if (active) {
                if (active.action !== input.action) throw new AppError(409, 'scope_apply_conflict');
                // A change that has not been sent yet belongs to whoever asked last: it is re-authorized against that admin when it is sent, so
                // handing it over keeps a second, authorized admin from being refused because of the first one's lost authority.
                if (active.state === 'queued') this.store.run('UPDATE scope_applies SET requested_by=?,person_id=?,request_id=COALESCE(?,request_id),updated_at=? WHERE id=?', actor.id, input.personId, input.requestId ?? null, now, active.id);
                return {id: active.id, created: false};
            }
            if (this.store.get<{n: number}>('SELECT count(*) n FROM scope_applies WHERE generation=? AND created_at>?', generation, now - 86400)!.n >= SCOPE_APPLIES_PER_DAY) {
                throw new AppError(429, 'scope_apply_limit', `At most ${SCOPE_APPLIES_PER_DAY} router changes can be queued in 24 hours.`);
            }
            const id = `scope_apply_${randomBytes(6).toString('hex')}`;
            this.store.run("INSERT INTO scope_applies(id,action,mac,person_id,requested_by,request_id,state,attempts,generation,created_at,updated_at) VALUES(?,?,?,?,?,?,'queued',0,?,?,?)",
                id, input.action, input.mac, input.personId, actor.id, input.requestId ?? null, generation, now, now);
            return {id, created: true};
        });
    }
    get(id: string): ScopeApplyRow | undefined { return this.store.get<ScopeApplyRow>('SELECT * FROM scope_applies WHERE id=?', id); }
    /** The newest change for a device in this installation, for the parent's status line. */
    latestFor(mac: string): ScopeApplyRow | undefined {
        return this.store.get<ScopeApplyRow>('SELECT * FROM scope_applies WHERE mac=? AND generation=? ORDER BY created_at DESC, rowid DESC LIMIT 1', mac, this.store.config.router.generation);
    }
    /** The oldest change waiting to be sent, or undefined. */
    nextQueued(): ScopeApplyRow | undefined {
        return this.store.get<ScopeApplyRow>("SELECT * FROM scope_applies WHERE state='queued' AND generation=? ORDER BY created_at, rowid LIMIT 1", this.store.config.router.generation);
    }
    /** Claims a queued change for one send. Must run inside the dispatch claim's transaction. */
    claim(id: string): ScopeApplyRow {
        const row = this.get(id), now = this.now();
        if (!row || row.state !== 'queued' || row.generation !== this.store.config.router.generation || row.attempts >= SCOPE_APPLY_ATTEMPTS) throw new AppError(409, 'scope_apply_not_queued');
        this.store.run("UPDATE scope_applies SET state='sent',attempts=attempts+1,updated_at=? WHERE id=? AND state='queued'", now, id);
        return {...row, state: 'sent', attempts: row.attempts + 1, updated_at: now};
    }
    /** The change is no longer authorized (or wanted): it is never sent. Only a waiting row can be cancelled. */
    cancel(id: string, code: string): void {
        this.store.run("UPDATE scope_applies SET state='cancelled',error=?,updated_at=? WHERE id=? AND state='queued'", code, this.now(), id);
    }
    /** The router replied: committed (`done`) or refused under its lock with a code (`refused`, nothing changed). */
    settleReply(id: string, reply: {ok: true} | {ok: false; code: string}): void {
        const now = this.now();
        if (reply.ok) this.store.run("UPDATE scope_applies SET state='done',error=NULL,updated_at=? WHERE id=? AND state='sent'", now, id);
        else this.store.run("UPDATE scope_applies SET state='refused',error=?,updated_at=? WHERE id=? AND state='sent'", reply.code, now, id);
    }
    /** No valid reply. Never delivered: back to the queue (or refused when the tries are spent). Possibly delivered: unknown until the scope is re-read. */
    settleTransport(id: string, delivery: 'not_delivered' | 'possible', code: string): void {
        const row = this.get(id);
        if (!row || row.state !== 'sent') return;
        const now = this.now(), safe = /^[a-z][a-z0-9_]{0,63}$/.test(code) ? code : 'router_unreachable';
        if (delivery === 'possible') this.store.run("UPDATE scope_applies SET state='unknown',error=?,updated_at=? WHERE id=?", safe, now, id);
        else if (row.attempts >= SCOPE_APPLY_ATTEMPTS) this.store.run("UPDATE scope_applies SET state='refused',error=?,updated_at=? WHERE id=?", safe, now, id);
        else this.store.run("UPDATE scope_applies SET state='queued',error=?,updated_at=? WHERE id=?", safe, now, id);
    }
    /**
     * Retention for the dispatch records a scope send leaves (one batch and one step each; nothing else references them). Only settled
     * (`spent` batch, `resolved` step) scope records older than the retention are removed, and the newest SCOPE_DISPATCH_KEEP stay. Nothing is
     * removed while a change of this router generation older than the cutoff is still queued, sent or unknown: the records of what was sent
     * are kept while its outcome is open. They do not stop a re-send (each send's batch digest covers a fresh random batch id); the row's
     * state and the router's compare-and-swap do. Rows of an earlier generation are never settled after a rebind, so they do not count.
     * `scope_applies` rows themselves are the audit trail and are never pruned.
     */
    prune(): number {
        const cutoff = this.now() - SCOPE_DISPATCH_RETENTION_SECONDS;
        return this.atomic(() => {
            if (this.store.get("SELECT id FROM scope_applies WHERE state IN ('queued','sent','unknown') AND generation=? AND created_at<=? LIMIT 1", this.store.config.router.generation, cutoff)) return 0;
            const old = this.store.all<{id: string}>(`SELECT b.id FROM dispatch_batches b JOIN dispatch_steps s ON s.batch_id=b.id AND s.ordinal=1
                WHERE s.kind='scope' AND s.state='resolved' AND b.state='spent' AND b.approved_at<=?
                AND b.id NOT IN (SELECT b2.id FROM dispatch_batches b2 JOIN dispatch_steps s2 ON s2.batch_id=b2.id AND s2.ordinal=1 WHERE s2.kind='scope' ORDER BY b2.approved_at DESC, b2.rowid DESC LIMIT ?)`, cutoff, SCOPE_DISPATCH_KEEP);
            for (const row of old) {
                this.store.run('DELETE FROM dispatch_steps WHERE batch_id=?', row.id);
                this.store.run('DELETE FROM dispatch_batches WHERE id=?', row.id);
            }
            return old.length;
        });
    }
    /** A `sent` row nobody is running any more (the process died mid-send): its outcome is unknown. */
    recoverStale(): void {
        this.store.run("UPDATE scope_applies SET state='unknown',error='scope_apply_interrupted',updated_at=? WHERE state='sent' AND updated_at<=?", this.now(), this.now() - SCOPE_SENT_STALE_SECONDS);
    }
    /**
     * Feed every clean router observation through here (inside the transaction that stores it), after the send it follows. A change whose
     * effect is visible is done, whatever the transport said. An unknown one that is not visible gets one more guarded try, then is refused.
     */
    observe(scope: readonly string[]): void {
        this.atomic(() => {
            const now = this.now(), generation = this.store.config.router.generation;
            for (const row of this.store.all<ScopeApplyRow>("SELECT * FROM scope_applies WHERE state IN ('queued','sent','unknown') AND generation=?", generation)) {
                const holds = row.action === 'add' ? scope.includes(row.mac) : !scope.includes(row.mac);
                // A `queued` change that already holds was made by someone else (an admin on the router): nothing left to send.
                if (holds) this.store.run("UPDATE scope_applies SET state='done',error=NULL,updated_at=? WHERE id=?", now, row.id);
                // Only an observation strictly after the unknown outcome can say the change did not land.
                else if (row.state === 'unknown' && row.updated_at < now) {
                    if (row.attempts < SCOPE_APPLY_ATTEMPTS) this.store.run("UPDATE scope_applies SET state='queued',updated_at=? WHERE id=?", now, row.id);
                    else this.store.run("UPDATE scope_applies SET state='refused',error='scope_apply_unconfirmed',updated_at=? WHERE id=?", now, row.id);
                }
            }
        });
    }
    /**
     * After an unenroll the router confirmed, take the device's address out of the router scope again (least privilege). Best effort: the
     * router refuses anything it must keep (floor, protected, still in a policy), and a refusal here never fails the settlement that called it.
     */
    queueRemoval(actorId: string, personId: string, mac: string, scope: readonly string[] | undefined): void {
        if (!this.enabled() || !scope || !scope.includes(mac) || this.store.config.protectedMacs.includes(mac) || routerScopeOf(this.store.config).includes(mac)) return;
        try { this.queue({id: actorId}, {action: 'remove', mac, personId}); } catch (error) { if (!(error instanceof AppError)) throw error; }
    }
}
