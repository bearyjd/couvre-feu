import { randomUUID } from 'node:crypto';
import { object } from '../../shared/src/json.ts';
import { AppError } from '../../shared/src/errors.ts';
import { sha256, exactHealthy, exactReceipt, normalizeObservation } from '../../shared/src/router-rpc.ts';
import type { RPCObservation } from '../../shared/src/router-rpc.ts';
import { healthyConfirmation, policyJSON } from '../../shared/src/router-schema.ts';
import { IntegrationStore } from './integration-db.ts';
import { IntegrationPolicy } from './integration-policy.ts';
import { ActivityStore } from './activity-store.ts';
import type { RouterActivity } from '../../shared/src/router-activity.ts';
import { routerScopeOf } from './integration-config.ts';
import { ScopeTracker } from './integration-scope.ts';
import { ParentAlerts } from './parent-alerts.ts';
import { DEFAULT_INVENTORY_RETENTION_DAYS, InventoryStore, dropDecisionOnEnrol, inventoryFailureLabel } from './inventory-store.ts';
import type { RouterInventory } from '../../shared/src/router-inventory.ts';
import type { IntegrationConfig } from './integration-config.ts';
import { PRE_WRITE_REJECTIONS, validateManagedPolicy } from './integration-children.ts';
import { RouterTransportError } from './router-transport.ts';
import { ScopeApplyStore } from './integration-scope-apply.ts';
import type { ScopeApplyRow } from './integration-scope-apply.ts';
import type { ScopeChange } from '../../shared/src/router-scope.ts';
import type { AsyncRouter, DispatchKind, FrozenInvocation, MayResend } from './router-transport.ts';
import type { IntegrationOperation } from './integration-policy.ts';
// Roadmap item 2, S2a (flag schedules.editable, off; unverified on this router): every use below is gated on the flag and adds lines only.
import { refuseInadmissibleSchedule, scheduleAttempted, scheduleClaimRefusal } from './integration-schedule-admit.ts';
import { lateScheduleApply, runScheduleDispatch, scheduleOperationActive } from './integration-schedule-dispatch.ts';
import { withFixedErrorCodes } from './integration-router-codes.ts';
import { schedulesInDatabase } from './integration-schedule-store.ts';

export interface PreparedDispatch {
    version: 1; targetDigest: string; manifestDigest: string; generation: string; dispatchEpoch: number;
    preparedAt: number; expiresAt: number; invocation: FrozenInvocation; script: string; scriptSha256: string;
}
function quoted(s: string): string { return "'" + s.replace(/'/g, "'\\''") + "'"; }
/** v1 manifests (no routerScope) keep the exact single-MAC header line; a declared scope lists every allowed MAC. */
const scopeLine = (c: IntegrationConfig) => c.routerScope ? `# Allowed MACs: ${routerScopeOf(c).join(',')}` : `# Allowed MAC: ${c.person.device.mac}`;
function renderScript(plan: Omit<PreparedDispatch, 'script' | 'scriptSha256'>, config: IntegrationConfig): string {
    const i = plan.invocation;
    return `# Couvre-feu finite invocation, version 1\n# Target digest: ${plan.targetDigest}\n# Manifest digest: ${plan.manifestDigest}\n# Installation generation: ${plan.generation}\n${scopeLine(config)}\n# Dispatch epoch: ${plan.dispatchEpoch}\n# Expires at: ${plan.expiresAt}\n# Kind: ${i.kind}; operation: ${i.operationId ?? 'none'}\n# Request digest: ${i.requestDigest}\n# Exactly one attempt; bounded ${i.deadlineMs}ms, stdout 131072 bytes, stderr 16384 bytes.\n# Abort on changed configuration/base, unsafe identity, timeout, or invalid response.\n# No automatic rollback/retry. Unknown delivery requires separately approved receipt or generation fence.\n# Review artifact: the dispatcher invokes this argv with shell=false and the exact stdin below.\n${[i.executable, ...i.argv].map(quoted).join(' ')}${i.stdin ? " <<'CF_RPC_INPUT'\n" + i.stdin + 'CF_RPC_INPUT\n' : ' < /dev/null\n'}`;
}
export class IntegrationWorker {
    readonly store: IntegrationStore;
    readonly router: AsyncRouter;
    readonly policy: IntegrationPolicy;
    readonly activity: ActivityStore;
    readonly scope: ScopeTracker;
    readonly scopeApplies: ScopeApplyStore;
    readonly inventory: InventoryStore;
    readonly now: () => number;
    constructor(store: IntegrationStore, router: AsyncRouter, now = () => Math.floor(Date.now() / 1000), inventoryRetentionDays = DEFAULT_INVENTORY_RETENTION_DAYS) {
        this.store = store; this.router = router; this.now = now; this.policy = new IntegrationPolicy(store, now);
        this.activity = new ActivityStore(store, {now, provenance: store.config.provenance});
        const alerts = new ParentAlerts(store, null, now);
        this.scope = new ScopeTracker(store, alerts, now);
        this.scopeApplies = new ScopeApplyStore(store, now);
        this.inventory = new InventoryStore(store, alerts, now, inventoryRetentionDays);
    }
    /** Preparing a review artifact performs no network call and grants no authorization. */
    prepare(kind: DispatchKind, operationId?: string, scope?: ScopeChange): PreparedDispatch {
        if ((kind === 'apply' || kind === 'receipt') && !operationId) throw new AppError(400, 'operation_id_required');
        if ((kind === 'scope') !== (scope !== undefined)) throw new AppError(400, 'scope_change_required');
        if (kind === 'receipt' && !this.store.get('SELECT id FROM operations WHERE id=?', operationId!)) throw new AppError(404, 'operation_not_found');
        // S2a, flag on: an active schedule operation whose rows do not bind is settled (failed) before its envelope is read.
        if (kind === 'apply') refuseInadmissibleSchedule(this.store, operationId, this.now());
        const invocation = this.router.invocation(kind, kind === 'apply' ? this.policy.envelope(operationId!) : undefined, kind === 'receipt' ? operationId : undefined, scope);
        const c = this.store.config, now = this.now();
        const base: Omit<PreparedDispatch, 'script' | 'scriptSha256'> = {version: 1, targetDigest: c.targetDigest, manifestDigest: c.manifestDigest,
            generation: c.router.generation, dispatchEpoch: this.store.integrationState().dispatch_epoch, preparedAt: now, expiresAt: now + 900, invocation};
        const script = renderScript(base, c);
        return {...base, script, scriptSha256: sha256(script)};
    }
    private validate(plan: PreparedDispatch): FrozenInvocation {
        object(plan, ['version', 'targetDigest', 'manifestDigest', 'generation', 'dispatchEpoch', 'preparedAt', 'expiresAt', 'invocation', 'script', 'scriptSha256']);
        const c = this.store.config, s = this.store.integrationState();
        if (sha256(plan.script) !== plan.scriptSha256) throw new AppError(409, 'dispatch_script_changed');
        if (plan.version !== 1 || plan.targetDigest !== c.targetDigest || plan.manifestDigest !== c.manifestDigest || plan.generation !== c.router.generation || plan.dispatchEpoch !== s.dispatch_epoch || !Number.isSafeInteger(plan.preparedAt) || !Number.isSafeInteger(plan.expiresAt) || plan.preparedAt > this.now() || plan.expiresAt <= this.now() || plan.expiresAt - plan.preparedAt !== 900) throw new AppError(409, 'dispatch_plan_stale_or_changed');
        const i = plan.invocation;
        object(i, ['executable', 'argv', 'stdin', 'deadlineMs', 'kind', 'operationId', 'requestDigest'], ['scope']);
        const expected = this.router.invocation(i.kind, i.kind === 'apply' ? this.policy.envelope(i.operationId!) : undefined, i.kind === 'receipt' ? i.operationId! : undefined, i.scope);
        if (JSON.stringify(expected) !== JSON.stringify(i)) throw new AppError(409, 'dispatch_invocation_changed');
        const {script: _script, scriptSha256: _digest, ...base} = plan;
        if (renderScript(base, c) !== plan.script) throw new AppError(409, 'dispatch_script_changed');
        return i;
    }
    /** This CLI-only method consumes one exact permit durably before any possible spawn. */
    async execute(plan: PreparedDispatch, approvedSha: string): Promise<void> {
        if (typeof approvedSha !== 'string' || !/^[a-f0-9]{64}$/.test(approvedSha) || plan.scriptSha256 !== approvedSha || sha256(plan.script) !== approvedSha) throw new AppError(403, 'exact_operator_approval_required');
        await this.run(plan, null);
    }
    /** Only a live manifest-bound owner session can authorize generated invocations. */
    async executeAutomatic(kind: DispatchKind, owner: {token: string; epoch: number}, operationId?: string): Promise<void> {
        // Activity polling is a separate permit type that is only wired to the operator-approved path; a scope change has its own entry point.
        if (kind === 'activity') throw new AppError(403, 'activity_requires_operator_permit');
        if (kind === 'scope') throw new AppError(403, 'scope_requires_queued_change');
        await this.run(this.prepare(kind, operationId), owner);
    }
    /**
     * Sends the oldest queued scope change, at most one per call, only from a fresh clean observation that already carries the router's scope
     * and with nothing in flight. The change's base is that observed scope hash: the router refuses (compare-and-swap) anything newer, so a
     * stale or replayed send cannot widen what a parent did not ask for. Never throws into the cycle: a refused claim leaves the row queued.
     */
    async applyNextScope(owner: {token: string; epoch: number}): Promise<void> {
        const applies = this.scopeApplies;
        if (!applies.enabled()) return;
        try {
            applies.recoverStale();
            const row = applies.nextQueued(), o = this.store.observation().value;
            if (!row || !o || !this.policy.fresh() || this.store.integrationState().active_operation_id || o.errors.length > 0 || !o.scope || !o.scopeSha) return;
            await this.run(this.prepare('scope', undefined, {id: row.id, action: row.action, mac: row.mac, base: o.scopeSha}), owner);
        } catch { /* the row stays queued (or unknown) and the next cycle decides again; nothing here may fail the observation loop */ }
    }
    /**
     * One inventory poll inside the dispatch loop. Whatever happens (refused claim, transport failure, bad reply, fence) is recorded in
     * inventory_state only: it never throws into the cycle, never writes observation_error and never touches dispatch_stopped.
     */
    async pollInventory(owner: {token: string; epoch: number}): Promise<void> {
        try {
            this.inventory.recordAttempt(this.now());
            await this.executeAutomatic('inventory', owner);
        } catch (error) {
            // A transport failure is the router's; anything else (a refused claim, a fence, a local fault) says the poll did not run.
            const label = error instanceof RouterTransportError ? inventoryFailureLabel(error.code)
                : `inventory_not_run:${(error instanceof AppError ? error.code : 'internal_error').replace(/[^a-z0-9_]/g, '_').slice(0, 64)}`;
            try { this.inventory.recordFailure(label); } catch { /* the store itself is unavailable; the next cycle's own work reports it */ }
        }
    }
    private async run(plan: PreparedDispatch, owner: {token: string; epoch: number} | null): Promise<void> {
        // S2a, flag on: admission in its own committed transaction, before validate(plan) reads the envelope.
        refuseInadmissibleSchedule(this.store, plan?.invocation?.kind === 'apply' ? plan.invocation.operationId : null, this.now());
        const invocation = this.validate(plan);
        // Inventory has no operator-approved form: it is a generated, finite, read-only poll under a live owner session.
        if (invocation.kind === 'inventory' && !owner) throw new AppError(403, 'inventory_requires_automatic_permit');
        // A scope change likewise exists only as a generated send for one queued row.
        if (invocation.kind === 'scope' && !owner) throw new AppError(403, 'scope_requires_automatic_permit');
        const batchId = randomUUID(), token = randomUUID(), epoch = plan.dispatchEpoch, now = this.now(), lease = now + (invocation.kind === 'inventory' ? 10 : 17);
        const invocationDigest = owner ? sha256(plan.script + '\n' + batchId) : plan.scriptSha256;
        let scheduleRefusal: string | null = null;
        this.store.transaction(() => {
            this.store.assertIdentity();
            // S2a, flag on (else null, no read): admission and the S6 TTL again inside the claim, BEFORE validate(plan) reads the envelope, so
            // rows lost or malformed since the pre-claim check are settled here too; the refusal commits, then is thrown.
            if ((scheduleRefusal = scheduleClaimRefusal(this.store, plan?.invocation?.kind === 'apply' ? plan.invocation.operationId : null, now))) return;
            this.validate(plan);
            const automatic = this.store.get<{enabled: number; epoch: number; owner_token: string}>('SELECT * FROM automatic_dispatch WHERE singleton=1');
            if (owner ? !this.store.config.dispatch?.enabled || !automatic?.enabled || automatic.epoch !== owner.epoch || owner.epoch !== epoch || automatic.owner_token !== owner.token : automatic?.enabled) throw new AppError(409, 'automatic_dispatch_authority_required');
            if (this.store.get('SELECT id FROM dispatch_batches WHERE script_sha256=?', invocationDigest)) throw new AppError(409, 'dispatch_permit_already_consumed');
            // An expired local lease authorizes a read-only inspection, never an apply retry.
            if (this.store.get("SELECT batch_id FROM dispatch_steps WHERE state='consumed' AND lease_until>? LIMIT 1", now)) throw new AppError(409, 'dispatch_in_progress');
            this.store.run("UPDATE dispatch_steps SET state='uncertain' WHERE state='consumed' AND lease_until<=?", now);
            if (invocation.kind === 'apply') {
                const id = invocation.operationId!, op = this.store.get<IntegrationOperation>('SELECT * FROM operations WHERE id=?', id);
                const rpc = this.store.get<{phase: string; attempt_count: number}>('SELECT * FROM operation_rpc WHERE operation_id=?', id);
                if (!op || !rpc || rpc.phase !== 'queued' || rpc.attempt_count !== 0 || op.state !== 'pending' || this.store.integrationState().active_operation_id !== id || scheduleAttempted(this.store, id)) throw new AppError(409, 'operation_dispatch_not_eligible');
                if (!this.applyAllowed(op, Boolean(owner))) {
                    this.updateOperation(id, 'failed', 'actor_permission_changed_before_dispatch');
                    this.store.run("UPDATE operation_rpc SET phase='resolved' WHERE operation_id=?", id);
                    this.store.run('UPDATE integration_state SET active_operation_id=NULL WHERE singleton=1');
                    return;
                }
                if (!this.policy.fresh()) throw new AppError(503, 'approved_router_observation_required');
                const o = this.store.observation().value!, e = this.policy.envelope(id);
                if (o.generation !== e.generation || o.acceptedPolicy.revision !== e.expected_revision || o.policyDigest !== e.expected_digest || o.errors.length || !healthyConfirmation(o.status, o.acceptedPolicy, o.routerTime)) throw new AppError(409, 'router_base_or_runtime_changed');
                this.store.run("UPDATE operation_rpc SET phase='claimed',claim_token=?,claim_epoch=?,lease_until=?,attempt_count=1,delivery='possible' WHERE operation_id=?", token, epoch, now + 17, id);
                this.store.run("UPDATE operations SET error='awaiting_exact_router_receipt',updated_at=? WHERE id=?", now, id);
            }
            // A cancelled change commits its cancellation and sends nothing (no batch is created).
            if (invocation.kind === 'scope' && !this.claimScope(invocation)) return;
            this.store.run("INSERT INTO dispatch_batches(id,script_sha256,target_digest,generation,dispatch_epoch,approved_at,expires_at,state) VALUES(?,?,?,?,?,?,?,'running')", batchId, invocationDigest, plan.targetDigest, plan.generation, epoch, now, plan.expiresAt);
            this.store.run("INSERT INTO dispatch_steps(batch_id,ordinal,operation_id,kind,request_digest,argv_json,stdin_text,deadline_ms,state,claim_token,lease_until) VALUES(?,1,?,?,?,?,?,?,'consumed',?,?)", batchId, invocation.operationId, invocation.kind, invocation.requestDigest, JSON.stringify(invocation.argv), invocation.stdin, invocation.deadlineMs, token, lease);
            // Inventory is a side read and a scope change a side write that settles on its own row: neither moves the dispatch fence.
            if (invocation.kind !== 'inventory' && invocation.kind !== 'scope') this.store.run('UPDATE integration_state SET dispatch_stopped=0 WHERE singleton=1');
            if (invocation.kind === 'scope') this.store.run("INSERT INTO audit(actor_id,action,timestamp,outcome) VALUES('operator','automatic_scope_apply',?,?)", now, `${invocation.scope!.id}:claimed_once`);
            else if (owner && invocation.kind !== 'apply') {
                this.store.run('INSERT INTO automatic_read_polls(batch_id) VALUES(?)', batchId);
                if (invocation.kind !== 'inventory') this.store.run(`INSERT INTO automatic_read_summary(kind,dispatch_count,dispatched_at,outcome) VALUES(?,1,?,'claimed_once')
                    ON CONFLICT(kind) DO UPDATE SET dispatch_count=dispatch_count+1,dispatched_at=excluded.dispatched_at,outcome=excluded.outcome`, invocation.kind, now);
            } else if (owner) this.store.run("INSERT INTO audit(actor_id,operation_id,action,timestamp,outcome) VALUES('operator',?,?,?,'claimed_once')", invocation.operationId, 'automatic_apply', now);
        });
        if (scheduleRefusal) throw new AppError(409, scheduleRefusal);
        if (!this.store.get('SELECT id FROM dispatch_batches WHERE id=?', batchId)) return;
        if (invocation.kind === 'activity') { await this.runActivity(batchId, token, epoch, invocation); return; }
        if (invocation.kind === 'inventory') { await this.runInventory(batchId, token, epoch, invocation); return; }
        if (invocation.kind === 'scope') { await this.runScope(batchId, token, epoch, invocation, this.resendGate(invocation, epoch, true)); return; }
        // S2a, flag on and a schedule operation active: the transport keeps the observation and the schedule settlement decides.
        if (scheduleOperationActive(this.store)) { await runScheduleDispatch(this, batchId, token, epoch, invocation, this.resendGate(invocation, epoch, Boolean(owner))); return; }
        // A crash here is deliberately possible delivery. Restart must not replay the operation.
        try {
            if (this.store.db.isTransaction) throw new Error('network_inside_transaction');
            const o = normalizeObservation(await this.router.invoke(invocation, this.resendGate(invocation, epoch, Boolean(owner))), {protectedMacs: this.store.config.protectedMacs, floor: routerScopeOf(this.store.config)});
            if (o.generation !== this.store.config.router.generation) throw new RouterTransportError('router_generation_changed');
            if (lateScheduleApply(this.store, o)) throw new RouterTransportError('router_late_schedule_apply');
            try { validateManagedPolicy(o.acceptedPolicy, this.store.config, this.store); }
            catch (error) { throw new RouterTransportError(error instanceof AppError && error.code === 'router_policy_foreign' ? 'router_policy_foreign' : 'router_observation_invalid'); }
            if (o.routerTime > this.now() + 1 || this.now() - o.routerTime > 30) throw new RouterTransportError('router_clock_or_observation_stale');
            this.finish(batchId, token, epoch, invocation, o, null);
        } catch (error) {
            const failure = error instanceof RouterTransportError ? error : new RouterTransportError('router_observation_invalid');
            this.finish(batchId, token, epoch, invocation, null, failure);
        }
    }
    /** Read-only counters: never touches the policy observation, receipts or active operation. Ingest filters to enrolled children. */
    private async runActivity(batchId: string, token: string, epoch: number, invocation: FrozenInvocation): Promise<void> {
        let activity: RouterActivity | null = null, failure: RouterTransportError | null = null;
        try {
            if (this.store.db.isTransaction) throw new Error('network_inside_transaction');
            activity = await this.router.invokeActivity(invocation);
        } catch (error) { failure = error instanceof RouterTransportError ? error : new RouterTransportError('router_activity_invalid'); }
        this.store.transaction(() => {
            const s = this.store.integrationState(), step = this.store.get<{claim_token: string; state: string; lease_until: number}>('SELECT claim_token,state,lease_until FROM dispatch_steps WHERE batch_id=? AND ordinal=1', batchId);
            if (!step || step.claim_token !== token || step.state !== 'consumed' || s.dispatch_epoch !== epoch || s.generation !== this.store.config.router.generation || s.dispatch_stopped || step.lease_until < this.now()) return;
            let code = failure?.code ?? null;
            if (activity) {
                try { code = this.activity.ingest(activity, this.now()).skipped; } catch { code = 'router_activity_invalid'; }
            }
            this.store.run('UPDATE dispatch_steps SET state=? WHERE batch_id=? AND ordinal=1 AND claim_token=?', failure ? 'uncertain' : 'resolved', batchId, token);
            this.store.run("UPDATE dispatch_batches SET state='spent' WHERE id=?", batchId);
            this.store.run('INSERT INTO audit(actor_id,action,timestamp,outcome) VALUES(?,?,?,?)', 'operator', 'activity_poll', this.now(), code ?? 'ingested');
            this.store.run('UPDATE integration_state SET dispatch_stopped=1 WHERE singleton=1');
        });
    }
    /** The actor must (still) manage EVERY child the operation names, and every one must still exist; the representative alone proves nothing.
     * This holds for an operator-approved dispatch as much as for an automatic one: the approval covers the script, not a narrowed scope. */
    private applyAllowed(op: IntegrationOperation, automatic: boolean): boolean {
        const actor = this.store.get<{active: number; person_ids: string; permission_version: number; role: string}>('SELECT * FROM accounts WHERE id=?', op.actor_id);
        const scope: string[] = actor ? JSON.parse(actor.person_ids) : [];
        const authorized = this.policy.affectedPeople(op).every(person => scope.includes(person) && this.store.get('SELECT id FROM people WHERE id=? AND active=1', person));
        if (!authorized || !automatic) return Boolean(authorized);
        const request = JSON.parse(op.request_json) as {permissionVersion?: string};
        const roleAllowed = ['enroll', 'unenroll', 'move'].includes(op.action) ? actor?.role === 'admin' : ['admin', 'parent'].includes(actor?.role ?? '');
        return Boolean(actor?.active) && roleAllowed && String(actor!.permission_version) === request.permissionVersion;
    }
    private scopeAddAllowed(row: ScopeApplyRow): boolean {
        const actor = this.store.get<{active: number; role: string; person_ids: string}>('SELECT active,role,person_ids FROM accounts WHERE id=?', row.requested_by);
        const managed = actor && row.person_id ? (JSON.parse(actor.person_ids) as string[]).includes(row.person_id) : false;
        const childActive = row.person_id ? Boolean(this.store.get('SELECT id FROM people WHERE id=? AND active=1', row.person_id)) : false;
        const requestOpen = row.request_id ? this.store.get<{state: string}>('SELECT state FROM scope_requests WHERE id=?', row.request_id)?.state === 'pending' : true;
        return Boolean(actor?.active) && actor!.role === 'admin' && managed && childActive && requestOpen;
    }
    /** A write the router refused as busy is sent again only while its claim's authority still holds: no stop, and the same permission checks. */
    private resendGate(invocation: FrozenInvocation, epoch: number, automatic: boolean): MayResend {
        return () => {
            if (this.store.integrationState().dispatch_epoch !== epoch) return false;
            if (invocation.kind === 'apply') {
                const op = this.store.get<IntegrationOperation>('SELECT * FROM operations WHERE id=?', invocation.operationId!);
                return Boolean(op) && this.applyAllowed(op!, automatic);
            }
            if (invocation.scope?.action !== 'add') return true;
            const row = this.scopeApplies.get(invocation.scope.id);
            return Boolean(row) && this.scopeAddAllowed(row!);
        };
    }
    /**
     * Inside the claim's transaction: the change must be the oldest queued row, still true to the fresh observation the service holds (same
     * base hash), with no operation in flight. Anything else refuses the claim and nothing is sent.
     */
    private claimScope(invocation: FrozenInvocation): boolean {
        const change = invocation.scope!, applies = this.scopeApplies;
        if (!applies.enabled()) throw new AppError(409, 'scope_apply_disabled');
        if (this.store.integrationState().active_operation_id) throw new AppError(409, 'scope_apply_operation_active');
        if (!this.policy.fresh()) throw new AppError(503, 'approved_router_observation_required');
        const o = this.store.observation().value;
        if (!o || o.errors.length > 0 || o.generation !== this.store.config.router.generation || o.scopeSha !== change.base) throw new AppError(409, 'scope_base_changed');
        const row = applies.get(change.id);
        if (!row || row.action !== change.action || row.mac !== change.mac) throw new AppError(409, 'scope_apply_not_queued');
        // A widening is authorized again at the moment it is sent, as an apply is: the admin who asked must still be an active admin who manages
        // this child, the child must still exist and the request must still be waiting. Otherwise the change is cancelled and nothing is sent.
        // (A removal only narrows the scope and needs no one's continued approval.)
        if (change.action === 'add' && !this.scopeAddAllowed(row)) { applies.cancel(change.id, 'scope_apply_not_authorized'); return false; }
        applies.claim(change.id);
        return true;
    }
    /**
     * One scope change. Like inventory the step is always settled `resolved` (a scope change is idempotent under the router's compare-and-swap
     * and its present/absent refusals, so there is no remote state a lingering step would protect); the uncertainty lives on the
     * scope_applies row, which only a later clean observation of the router's scope can settle. A late reply is still the router's own answer
     * and is applied. The dispatch fence is not touched.
     */
    private async runScope(batchId: string, token: string, epoch: number, invocation: FrozenInvocation, mayResend: MayResend): Promise<void> {
        const change = invocation.scope!;
        let reply: Awaited<ReturnType<AsyncRouter['invokeScope']>> | null = null, failure: RouterTransportError | null = null;
        try {
            if (this.store.db.isTransaction) throw new Error('network_inside_transaction');
            reply = await this.router.invokeScope(invocation, mayResend);
        } catch (error) { failure = error instanceof RouterTransportError ? error : new RouterTransportError('invalid_router_response'); }
        this.store.transaction(() => {
            const s = this.store.integrationState(), step = this.store.get<{claim_token: string; state: string}>('SELECT claim_token,state FROM dispatch_steps WHERE batch_id=? AND ordinal=1', batchId);
            if (!step || step.claim_token !== token || s.dispatch_epoch !== epoch || !['consumed', 'uncertain'].includes(step.state)) return;
            this.store.run("UPDATE dispatch_steps SET state='resolved' WHERE batch_id=? AND ordinal=1 AND claim_token=?", batchId, token);
            this.store.run("UPDATE dispatch_batches SET state='spent' WHERE id=?", batchId);
            // A restart or rebind since the claim makes the reply say nothing about this installation: the row is left for the stale sweep.
            if (s.generation !== this.store.config.router.generation) return;
            let outcome: string;
            // A base conflict means the router's scope moved between our observation and the send: nothing changed, so the next fresh observation
            // earns one more guarded try (bounded by the attempt cap) instead of a permanent refusal.
            if (reply && !reply.ok && reply.code === 'scope_base_conflict') { this.scopeApplies.settleTransport(change.id, 'not_delivered', reply.code); outcome = 'requeued:scope_base_conflict'; }
            else if (reply) { this.scopeApplies.settleReply(change.id, reply.ok ? {ok: true} : {ok: false, code: reply.code}); outcome = reply.ok ? 'done' : `refused:${reply.code}`; }
            else { this.scopeApplies.settleTransport(change.id, failure!.delivery, failure!.code); outcome = `${failure!.delivery === 'possible' ? 'unknown' : 'not_delivered'}:${failure!.code}`; }
            this.store.run("INSERT INTO audit(actor_id,action,timestamp,outcome) VALUES('operator','automatic_scope_apply',?,?)", this.now(), `${change.id}:${outcome}`.slice(0, 200));
        });
    }
    /**
     * Read-only listing. The step is ALWAYS settled `resolved`, by claim token and dispatch epoch alone: a read has no lease semantics and leaves
     * no uncertain remote state, and a lingering `consumed` or `uncertain` step would block a rebind and the next claim (dispatch_in_progress).
     * A reply that arrives after the lease is not applied (`inventory_unavailable:lease_expired`). The bookkeeping runs in a savepoint: if it
     * throws, only the bookkeeping is lost and the step is settled on its own. dispatch_stopped is neither read nor written.
     */
    private async runInventory(batchId: string, token: string, epoch: number, invocation: FrozenInvocation): Promise<void> {
        let reply: RouterInventory | null = null, failure: RouterTransportError | null = null;
        try {
            if (this.store.db.isTransaction) throw new Error('network_inside_transaction');
            reply = await this.router.invokeInventory(invocation);
        } catch (error) { failure = error instanceof RouterTransportError ? error : new RouterTransportError('invalid_router_inventory'); }
        const settle = () => {
            const s = this.store.integrationState(), step = this.store.get<{claim_token: string; state: string; lease_until: number}>('SELECT claim_token,state,lease_until FROM dispatch_steps WHERE batch_id=? AND ordinal=1', batchId);
            if (!step || step.claim_token !== token || s.dispatch_epoch !== epoch || !['consumed', 'uncertain'].includes(step.state)) return null;
            this.store.run("UPDATE dispatch_steps SET state='resolved' WHERE batch_id=? AND ordinal=1 AND claim_token=?", batchId, token);
            this.store.run("UPDATE dispatch_batches SET state='spent' WHERE id=?", batchId);
            return {late: step.lease_until < this.now(), current: s.generation === this.store.config.router.generation};
        };
        const bookkeeping = (late: boolean) => {
            let label = failure ? inventoryFailureLabel(failure.code) : null;
            if (late) { label = inventoryFailureLabel('inventory_unavailable:lease_expired'); reply = null; }
            if (reply) {
                try { this.inventory.ingest(reply, this.now()); } catch { label = inventoryFailureLabel('inventory_unavailable:ingest_failed'); }
            }
            if (label) this.inventory.recordFailure(label);
            this.store.pruneAutomaticReads();
        };
        try {
            this.store.transaction(() => {
                const settled = settle();
                if (!settled || !settled.current) return;
                this.store.db.exec('SAVEPOINT inventory_bookkeeping');
                try { bookkeeping(settled.late); this.store.db.exec('RELEASE inventory_bookkeeping'); }
                catch { this.store.db.exec('ROLLBACK TO inventory_bookkeeping'); this.store.db.exec('RELEASE inventory_bookkeeping'); }
            });
        } catch {
            // The transaction itself failed (e.g. at commit): settle the step alone, which is what keeps the next claim and a rebind unblocked.
            try { this.store.transaction(() => { settle(); }); } catch { /* the store is unavailable; recovery settles the step */ }
        }
    }
    private finish(batchId: string, token: string, epoch: number, invocation: FrozenInvocation, o: RPCObservation | null, error: RouterTransportError | null): void {
        // S2a, flag on: the published observation carries only known router codes (entry for entry).
        if (o && schedulesInDatabase(this.store.config)) o = withFixedErrorCodes(o);
        this.store.transaction(() => {
            try {
                const s = this.store.integrationState(), step = this.store.get<{claim_token: string; state: string; lease_until: number}>('SELECT claim_token,state,lease_until FROM dispatch_steps WHERE batch_id=? AND ordinal=1', batchId);
                if (!step || step.claim_token !== token || step.state !== 'consumed' || s.dispatch_epoch !== epoch || s.generation !== this.store.config.router.generation || s.dispatch_stopped || step.lease_until < this.now()) { this.settleNeverSent(token, epoch, invocation, error); return; }
                // S2a, flag on (the code exists only then): a read that reports a late schedule apply has no remote effect, so its step is
                // resolved and the code stays in observation_error; otherwise that step would block every later rebind. A failed apply, and
                // every other failed read (main's flag-on parity), stays uncertain.
                const uncertain = error !== null && (invocation.kind === 'apply' || error.code !== 'router_late_schedule_apply');
                this.store.run("UPDATE dispatch_steps SET state=? WHERE batch_id=? AND ordinal=1 AND claim_token=?", uncertain ? 'uncertain' : 'resolved', batchId, token);
                this.store.run("UPDATE dispatch_batches SET state='spent' WHERE id=?", batchId);
                this.store.run('UPDATE integration_state SET dispatch_stopped=1,observation_error=? WHERE singleton=1', error?.code ?? null);
                if (this.store.get('SELECT batch_id FROM automatic_read_polls WHERE batch_id=?', batchId)) this.store.run('UPDATE automatic_read_summary SET completed_at=?,outcome=? WHERE kind=?', this.now(), error?.code ?? 'observed', invocation.kind);
                const active = s.active_operation_id;
                if (error) {
                    if (invocation.kind === 'apply' && active === invocation.operationId) {
                        const neverDelivered = error.delivery === 'not_delivered';
                        this.store.run("UPDATE operation_rpc SET phase=?,delivery=? WHERE operation_id=? AND claim_token=? AND claim_epoch=?", neverDelivered ? 'resolved' : 'uncertain', error.delivery, active, token, epoch);
                        this.updateOperation(active!, neverDelivered ? 'failed' : 'unknown', error.code);
                        if (neverDelivered) this.store.run('UPDATE integration_state SET active_operation_id=NULL WHERE singleton=1');
                    }
                    return;
                }
                this.store.run('UPDATE service_state SET observation_json=?,observed_at=? WHERE singleton=1', JSON.stringify(o), this.now());
                this.store.run('UPDATE integration_state SET observation_sequence=observation_sequence+1 WHERE singleton=1');
                this.activity.purgeUnenrolled();
                this.scope.observe(o!);
                if (o!.scope && o!.errors.length === 0 && this.scopeApplies.enabled()) this.scopeApplies.observe(o!.scope);
                if (o!.errors.length === 0 && healthyConfirmation(o!.status, o!.acceptedPolicy, o!.routerTime)) this.store.run('UPDATE service_state SET last_confirmation_at=MAX(COALESCE(last_confirmation_at,0),?) WHERE singleton=1', o!.routerTime);
                if (!active) return;
                const e = this.policy.envelope(active), accepted = exactReceipt(o!, e), healthy = accepted && exactHealthy(o!, e);
                if (accepted) {
                    this.store.run("UPDATE operation_rpc SET delivery='accepted',receipt_json=?,phase=? WHERE operation_id=?", JSON.stringify(o!.receipt), healthy || !o!.receipt!.current ? 'resolved' : 'uncertain', active);
                    this.updateOperation(active, healthy ? 'confirmed' : o!.receipt!.current ? 'unknown' : 'conflict', healthy ? null : o!.receipt!.current ? 'accepted_router_runtime_unconfirmed' : 'router_receipt_historical', healthy ? o!.routerTime : null);
                    if (healthy || !o!.receipt!.current) this.store.run('UPDATE integration_state SET active_operation_id=NULL WHERE singleton=1');
                    return;
                }
                const rpc = this.store.get<{attempt_count: number}>('SELECT attempt_count FROM operation_rpc WHERE operation_id=?', active)!;
                if (invocation.kind === 'apply' && invocation.operationId === active && this.refusedBeforeWrite(o!, e)) {
                    // The router's own reply to this single attempt: refused under its lock before any policy write (a refused
                    // transition still records runtime/error), base unchanged and no receipt. Nothing can apply later
                    // (attempt_count is capped at 1), so the change failed; it is not unknown.
                    this.updateOperation(active, 'failed', o!.errors[0]);
                    this.store.run("UPDATE operation_rpc SET phase='resolved' WHERE operation_id=?", active);
                    this.store.run('UPDATE integration_state SET active_operation_id=NULL WHERE singleton=1');
                } else if (rpc.attempt_count === 0 && (o!.acceptedPolicy.revision !== e.expected_revision || o!.policyDigest !== e.expected_digest)) {
                    // Positive local no-dispatch witness allows resolving a stale queued intent.
                    this.updateOperation(active, 'conflict', 'router_base_changed_before_dispatch');
                    this.store.run("UPDATE operation_rpc SET phase='resolved' WHERE operation_id=?", active);
                    this.store.run('UPDATE integration_state SET active_operation_id=NULL WHERE singleton=1');
                } else if (rpc.attempt_count > 0) {
                    // Even receipt absence under lock cannot drain a delayed earlier SSH command.
                    this.updateOperation(active, 'unknown', 'receipt_missing_remote_outcome_unknown');
                    this.store.run("UPDATE operation_rpc SET phase='uncertain' WHERE operation_id=?", active);
                }
            } finally {
                this.store.pruneAutomaticReads();
            }
        });
    }
    /**
     * A `moving` row leaves that state only on evidence: an unknown outcome keeps it; a failed one never reached the router, so
     * the device stays with its source child; anything else is decided by the stored OBSERVATION, never by the receipt alone
     * (a receipt can be accepted yet superseded). Held under an active target => it moves; under the source => it stays. Anything
     * else (held under neither, or under a target that is no longer active) is drift: the row is KEPT, active under the source
     * (never deleted, so the label survives and the device is not silently unmanaged), and the code is returned for the operation.
     */
    private settleMoves(op: IntegrationOperation, state: 'confirmed' | 'unknown' | 'failed' | 'conflict'): string | null {
        if (state === 'unknown') return null;
        const o = state === 'failed' ? null : this.store.observation().value;
        if (state !== 'failed' && !o) return null;
        let drift: string | null = null;
        for (const row of this.store.all<{id: string; person_id: string; identifier: string; move_to: string}>("SELECT id,person_id,identifier,move_to FROM devices WHERE operation_id=? AND state='moving'", op.id)) {
            const heldBy = (child: string) => o!.acceptedPolicy.people.some(p => p.id === child && p.macs.includes(row.identifier));
            const targetActive = Boolean(this.store.get('SELECT id FROM people WHERE id=? AND active=1', row.move_to));
            if (state !== 'failed' && heldBy(row.move_to) && targetActive) this.store.run("UPDATE devices SET person_id=move_to,move_to=NULL,state='active',operation_id=NULL WHERE id=?", row.id);
            else {
                this.store.run("UPDATE devices SET move_to=NULL,state='active',operation_id=NULL WHERE id=?", row.id);
                if (state !== 'failed' && (heldBy(row.move_to) || !heldBy(row.person_id))) drift = 'device_move_drift';
            }
        }
        return drift;
    }
    private refusedBeforeWrite(o: RPCObservation, e: ReturnType<IntegrationPolicy['envelope']>): boolean {
        return o.receipt === null && o.currentOperationId !== e.operation_id && o.generation === e.generation && o.acceptedPolicy.revision === e.expected_revision &&
            o.policyDigest === e.expected_digest && o.errors.length > 0 && o.errors.every(code => PRE_WRITE_REJECTIONS.has(code));
    }
    /** Whether a stopped or otherwise fenced claim can still be told that its apply never ran, and is the one that owns the operation. */
    ownsNeverSent(token: string, epoch: number, invocation: FrozenInvocation, failure: RouterTransportError | null): boolean {
        const id = invocation.operationId;
        return invocation.kind === 'apply' && failure?.delivery === 'not_delivered' && this.store.integrationState().active_operation_id === id
            && Boolean(this.store.get('SELECT operation_id FROM operation_rpc WHERE operation_id=? AND claim_token=? AND claim_epoch=?', id!, token, epoch));
    }
    /**
     * A stop fences a claim while it is still sending and records the outcome as unknown. If that send then reports that nothing ran, keep
     * that one fact: no receipt could ever arrive, so the operation would stay unknown and every later change would be refused.
     */
    private settleNeverSent(token: string, epoch: number, invocation: FrozenInvocation, failure: RouterTransportError | null): void {
        if (!this.ownsNeverSent(token, epoch, invocation, failure)) return;
        const id = invocation.operationId!;
        this.store.run("UPDATE operation_rpc SET phase='resolved',delivery='not_delivered' WHERE operation_id=?", id);
        this.updateOperation(id, 'failed', failure!.code);
        this.store.run('UPDATE integration_state SET active_operation_id=NULL WHERE singleton=1');
        this.store.run("UPDATE dispatch_steps SET state='resolved' WHERE claim_token=?", token);
    }
    private updateOperation(id: string, state: 'confirmed' | 'unknown' | 'failed' | 'conflict', error: string | null, confirmedAt: number | null = null): void {
        const op = this.store.get<IntegrationOperation>('SELECT * FROM operations WHERE id=?', id)!;
        if (op.state === state && op.error === error && (confirmedAt === null || op.confirmed_at === confirmedAt)) return;
        const drift = this.settleDevices(op, state);
        this.store.run('UPDATE operations SET state=?,error=?,confirmed_at=COALESCE(?,confirmed_at),updated_at=? WHERE id=?', state, drift ?? error, confirmedAt, this.now(), id);
        this.store.run('INSERT INTO audit(actor_id,operation_id,action,revision,timestamp,outcome) VALUES(?,?,?,?,?,?)', op.actor_id, id, op.action, op.revision, this.now(), state);
    }
    /**
     * Device rows staged by an enroll/unenroll operation settle with it; an unknown outcome leaves them pending. A conflict
     * may follow an accepted receipt that was later superseded, so it settles from the stored router observation instead.
     */
    private settleDevices(op: IntegrationOperation, state: 'confirmed' | 'unknown' | 'failed' | 'conflict'): string | null {
        if (op.action === 'move') return this.settleMoves(op, state);
        if (state === 'unknown' || (op.action !== 'enroll' && op.action !== 'unenroll')) return null;
        const pending = op.action === 'enroll' ? 'enrolling' : 'removing';
        let held: boolean;
        if (state === 'conflict') {
            const o = this.store.observation().value;
            if (!o) return null;
            for (const row of this.store.all<{id: string; person_id: string; identifier: string}>('SELECT id,person_id,identifier FROM devices WHERE operation_id=? AND state=?', op.id, pending)) {
                held = o.acceptedPolicy.people.some(p => p.id === row.person_id && p.macs.includes(row.identifier));
                this.store.run(held ? "UPDATE devices SET state='active',operation_id=NULL WHERE id=?" : 'DELETE FROM devices WHERE id=?', row.id);
                if (held && op.action === 'enroll') dropDecisionOnEnrol(this.store, row.identifier);
            }
            return null;
        }
        held = (state === 'confirmed') === (op.action === 'enroll');
        // scopeApply on: a device the router confirmed gone from its policy also leaves the router scope (best effort; see queueRemoval).
        if (!held && state === 'confirmed' && op.action === 'unenroll') {
            const scope = this.store.observation().value?.scope;
            for (const row of this.store.all<{person_id: string; identifier: string}>('SELECT person_id,identifier FROM devices WHERE operation_id=? AND state=?', op.id, pending)) this.scopeApplies.queueRemoval(op.actor_id, row.person_id, row.identifier, scope);
        }
        if (held && op.action === 'enroll') for (const row of this.store.all<{identifier: string}>('SELECT identifier FROM devices WHERE operation_id=? AND state=?', op.id, pending)) dropDecisionOnEnrol(this.store, row.identifier);
        this.store.run(held ? "UPDATE devices SET state='active',operation_id=NULL WHERE operation_id=? AND state=?" : 'DELETE FROM devices WHERE operation_id=? AND state=?', op.id, pending);
        return null;
    }
}
