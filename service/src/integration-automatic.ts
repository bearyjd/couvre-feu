import { randomUUID } from 'node:crypto';
import { AppError } from '../../shared/src/errors.ts';
import { IntegrationWorker } from './integration-worker.ts';
import { scheduleAttempted } from './integration-schedule-admit.ts';

/** One serialized supervisor. Expiry of a local claim never permits another apply. */
export class AutomaticDispatch {
    readonly worker: IntegrationWorker;
    readonly owner: {token: string; epoch: number};
    private timer: ReturnType<typeof setTimeout> | null = null;
    private flight: Promise<void> | null = null;
    private stopped = false;
    private delay: number;
    /** Seconds the last cycle spent in the inventory poll; the next delay shortens by that much so observations stay on cadence. */
    private inventorySeconds = 0;
    /** Likewise for a scope send, which can hold the cycle up to its transport deadline. */
    private scopeSeconds = 0;
    constructor(worker: IntegrationWorker) {
        this.worker = worker;
        const {store, now} = worker, settings = store.config.dispatch;
        if (!settings?.enabled) throw new AppError(403, 'automatic_dispatch_disabled');
        this.delay = settings.pollSeconds;
        // Restart fences every older callback/permit but retains possible remote delivery.
        store.stopDispatch(now());
        this.owner = store.transaction(() => {
            const owner = {token: randomUUID(), epoch: store.integrationState().dispatch_epoch};
            store.run('INSERT INTO automatic_dispatch(singleton,epoch,owner_token,enabled) VALUES(1,?,?,1) ON CONFLICT(singleton) DO UPDATE SET epoch=excluded.epoch,owner_token=excluded.owner_token,enabled=1', owner.epoch, owner.token);
            store.run("INSERT INTO audit(actor_id,action,timestamp,outcome) VALUES('operator','automatic_dispatch_enabled',?,'manifest_bound_epoch')", now());
            return owner;
        });
    }
    private authorized(): boolean {
        const store = this.worker.store;
        const state = store.get<{enabled: number; owner_token: string; epoch: number}>('SELECT * FROM automatic_dispatch WHERE singleton=1');
        return !this.stopped && !!state?.enabled && state.owner_token === this.owner.token && state.epoch === this.owner.epoch && store.integrationState().dispatch_epoch === this.owner.epoch;
    }
    /** Useful for supervision and deterministic tests; concurrent ticks share one flight. */
    tick(): Promise<void> {
        if (this.flight) return this.flight;
        const flight = this.cycle().finally(() => { if (this.flight === flight) this.flight = null; });
        this.flight = flight;
        return flight;
    }
    private async cycle(): Promise<void> {
        if (!this.authorized()) return;
        const {store, policy} = this.worker;
        let active = store.integrationState().active_operation_id;
        // Inventory first, only while nothing is in flight and on its own cadence. It cannot fail the cycle: pollInventory records
        // every outcome in inventory_state alone.
        if (!active && this.worker.inventory.due(this.worker.now())) {
            const began = this.worker.now();
            await this.worker.pollInventory(this.owner);
            this.inventorySeconds = Math.max(0, this.worker.now() - began);
            if (!this.authorized()) return;
        }
        const rpc = active ? store.get<{attempt_count: number}>('SELECT attempt_count FROM operation_rpc WHERE operation_id=?', active) : null;
        // S2a, flag on (else false, no read): a schedule claim recorded by its apply step alone still reads its own receipt and is never re-applied.
        const claimed = Boolean(rpc?.attempt_count) || (active !== null && scheduleAttempted(store, active));
        await this.worker.executeAutomatic(claimed ? 'receipt' : 'observe', this.owner, claimed ? active! : undefined);
        if (!this.authorized() || !policy.fresh()) return;
        active = store.integrationState().active_operation_id;
        const pending = active ? store.get<{phase: string; attempt_count: number}>('SELECT phase,attempt_count FROM operation_rpc WHERE operation_id=?', active) : null;
        if (pending?.phase === 'queued' && pending.attempt_count === 0 && !scheduleAttempted(store, active!)) await this.worker.executeAutomatic('apply', this.owner, active!);
        // Web-managed router scope (flag scopeApply, off): one queued change per cycle, only with nothing else in flight.
        if (this.authorized() && !store.integrationState().active_operation_id) {
            const began = this.worker.now();
            await this.worker.applyNextScope(this.owner);
            this.scopeSeconds = Math.max(0, this.worker.now() - began);
        }
    }
    /**
     * Seconds until the next cycle. After a failure the backoff doubles. Otherwise the cycle is kept to the poll cadence by subtracting the time an
     * inventory poll took: poll + inventory + observe must not stretch the gap between observations past the 30 s freshness window.
     */
    nextDelaySeconds(): number {
        const settings = this.worker.store.config.dispatch!, spent = this.inventorySeconds + this.scopeSeconds;
        this.inventorySeconds = 0; this.scopeSeconds = 0;
        if (this.worker.store.integrationState().observation_error) return this.delay = Math.min(settings.maxBackoffSeconds, this.delay * 2);
        this.delay = settings.pollSeconds;
        return Math.max(0, settings.pollSeconds - spent);
    }
    start(): void {
        if (this.timer || this.stopped) return;
        const poll = async () => {
            this.timer = null;
            try { await this.tick(); }
            catch (error) {
                // A race/fence is local, sanitized evidence. Never retry an apply here.
                if (this.authorized()) this.worker.store.run('UPDATE integration_state SET observation_error=? WHERE singleton=1', error instanceof AppError ? error.code : 'automatic_dispatch_failed');
            }
            if (!this.authorized()) return;
            this.timer = setTimeout(poll, this.nextDelaySeconds() * 1000);
        };
        this.timer = setTimeout(poll, 0);
    }
    /** Waits for the bounded local invocation; this is not proof of remote drain. */
    async stop(): Promise<void> {
        const authorized = this.authorized();
        this.stopped = true;
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        if (authorized) this.worker.store.stopDispatch(this.worker.now());
        await this.flight;
    }
}
