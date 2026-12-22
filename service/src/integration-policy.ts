import { deviceEvidence } from './device-evidence.ts';
import { operationalAlerts } from './operational-alerts.ts';
import { randomUUID } from 'node:crypto';
import { AppError } from '../../shared/src/errors.ts';
import { object } from '../../shared/src/json.ts';
import { effectivePauses, integer, normalizePolicy, policyJSON, healthyConfirmation } from '../../shared/src/router-schema.ts';
import type { RouterPolicy } from '../../shared/src/router-schema.ts';
import type { RPCObservation } from '../../shared/src/router-rpc.ts';
import { exactHealthy, normalizeEnvelope, policyDigest, requestDigest } from '../../shared/src/router-rpc.ts';
import type { RPCEnvelope } from '../../shared/src/router-rpc.ts';
import type { Actor, OperationDTO, OperationState, PeopleDTO, PersonDTO, OperationResult } from '../../shared/src/contracts.ts';
import { IntegrationStore } from './integration-db.ts';
import { activeScheduleEnd, integrationScheduleState } from './integration-schedules.ts';
import { recurringFocusEnabled, scheduleWindows, scheduleWindowsForDTO, schedulesInDatabase } from './integration-schedule-store.ts';
import { planWindowKinds, saveScheduleKindIntent } from './integration-schedule-kind.ts';
import { allowanceView, scheduleWithAllowance } from './integration-allowance.ts';
import { CLIENT_KEY, TOKEN, activeChildren, childrenSeam, configuredMacs, devicesOf, staticDoh, withGuests, withoutProtectedGuests, validateManagedPolicy } from './integration-children.ts';
import type { ChildRow, ScheduleOverlay } from './integration-children.ts';
import { scheduleBuild, scheduleRequestWindows } from './integration-schedule-request.ts';
import { isScheduleAction } from './integration-schedule-admit.ts';
import { audited } from './parent-audit.ts';
import { scheduleSkipDeadline } from './integration-schedule-allowance.ts';
import { scheduleMutate } from './integration-schedule-mutate.ts';
import type { ScheduleGate } from './integration-schedule-mutate.ts';
import type { ScheduleAction } from '../../shared/src/schedule-edit.ts';

export const OBSERVATION_FRESH_SECONDS = 30;
/** Focus window (F5): the minutes a parent may start. */
export const FOCUS_MINUTES: readonly number[] = [15, 30, 45, 60, 90, 120];
/** How a pause ends: 'manual' takes the caller's `until`; 'focus' runs `minutes` from router time (F5). */
type PauseSpec = {kind: 'manual'} | {kind: 'focus'; minutes: number};
export interface IntegrationOperation {
    id: string; actor_id: string; person_id: string; action: 'pause' | 'resume' | 'enroll' | 'unenroll' | 'pause_all' | 'resume_all' | 'move' | 'allow' | 'schedule_create' | 'schedule_update' | 'schedule_delete'; revision: number;
    state: OperationState; payload_json: string; base_json: string; request_json: string; idempotency_key: string;
    created_at: number; updated_at: number; error: string | null; confirmed_at: number | null;
}
/** What a bulk operation means for the household right now; only a healthy confirmation counts as in force. */
function bulkEffect(action: IntegrationOperation['action'], state: OperationState, healthy: boolean): Pick<OperationDTO, 'effect'> | Record<string, never> {
    if (action === 'pause_all') return {effect: state === 'confirmed' && healthy ? 'blocking' : 'not_blocking'};
    if (action === 'resume_all') return {effect: state === 'confirmed' && healthy ? 'unblocked' : state === 'failed' ? 'unchanged' : 'may_still_be_blocked'};
    return {};
}
export class IntegrationPolicy {
    readonly store: IntegrationStore;
    readonly now: () => number;
    constructor(store: IntegrationStore, now = () => Math.floor(Date.now() / 1000)) { this.store = store; this.now = now; }
    reconcile(): void { /* HTTP polling reads persisted witnesses only. */ }
    fresh(): boolean {
        const o = this.store.observation(), time = this.now();
        return !this.store.integrationState().observation_error && o.value !== null && o.observedAt !== null && o.observedAt <= time + 1 && time - o.observedAt <= OBSERVATION_FRESH_SECONDS && o.value.routerTime <= time + 1 && time - o.value.routerTime <= OBSERVATION_FRESH_SECONDS;
    }
    /** A fresh observation with no router error and a confirmed runtime: what people() and the coverage counts require before claiming anything about the router's rules. */
    routerHealthy(): boolean {
        const o = this.store.observation().value;
        return this.fresh() && o !== null && o.errors.length === 0 && healthyConfirmation(o.status, o.acceptedPolicy, o.routerTime);
    }
    /** Only an active database child inside the actor's scope; anything else is indistinguishable from a missing one. */
    authorized(actor: Actor, person: string): ChildRow {
        const child = actor.personIds.includes(person) ? this.store.get<ChildRow>('SELECT * FROM people WHERE id=? AND active=1', person) : undefined;
        if (!child) throw new AppError(404, 'person_not_found');
        return child;
    }
    private row(id: string): IntegrationOperation | undefined { return this.store.get<IntegrationOperation>('SELECT * FROM operations WHERE id=?', id); }
    envelope(id: string): RPCEnvelope {
        const row = this.store.get<{envelope_json: string}>('SELECT envelope_json FROM operation_rpc WHERE operation_id=?', id);
        if (!row) throw new AppError(404, 'operation_not_found');
        return normalizeEnvelope(JSON.parse(row.envelope_json));
    }
    /**
     * Every child an operation touches. operation_people is the authority; operations.person_id is only a representative and is
     * always unioned in, so an operation written before M2b (no rows) is still covered and a row set can never be empty.
     */
    affectedPeople(op: Pick<IntegrationOperation, 'id' | 'person_id'>): string[] {
        const rows = this.store.all<{person_id: string}>('SELECT person_id FROM operation_people WHERE operation_id=? ORDER BY person_id', op.id).map(r => r.person_id);
        return [...new Set([op.person_id, ...rows])].sort();
    }
    /** Visibility is "any row": a viewer sees an operation through any child they manage. */
    private visibleTo(actor: Actor, op: IntegrationOperation): boolean { return this.affectedPeople(op).some(person => actor.personIds.includes(person)); }
    /**
     * Flag off: main's reads (they throw on a missing rpc row or a malformed envelope, which no producer writes). Flag schedules.editable on:
     * total, so a schedule operation refused for corrupt rows (S0) stays readable with its stored state and error.
     */
    private rpcView(op: IntegrationOperation): {phase: string; delivery: string; lease_until: number | null; e: RPCEnvelope | null} {
        const r = this.store.get<{phase: string; delivery: string; lease_until: number | null}>('SELECT phase,delivery,lease_until FROM operation_rpc WHERE operation_id=?', op.id);
        // A stored schedule action stays tolerant across flag changes: an S0-settled edit may keep a missing or malformed rpc row after a
        // permitted rebind to flag off. Every other action keeps main's reads.
        if (!schedulesInDatabase(this.store.config) && !isScheduleAction(op.action)) return {...r!, e: this.envelope(op.id)};
        let e: RPCEnvelope | null = null;
        try { e = this.envelope(op.id); } catch { e = null; }
        // Bound to this operation before any confirmation or acceptance is derived from it: an envelope naming another id is no envelope.
        if (e && e.operation_id !== op.id) e = null;
        return {...(r ?? {phase: 'resolved', delivery: 'not_dispatched', lease_until: null}), e};
    }
    private dto(op: IntegrationOperation, viewer?: Actor): OperationDTO {
        const {e, ...r} = this.rpcView(op);
        const o = this.store.observation().value, fresh = this.fresh(), healthy = fresh && o !== null && e !== null && exactHealthy(o, e);
        const superseded = fresh && o !== null && e !== null && (o.acceptedPolicy.revision !== e.policy.revision || o.policyDigest !== policyDigest(e.policy) || o.currentOperationId !== op.id);
        const uncertainClaim = r.phase === 'claimed' && (r.lease_until ?? 0) <= this.now();
        const state: OperationState = uncertainClaim ? 'unknown' : op.state === 'confirmed' && !healthy ? superseded ? 'conflict' : 'unknown' : op.state;
        // A bulk operation's representative child may be outside the viewer's scope: name one they can see instead.
        const personId = viewer ? this.affectedPeople(op).find(person => viewer.personIds.includes(person)) ?? op.person_id : op.person_id;
        return {...this.store.config.provenance, id: op.id, personId, action: op.action, revision: op.revision, ...bulkEffect(op.action, state, healthy),
            // A historical confirmation is retained in confirmedAt, never rendered as current enforcement.
            state, createdAt: op.created_at, updatedAt: op.updated_at,
            error: uncertainClaim ? 'dispatch_lease_expired_remote_outcome_unknown' : op.state === 'confirmed' && !healthy ? superseded ? 'router_receipt_historical' : 'current_router_confirmation_unavailable' : op.error, confirmedAt: op.confirmed_at,
            currentHealthy: healthy, accepted: r.delivery === 'accepted', dispatch: r.phase === 'queued' ? this.automaticEnabled() ? 'awaiting_automatic_dispatch' : 'awaiting_operator_dispatch' : r.phase === 'claimed' ? 'consumed' : r.phase === 'uncertain' ? 'uncertain' : 'resolved'};
    }
    operation(actor: Actor, id: string): OperationDTO {
        const op = this.row(id);
        if (!op || !this.visibleTo(actor, op)) throw new AppError(404, 'operation_not_found');
        return this.dto(op, actor);
    }
    private state() { return this.store.get<{desired_json: string; highwater: number; last_confirmation_at: number | null}>('SELECT * FROM service_state WHERE singleton=1')!; }
    private token(): string | null {
        const o = this.store.observation().value;
        return this.fresh() && o ? `"s${this.state().highwater}-r${o.acceptedPolicy.revision}-${o.policyDigest}"` : null;
    }
    result(op: IntegrationOperation, viewer?: Actor): {status: number; result: OperationResult} {
        const dto = this.dto(op, viewer);
        return {status: dto.currentHealthy && op.state === 'confirmed' ? 200 : op.state === 'conflict' ? 409 : op.state === 'failed' ? 502 : 202,
            result: {...this.store.config.provenance, operation: dto, operationUrl: `/operations/${op.id}`}};
    }
    /** `auditAs` names who the audit log records, apart from `actor` who is authorized: 'system' for background work, null for no entry (the caller records its own). */
    mutate(actor: Actor, person: string, action: 'pause' | 'resume', input: unknown, precondition: string | undefined, key: string | undefined, auditAs: string | null = actor.id): {status: number; result: OperationResult} {
        this.authorized(actor, person);
        if (auditAs === null) return this.mutateAuthorized(actor, person, action, input, precondition, key);
        return audited(this.store, {actor: auditAs, action, now: this.now, people: () => [person], done: r => ({operationId: r.result.operation.id})},
            () => this.mutateAuthorized(actor, person, action, input, precondition, key));
    }
    /**
     * Focus window (F5): the existing timed pause (same mutateAuthorized/queue() path) for `minutes` from ROUTER time, recorded with the closed label
     * 'focus' on the operation. Only a pause that is not already in force is replaced: a focus window never shortens or converts a parent's pause.
     * Off unless the manifest sets focus.enabled (404 route_not_found). Audited as focus_start.
     */
    focus(actor: Actor, person: string, minutes: unknown, precondition: string | undefined, key: string | undefined): {status: number; result: OperationResult} {
        if (this.store.config.focus?.enabled !== true) throw new AppError(404, 'route_not_found');
        this.authorized(actor, person);
        return audited(this.store, {actor: actor.id, action: 'focus_start', now: this.now, people: () => [person], done: r => ({operationId: r.result.operation.id})}, () => {
            if (typeof minutes !== 'number' || !FOCUS_MINUTES.includes(minutes)) throw new AppError(400, 'invalid_minutes');
            return this.mutateAuthorized(actor, person, 'pause', {}, precondition, key, {kind: 'focus', minutes});
        });
    }
    private mutateAuthorized(actor: Actor, person: string, action: 'pause' | 'resume', input: unknown, precondition: string | undefined, key: string | undefined, spec: PauseSpec = {kind: 'manual'}): {status: number; result: OperationResult} {
        const manualPause = action === 'pause' && spec.kind === 'manual';
        const body = object(input, manualPause ? ['until'] : []), until = manualPause ? integer(body.until) : null;
        if (!key || !/^[A-Za-z0-9_-]{16,128}$/.test(key)) throw new AppError(400, 'idempotency_key_required');
        if (!precondition || !/^"s(?:0|[1-9][0-9]{0,9})-r(?:0|[1-9][0-9]{0,9})-[0-9a-f]{64}"$/.test(precondition)) throw new AppError(428, 'revision_precondition_required');
        // A focus window's deadline comes from router time inside the transaction, so it is not part of the replay identity.
        const request = JSON.stringify({person, action, until, ...(spec.kind === 'focus' ? {label: 'focus', minutes: spec.minutes} : {}), precondition, permissionVersion: actor.permissionVersion});
        const op = this.store.transaction(() => {
            this.store.assertIdentity();
            const prior = this.store.get<IntegrationOperation>('SELECT * FROM operations WHERE actor_id=? AND idempotency_key=?', actor.id, key);
            if (prior) { if (prior.request_json !== request) throw new AppError(409, 'idempotency_payload_conflict'); return prior; }
            if (until !== null && until !== 0 && until <= this.now()) throw new AppError(400, 'pause_expiry_must_be_future');
            return this.queue(actor, person, action, request, key, precondition, base => {
                if (!base.people.some(p => p.id === person)) throw new AppError(409, 'person_has_no_enrolled_device');
                let pauseUntil = until;
                if (spec.kind === 'focus') {
                    const routerTime = this.store.observation().value!.routerTime;
                    if (base.pauses.some(p => p.person === person && (p.until === 0 || p.until > routerTime))) throw new AppError(409, 'child_paused');
                    pauseUntil = routerTime + spec.minutes * 60;
                }
                // Pause wins: a pause also ends the child's time allowance (as cfctl pause does, core.sh cf_pause_edit), or the
                // router would keep the child unblocked. Resume keeps the allowance, matching cf_resume_edit.
                const allowances = action === 'pause' && base.allowances ? {allowances: base.allowances.filter(a => a.person !== person)} : {};
                return normalizePolicy({...base, revision: base.revision + 1, ...allowances,
                    pauses: [...base.pauses.filter(p => p.person !== person), ...(action === 'pause' ? [{person, until: pauseUntil!}] : [])]}, this.store.config.protectedMacs);
            });
        });
        return this.result(op);
    }
    /**
     * The one CAS path for every router change, inside the caller's transaction: a fresh healthy observation, the caller's
     * revision token, no other change in flight. `build` derives the next policy from the router's accepted policy; `stage`
     * records local intent (e.g. a device row) under the new operation id before the result is validated.
     */
    queue(actor: Actor, person: string, action: IntegrationOperation['action'], request: string, key: string, precondition: string | null,
        build: (base: RouterPolicy) => RouterPolicy, stage?: (id: string) => void, affected: readonly string[] = [person], overlay?: ScheduleOverlay, options?: {preserveDoh: true}): IntegrationOperation {
        if (!this.store.db.isTransaction) throw new Error('queue_requires_transaction');
        if (!this.fresh()) throw new AppError(503, 'approved_router_observation_required');
        const o = this.store.observation().value!;
        if (precondition === null || precondition !== this.token()) throw new AppError(409, 'revision_conflict');
        if (this.store.integrationState().active_operation_id !== null) throw new AppError(409, 'operation_in_progress');
        if (o.generation !== this.store.config.router.generation || o.errors.length || !healthyConfirmation(o.status, o.acceptedPolicy, o.routerTime)) throw new AppError(503, 'router_runtime_unconfirmed');
        validateManagedPolicy(o.acceptedPolicy, this.store.config, this.store, false);
        // Schedule edits and schedule allowances each copy DoH from the accepted base.
        const base = withoutProtectedGuests(o.acceptedPolicy, this.store.config.protectedMacs);
        const built = build(base), preserve = isScheduleAction(action) || options?.preserveDoh;
        // A change that copies DoH from the accepted base copies the guest list from it too (schedule admission rebuilds it that way).
        const doh = preserve ? {policy: built, tag: null} : staticDoh(built, this.store.config);
        const guests = preserve ? {policy: doh.policy, tag: null} : withGuests(doh.policy, this.store.config, this.store);
        const policy = guests.policy, id = randomUUID(), now = this.now();
        for (const tag of [doh.tag, guests.tag]) if (tag) process.stderr.write(`${tag}\n`);
        stage?.(id);
        validateManagedPolicy(policy, this.store.config, this.store, false, overlay);
        const envelope = normalizeEnvelope({rpc_version: 1, generation: o.generation, operation_id: id, expected_revision: o.acceptedPolicy.revision, expected_digest: o.policyDigest, policy});
        this.store.run("INSERT INTO operations(id,actor_id,person_id,action,revision,state,payload_json,base_json,request_json,idempotency_key,created_at,updated_at,error) VALUES(?,?,?,?,?,'pending',?,?,?,?,?,?,?)", id, actor.id, person, action, policy.revision, policyJSON(policy), policyJSON(o.acceptedPolicy), request, key, now, now, this.automaticEnabled() ? 'awaiting_automatic_dispatch' : 'awaiting_operator_dispatch');
        for (const child of new Set(affected)) this.store.run('INSERT INTO operation_people(operation_id,person_id) VALUES(?,?)', id, child);
        this.store.run("INSERT INTO operation_rpc(operation_id,generation,base_digest,request_digest,envelope_json,phase) VALUES(?,?,?,?,?,'queued')", id, o.generation, o.policyDigest, requestDigest(envelope), JSON.stringify(envelope));
        this.store.run('UPDATE integration_state SET active_operation_id=? WHERE singleton=1', id);
        this.store.run('UPDATE service_state SET desired_json=?,highwater=highwater+1 WHERE singleton=1', policyJSON(policy));
        this.store.run("INSERT INTO audit(actor_id,operation_id,action,revision,timestamp,outcome) VALUES(?,?,?,?,?,'pending')", actor.id, id, action, policy.revision, now);
        return this.row(id)!;
    }
    /**
     * Schedule edit (roadmap item 2, S2a; flag schedules.editable, off: 404 route_not_found; unverified on this router). No HTTP route in S2a.
     * One schedule_update operation through queue(): a whole-set replace of ONE child's windows (an empty array deletes them all), built from
     * the router base by withScheduleWindows, so every other child's windows, pauses, allowances, DoH, people and devices are copied as they are.
     * Admission inside the transaction: the child must be on the router (check 1), at most 8 windows (check 2), the router limits (check 3, via
     * normalizePolicy), and main's validation of the built policy with this child's planned windows in place of its committed rows (check 4).
     */
    scheduleEdit(actor: Actor, person: string, input: unknown, precondition: string | undefined, key: string | undefined): {status: number; result: OperationResult} {
        if (!schedulesInDatabase(this.store.config)) throw new AppError(404, 'route_not_found');
        this.authorized(actor, person);
        if (!key || !CLIENT_KEY.test(key)) throw new AppError(400, 'idempotency_key_required');
        if (!precondition || !TOKEN.test(precondition)) throw new AppError(428, 'revision_precondition_required');
        const windows = scheduleRequestWindows(person, input), config = this.store.config;
        const intent = {person, action: 'schedule_update', windows, precondition, permissionVersion: actor.permissionVersion};
        const op = this.store.transaction(() => {
            this.store.assertIdentity();
            const prior = this.store.get<IntegrationOperation>('SELECT * FROM operations WHERE actor_id=? AND idempotency_key=?', actor.id, key);
            if (prior) {
                try {
                    const {windowKinds: _kinds, ...saved} = JSON.parse(prior.request_json);
                    if (JSON.stringify(saved) === JSON.stringify(intent)) return prior;
                } catch { /* A damaged prior request cannot match. */ }
                throw new AppError(409, 'idempotency_payload_conflict');
            }
            const request = JSON.stringify({...intent, windowKinds: planWindowKinds(this.store, person, windows)});
            const queued = this.queue(actor, person, 'schedule_update', request, key, precondition, base => scheduleBuild(base, config, person, windows), undefined, [person], {person, windows});
            saveScheduleKindIntent(this.store, queued.id, request);
            return queued;
        });
        return this.result(op);
    }
    /**
     * Schedule create/update/delete (roadmap item 2, S2m; unverified on this router). Present only while schedules.editable is on, so the HTTP
     * route keeps answering 403 schedule_editing_unavailable with the flag off.
     */
    get scheduleMutate(): ((actor: Actor, person: string, action: ScheduleAction, input: unknown, scheduleId: string | undefined, precondition: string | undefined, key: string | undefined, gate?: ScheduleGate) => {status: number; result: OperationResult}) | undefined {
        return schedulesInDatabase(this.store.config) ? (...args) => scheduleMutate(this, ...args) : undefined;
    }
    /** The router holds exactly the child's configured MACs (none when it has no devices). */
    private enrolled(o: RPCObservation | null, child: string): boolean {
        if (o === null) return false;
        const routed = o.acceptedPolicy.people.find(p => p.id === child)?.macs ?? [], configured = configuredMacs(this.store, child, this.fresh() ? routed : []);
        return configured.length === routed.length && configured.every(m => routed.includes(m));
    }
    people(actor: Actor): PeopleDTO {
        const state = this.state(), info = this.store.integrationState(), cached = this.store.observation(), o = cached.value, config = this.store.config;
        const routerHealthy = o !== null && this.routerHealthy();
        const editable = schedulesInDatabase(config), now = this.now(), clockDeadline = config.scheduleClock?.conformance?.validUntil;
        const paused = editable && routerHealthy ? new Set(effectivePauses(o.acceptedPolicy, o.routerTime).map(p => p.person)) : null;
        const children = activeChildren(this.store).filter(child => actor.personIds.includes(child.id));
        const errors = [...(info.observation_error ? [info.observation_error] : []), ...(!this.fresh() ? ['approved_router_observation_required'] : []), ...(o?.errors ?? []), ...(o?.status.errors ?? [])];
        let allEnrolled = true;
        const people = children.map(child => {
            const enrolled = this.enrolled(o, child.id), healthy = enrolled && routerHealthy, configured = configuredMacs(this.store, child.id, this.fresh() ? o?.acceptedPolicy.people.find(p => p.id === child.id)?.macs ?? [] : []);
            const validUntil = Math.min(cached.observedAt ?? 0, o?.routerTime ?? 0) + OBSERVATION_FRESH_SECONDS + 1, allowance = allowanceView(o, healthy, child.id);
            if (!enrolled) allEnrolled = false;
            const activeEnd = o && healthy && paused && !paused.has(child.id) && o.acceptedPolicy.people.some(p => p.id === child.id)
                ? activeScheduleEnd(o.acceptedPolicy, config, child.id, o.routerTime, now) : null;
            const allowanceDeadline = typeof activeEnd === 'number' && clockDeadline !== undefined
                ? Math.min(activeEnd, validUntil, clockDeadline) : null;
            const skipAvailable = o !== null && allowanceDeadline !== null && allowanceDeadline > now && typeof activeEnd === 'number' &&
                typeof scheduleSkipDeadline(config, o.routerTime, activeEnd, o.acceptedPolicy.allowances?.find(a => a.person === child.id)?.until ?? 0) === 'number';
            const latest = this.store.get<IntegrationOperation>('SELECT * FROM operations WHERE id IN (SELECT id FROM operations WHERE person_id=?1 UNION SELECT operation_id FROM operation_people WHERE person_id=?1) ORDER BY created_at DESC,rowid DESC LIMIT 1', child.id);
            const dto = latest ? this.dto(latest, actor) : null;
            if (latest && ['pending', 'unknown'].includes(latest.state)) errors.push(latest.error ?? 'awaiting_operator_dispatch');
            return {id: child.id, name: child.name, kind: child.kind, devices: devicesOf(this.store, child.id).map(d => ({id: d.id, label: d.label, ...(d.state === 'active' ? {} : {change: d.state === 'enrolling' ? 'adding' as const : d.state === 'moving' ? 'moving' as const : 'removing' as const}),
                evidence: deviceEvidence({source: 'router-policy', now: this.now(), sourceObservedAt: o?.routerTime ?? null, serviceReceivedAt: cached.observedAt, personId: child.id, mac: d.identifier, configuredMacs: configured,
                    policy: o?.acceptedPolicy ?? null, status: o?.status ?? null, readError: Boolean(info.observation_error || o?.errors.length), generationMatches: o?.generation === config.router.generation})})),
                manualPause: o?.acceptedPolicy.pauses.find(a => a.person === child.id) ?? null, effectiveManualPause: o?.status.effectivePauses.find(a => a.person === child.id) ?? null,
                ...this.scheduleList(child.id),
                ...(editable ? {
                    scheduleAllowanceValidUntil: allowanceDeadline !== null && allowanceDeadline > now ? allowanceDeadline : null,
                    scheduleSkipTonightAvailable: skipAvailable,
                } : {}),
                ...scheduleWithAllowance(this.scheduleState(o, enrolled, healthy, validUntil, child.id), allowance, validUntil),
                allowance, pauseLabel: allowance ? null : this.pauseLabel(child.id, o?.status.effectivePauses.find(a => a.person === child.id)?.until),
                observationHealth: info.observation_error ? 'unreachable' as const : healthy ? 'healthy' as const : 'unconfirmed' as const, status: dto?.state ?? (healthy ? 'confirmed' as const : 'unknown' as const), latestOperation: dto,
                operationalAlerts: operationalAlerts({source: 'router-policy', now: this.now(), sourceObservedAt: o?.routerTime ?? null, serviceReceivedAt: cached.observedAt,
                    generationMatches: o?.generation === config.router.generation, readError: Boolean(info.observation_error || o?.errors.length), healthy,
                    drift: o?.status.drift === true, pauseUntil: o?.acceptedPolicy.pauses.find(pause => pause.person === child.id)?.until ?? null,
                    expiredEffectivePause: Boolean(o?.status.effectivePauses.some(pause => pause.person === child.id && pause.until > 0 && pause.until <= (o?.routerTime ?? 0))),
                    operation: dto, operationHealthy: dto?.currentHealthy === true})};
        });
        if (!allEnrolled) errors.push('pilot_device_not_enrolled');
        const healthy = routerHealthy && allEnrolled;
        return {...config.provenance, packetAcceptance: 'unmeasured', people,
            serviceDesiredRevision: normalizePolicy(JSON.parse(state.desired_json)).revision, routerDesiredRevision: o?.status.desiredRevision ?? null,
            routerConfirmedRevision: healthy ? o!.status.confirmedRevision : null, revisionToken: healthy && !info.active_operation_id ? this.token() : null,
            observedAt: cached.observedAt, statusAgeSeconds: cached.observedAt === null ? null : Math.max(0, this.now() - cached.observedAt), lastSuccessfulConfirmationAt: state.last_confirmation_at, errors: [...new Set(errors)]};
    }
    /** Editable integrations expose the child's committed windows, with kind selection only when recurring focus is enabled. */
    private scheduleList(child: string): Pick<PersonDTO, 'schedules' | 'schedulesEditable' | 'recurringFocusEditable'> {
        const {config} = this.store;
        if (!schedulesInDatabase(config)) return {};
        const recurring = recurringFocusEnabled(config);
        return {schedules: scheduleWindowsForDTO(this.store, child, recurring), schedulesEditable: true, ...(recurring ? {recurringFocusEditable: true} : {})};
    }
    /**
     * Flag off: main's schedule view. Flag schedules.editable on (unverified on this router): always the committed windows, never the
     * manifest or the observation; their state is known only while the router holds the child in a healthy observation (an unowned
     * observation is never stored and sets observation_error, so it is never healthy).
     */
    private scheduleState(o: RPCObservation | null, enrolled: boolean, healthy: boolean, validUntil: number, child: string) {
        const config = this.store.config;
        if (!schedulesInDatabase(config)) return integrationScheduleState(enrolled ? o!.acceptedPolicy : config.enrollment, config, o?.routerTime ?? null, healthy, this.now(), validUntil, child);
        const held = o?.acceptedPolicy.people.some(p => p.id === child) === true;
        return integrationScheduleState({...config.enrollment, schedules: scheduleWindows(this.store)}, config, o?.routerTime ?? null, healthy && held, this.now(), validUntil, child);
    }
    /**
     * 'focus' only while the pause in force IS the one the child's latest pause-changing operation set, and that operation carried the
     * focus label. A later manual pause, bulk pause, resume or expiry therefore clears it; the router never sees the label.
     * Only confirmed or pending operations count (a failed or conflicted newer one changed nothing) and "latest" is insertion order,
     * so a service clock step backwards cannot reorder them. The caller passes null while an allowance lifts the pause.
     */
    private pauseLabel(child: string, inForceUntil: number | undefined): 'focus' | null {
        if (inForceUntil === undefined) return null;
        const latest = this.store.get<IntegrationOperation>("SELECT * FROM operations WHERE action IN ('pause','resume','pause_all','resume_all') AND state IN ('confirmed','pending') AND id IN (SELECT id FROM operations WHERE person_id=?1 UNION SELECT operation_id FROM operation_people WHERE person_id=?1) ORDER BY rowid DESC LIMIT 1", child);
        if (!latest || latest.action !== 'pause' || (JSON.parse(latest.request_json) as {label?: string}).label !== 'focus') return null;
        return (JSON.parse(latest.payload_json) as RouterPolicy).pauses.find(p => p.person === child)?.until === inForceUntil ? 'focus' : null;
    }
    /**
     * For the child request page: when the one-shot focus window in force ends, else null. Stricter than pauseLabel: also null when
     * focus.enabled is off, the router state is stale or unconfirmed, an allowance lifts the pause, or the deadline has passed.
     */
    focusUntil(person: string): number | null {
        if (this.store.config.focus?.enabled !== true) return null;
        const o = this.store.observation().value;
        if (o === null || !activeChildren(this.store).some(child => child.id === person) || !this.enrolled(o, person) || !this.routerHealthy() || allowanceView(o, true, person)) return null;
        const until = o.status.effectivePauses.find(p => p.person === person)?.until;
        return until !== undefined && until > Math.max(this.now(), o.routerTime) && this.pauseLabel(person, until) === 'focus' ? until : null;
    }
    /** Admin-only, scoped: device identifiers never reach parents. */
    devices(actor: Actor) {
        if (actor.role !== 'admin') throw new AppError(403, 'admin_required');
        return {...this.store.config.provenance, devices: activeChildren(this.store).filter(child => actor.personIds.includes(child.id))
            .flatMap(child => devicesOf(this.store, child.id).map(d => ({id: d.id, label: d.label, mac: d.identifier, personId: child.id, state: d.state})))};
    }
    private automaticEnabled(): boolean {
        return !!this.store.config.dispatch?.enabled && this.store.get<{enabled: number}>('SELECT enabled FROM automatic_dispatch WHERE singleton=1')?.enabled === 1;
    }
}
