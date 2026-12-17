import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IntegrationConfig } from '../../src/integration-config.ts';
import { IntegrationStore } from '../../src/integration-db.ts';
import { IntegrationPolicy } from '../../src/integration-policy.ts';
import { IntegrationWorker } from '../../src/integration-worker.ts';
import { SSHRouter, inventoryFromReply } from '../../src/ssh-router.ts';
import { RouterTransportError } from '../../src/router-transport.ts';
import { normalizeRouterActivity } from '../../../shared/src/router-activity.ts';
import type { RouterActivity } from '../../../shared/src/router-activity.ts';
import type { RouterInventory } from '../../../shared/src/router-inventory.ts';
import type { AsyncRouter, FrozenInvocation, DispatchKind } from '../../src/router-transport.ts';
import { normalizeEnvelope, policyDigest, requestDigest, scopeDigest } from '../../../shared/src/router-rpc.ts';
import type { ScopeChange, ScopeReply } from '../../../shared/src/router-scope.ts';
import { routerScopeOf } from '../../src/integration-config.ts';
import type { RPCObservation, RPCEnvelope, RPCReceipt } from '../../../shared/src/router-rpc.ts';
import { normalizePolicy, effectivePauses, effectiveAllowances } from '../../../shared/src/router-schema.ts';
import type { RouterPolicy } from '../../../shared/src/router-schema.ts';
import type { Actor } from '../../../shared/src/contracts.ts';

export function testConfig(dir: string): IntegrationConfig {
    return {version: 1, mode: 'integration', port: 4273, dataDir: dir,
        router: {host: '192.168.1.1', user: 'root', port: 22, knownHosts: join(dir, 'known_hosts'), hostFingerprint: 'SHA256:' + 'A'.repeat(43), agentSocket: join(dir, 'agent.sock'), publicIdentity: join(dir, 'service.pub'), publicKeyFingerprint: 'SHA256:' + 'B'.repeat(43), generation: 'a'.repeat(64)},
        person: {id: 'pilot', name: 'Explicit test person', device: {id: 'phone', label: 'Explicit test device', mac: '02:10:20:30:40:50'}},
        protectedMacs: ['02:10:20:30:40:51'], accounts: [{id: 'operator', displayName: 'Test operator', role: 'admin', personIds: ['pilot']}, {id: 'parent', displayName: 'Test parent', role: 'parent', personIds: ['pilot']}],
        enrollment: normalizePolicy({version: 1, revision: 0, people: [{id: 'pilot', macs: ['02:10:20:30:40:50']}], pauses: [], schedules: []}),
        origin: 'http://localhost:4273', host: 'localhost:4273', manifestDigest: 'b'.repeat(64), targetDigest: 'c'.repeat(64), provenance: {source: 'real-router-integration', integrationScope: 'd'.repeat(64), routerCompatibilityVerified: false}};
}
export const actor: Actor = {id: 'operator', displayName: 'Test operator', role: 'admin', personIds: ['pilot'], permissionVersion: '1'};
export function observation(config: IntegrationConfig, policy: RouterPolicy, time: number, receipt: RPCReceipt | null = null): RPCObservation {
    // Like cf_enforced_policy: an active allowance lifts the person's pause, so their MACs are not observed paused.
    const kids = policy.people.flatMap(p => p.macs).sort(), effective = effectivePauses(policy, time), allowed = new Set(effectiveAllowances(policy, time).map(a => a.person));
    return {rpc_version: 1, generation: config.router.generation, acceptedPolicy: policy, policyDigest: policyDigest(policy), currentOperationId: receipt?.current ? receipt.operationId : null,
        routerTime: time, receipt, errors: [], status: {ok: true, desiredRevision: policy.revision, confirmedRevision: policy.revision, desiredPauses: policy.pauses, effectivePauses: effective,
            ...(policy.allowances ? {desiredAllowances: policy.allowances, effectiveAllowances: effectiveAllowances(policy, time)} : {}),
            observed: {kids, paused: effective.filter(p => !allowed.has(p.person)).flatMap(p => policy.people.find(person => person.id === p.person)!.macs).sort()}, drift: false, errors: [], capabilities: {ipv6: true, conntrack: true, nativeKernelConfirmed: true, addressCoverageComplete: true, routerCompatibilityVerified: false}}};
}
/** Explicit fake transport for integration tests; never imported by an integration entry point. */
export class TestRouter implements AsyncRouter {
    readonly ssh: SSHRouter;
    readonly config: IntegrationConfig;
    readonly store: IntegrationStore;
    readonly now: () => number;
    policy: RouterPolicy;
    receipts = new Map<string, RPCReceipt>();
    calls: FrozenInvocation[] = [];
    failure: RouterTransportError | null = null;
    afterApplyFailure: RouterTransportError | null = null;
    transform: ((o: RPCObservation) => RPCObservation) | null = null;
    defer: Promise<void> | null = null;
    activity: unknown = null;
    /** Raw stdout of `cfctl rpc-inventory --json`, parsed by the real classifier; null behaves like an old router (exit 2, no output). */
    inventoryText: string | null = null;
    inventoryFailure: RouterTransportError | null = null;
    inventoryDefer: Promise<void> | null = null;
    /** Simulated wall time a call takes: the clock moves AFTER the reply is built (router time = call start, as on a real router), then onReturn runs. */
    spend: Partial<Record<DispatchKind, number>> = {};
    elapse: ((seconds: number) => void) | null = null;
    onReturn: ((kind: DispatchKind) => void) | null = null;
    /** Like rpc.sh: an rpc-sync refused under the lock before any write (e.g. a managed device without an address). */
    reject: string | null = null;
    /** Like cf_error_record: a refused transition leaves runtime/error, so status stays not-ok until a later confirmation. */
    runtimeError: string | null = null;
    /** Runs right after an accepted apply, e.g. to simulate a later out-of-band router change. */
    afterApply: (() => void) | null = null;
    /** Simulated rpc-allowed (starts as the manifest floor), the br-lan evidence `rpc-scope-add` needs, and what each call did. */
    scope: string[];
    scopeSeen = new Set<string>();
    scopeCalls: ScopeChange[] = [];
    /** Only then do observations carry `scope`/`scopeSha`, as a router that has them does. */
    reportScope = false;
    scopeFailure: RouterTransportError | null = null;
    /** The router commits, then the reply is lost (a transport timeout): delivery stays possible. */
    scopeReplyLost = false;
    /** An old cfctl-ssh: exits 2 silently, never runs anything. */
    scopeOldRouter = false;
    scopeDefer: Promise<void> | null = null;
    /** Runs while a write is in flight, with the caller's answer to "may this still be sent again?" (ssh-router.ts asks before a resend). */
    duringSend: ((mayResend: () => boolean) => void) | null = null;
    constructor(store: IntegrationStore, now: () => number) { this.store = store; this.config = store.config; this.ssh = new SSHRouter(this.config); this.now = now; this.policy = store.config.enrollment; this.scope = [...routerScopeOf(store.config)].sort(); }
    invocation(kind: DispatchKind, envelope?: RPCEnvelope, operationId?: string, scope?: ScopeChange): FrozenInvocation { return this.ssh.invocation(kind, envelope, operationId, scope); }
    /** Mirrors cf_scope_run for the service verbs: the same refusal order, one commit, one JSON line. */
    async invokeScope(i: FrozenInvocation, mayResend?: () => boolean): Promise<ScopeReply> {
        if (this.store.db.isTransaction) throw new Error('test_network_transaction');
        if (mayResend) this.duringSend?.(mayResend);
        this.calls.push(i);
        const change = i.scope;
        if (i.kind !== 'scope' || !change) throw new RouterTransportError('invalid_dispatch_kind', 'not_delivered');
        this.scopeCalls.push(change);
        if (this.scopeDefer) await this.scopeDefer;
        if (this.scopeFailure) throw this.scopeFailure;
        if (this.scopeOldRouter) throw new RouterTransportError('ssh_exit_failed', 'possible', 2);
        const refuse = (code: string): ScopeReply => ({ok: false, code});
        if (change.base !== scopeDigest(this.scope)) return refuse('scope_base_conflict');
        if (change.action === 'add') {
            if (this.config.protectedMacs.includes(change.mac)) return refuse('scope_mac_protected');
            if (!this.scopeSeen.has(change.mac)) return refuse('scope_no_evidence');
            if (this.scope.includes(change.mac)) return refuse('scope_mac_present');
            if (this.scope.length >= 256) return refuse('scope_full');
        } else {
            if (!this.scope.includes(change.mac)) return refuse('scope_mac_absent');
            if (routerScopeOf(this.config).includes(change.mac)) return refuse('scope_mac_in_floor');
            if (this.policy.people.some(p => p.macs.includes(change.mac))) return refuse('scope_mac_in_use');
        }
        const old = scopeDigest(this.scope);
        this.scope = (change.action === 'add' ? [...this.scope, change.mac] : this.scope.filter(m => m !== change.mac)).sort();
        if (this.scopeReplyLost) throw new RouterTransportError('ssh_timeout');
        return {ok: true, action: change.action, mac: change.mac, oldScopeSha: old, scopeSha: scopeDigest(this.scope), scopeCount: this.scope.length};
    }
    async invokeActivity(i: FrozenInvocation): Promise<RouterActivity> {
        if (this.store.db.isTransaction) throw new Error('test_network_transaction');
        this.calls.push(i);
        if (this.defer) await this.defer;
        if (this.failure) throw this.failure;
        return normalizeRouterActivity(this.activity);
    }
    async invokeInventory(i: FrozenInvocation): Promise<RouterInventory> {
        if (this.store.db.isTransaction) throw new Error('test_network_transaction');
        this.calls.push(i);
        if (this.inventoryDefer) await this.inventoryDefer;
        if (this.inventoryFailure) throw this.inventoryFailure;
        if (this.inventoryText === null) throw new RouterTransportError('inventory_unavailable:old_router');
        const reply = inventoryFromReply(this.inventoryText, this.config);
        this.spent('inventory');
        return reply;
    }
    private spent(kind: DispatchKind): void {
        if (this.spend[kind]) this.elapse?.(this.spend[kind]!);
        this.onReturn?.(kind);
    }
    async invoke(i: FrozenInvocation, mayResend?: () => boolean): Promise<RPCObservation> {
        if (i.kind === 'apply' && mayResend) this.duringSend?.(mayResend);
        const result = await this.invokeNow(i);
        this.spent(i.kind);
        return result;
    }
    private async invokeNow(i: FrozenInvocation): Promise<RPCObservation> {
        if (this.store.db.isTransaction) throw new Error('test_network_transaction');
        this.calls.push(i);
        if (this.defer) await this.defer;
        if (this.failure) throw this.failure;
        if (i.kind === 'apply' && this.reject) {
            const code = this.reject;
            if (code === 'incomplete_transition_address_coverage') this.runtimeError = code;
            const current = [...this.receipts.values()].find(r => r.acceptedDigest === policyDigest(this.policy));
            const refused = observation(this.config, this.policy, this.now(), null);
            refused.currentOperationId = current?.operationId ?? null; refused.errors = [code];
            refused.status = {...refused.status, ok: false, errors: [code]};
            return this.transform ? this.transform(refused) : refused;
        }
        if (i.kind === 'apply') {
            const e = normalizeEnvelope(JSON.parse(i.stdin));
            if (e.expected_revision !== this.policy.revision || e.expected_digest !== policyDigest(this.policy)) throw new RouterTransportError('test_rpc_conflict');
            this.policy = e.policy; this.runtimeError = null;
            this.receipts.set(e.operation_id, {operationId: e.operation_id, requestDigest: requestDigest(e), baseRevision: e.expected_revision, baseDigest: e.expected_digest, acceptedRevision: e.policy.revision, acceptedDigest: policyDigest(e.policy), outcome: 'accepted', current: true});
            this.afterApply?.();
            if (this.afterApplyFailure) throw this.afterApplyFailure;
        }
        const current = [...this.receipts.values()].find(r => r.acceptedDigest === policyDigest(this.policy));
        const requested = i.operationId ? this.receipts.get(i.operationId) : current;
        const receipt = requested ? {...requested, current: requested.acceptedDigest === policyDigest(this.policy)} : null;
        const result = observation(this.config, this.policy, this.now(), receipt);
        result.currentOperationId = current?.operationId ?? null;
        if (this.runtimeError) result.status = {...result.status, ok: false, errors: ['previous_apply_failed']};
        if (this.reportScope) { result.scope = [...this.scope]; result.scopeSha = scopeDigest(this.scope); }
        return this.transform ? this.transform(result) : result;
    }
}
/** Per-run values: UUIDs, 64-hex digests and 32-byte base64url ids (both derived from random ids, or random themselves). */
const RANDOMISH = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|(?<![0-9a-f])[0-9a-f]{64}(?![0-9a-f])|(?<![\w-])[\w-]{43}(?![\w-])/g;
/**
 * Every table's rows (natural order) as text, with the temporary data directory and per-run values replaced by first-seen indices, so
 * two runs of one scenario compare equal exactly when they stored the same rows with the same equalities. The one-time schedule seed
 * marker and the seeded schedule_windows rows are left out. An empty label-intent table is also omitted; unexpected rows still change the snapshot.
 */
export function storeDump(store: IntegrationStore): string {
    const tables = store.all<{name: string}>("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('schedule_seed','schedule_windows') AND (name <> 'schedule_kind_intents' OR EXISTS (SELECT 1 FROM schedule_kind_intents)) AND (name <> 'scope_applies' OR EXISTS (SELECT 1 FROM scope_applies)) ORDER BY name");
    const text = JSON.stringify(tables.map(t => [t.name, store.all(`SELECT * FROM "${t.name}"`)])).replaceAll(store.config.dataDir, '<dataDir>');
    const seen = new Map<string, number>();
    return text.replace(RANDOMISH, u => `#${seen.get(u) ?? seen.set(u, seen.size).size - 1}`);
}
/** Optional schedules manifest key (absent by default) and a hook that sees the store just before it closes (schedule parity tests). */
export interface FixtureOptions { schedules?: {editable: boolean}; scopeApply?: {enabled: boolean}; /** Manifest enrollment carries one nonempty cross-midnight window (and a scheduleClock). */ crossMidnight?: boolean; beforeClose?: (store: IntegrationStore) => void }
const crossMidnightManifest = () => ({scheduleClock: {timezone: 'UTC'}, enrollment: normalizePolicy({version: 1, revision: 0, people: [{id: 'pilot', macs: ['02:10:20:30:40:50']}], pauses: [], schedules: [{person: 'pilot', id: 'night', weekdays: ['Mon' as const, 'Tue' as const], start: '20:30', stop: '07:00'}]})});
export function integrationFixture(options: FixtureOptions = {}) {
    const dir = mkdtempSync(join(tmpdir(), 'cf-integration-test-')), config: IntegrationConfig = {...testConfig(dir), ...(options.schedules ? {schedules: options.schedules} : {}), ...(options.scopeApply ? {scopeApply: options.scopeApply} : {}), ...(options.crossMidnight ? crossMidnightManifest() : {})}, store = new IntegrationStore(config);
    let clock = 1791691200;
    const now = () => clock, policy = new IntegrationPolicy(store, now), router = new TestRouter(store, now), worker = new IntegrationWorker(store, router, now);
    router.elapse = seconds => { clock += seconds; };
    return {dir, config, store, now, policy, router, worker, advance: (seconds: number) => {clock += seconds;}, cleanup: () => {options.beforeClose?.(store); store.close(); rmSync(dir, {recursive: true, force: true});},
        observe: async () => { const plan = worker.prepare('observe'); await worker.execute(plan, plan.scriptSha256); },
        pause: (until = 0, key = 'test_key_123456789') => policy.mutate(actor, 'pilot', 'pause', {until}, policy.people(actor).revisionToken!, key)};
}
