/**
 * Fictional router for the integration-mode demo (`npm run demo:integration`). It answers the same asynchronous calls as the SSH transport
 * (`rpc-status`, `rpc-sync`, `rpc-inventory`, `rpc-scope-add|remove`) from memory. No network, SSH, key or target configuration exists here,
 * and nothing it reports is real. State is discarded when the process ends; the launcher keeps the service database in a matching temporary
 * directory so the two can never disagree after a restart.
 */
import { SSHRouter } from '../../service/src/ssh-router.ts';
import { RouterTransportError } from '../../service/src/router-transport.ts';
import { routerScopeOf } from '../../service/src/integration-config.ts';
import type { IntegrationConfig } from '../../service/src/integration-config.ts';
import type { AsyncRouter, DispatchKind, FrozenInvocation } from '../../service/src/router-transport.ts';
import { normalizeEnvelope, policyDigest, requestDigest, scopeDigest } from '../../shared/src/router-rpc.ts';
import type { RPCEnvelope, RPCObservation, RPCReceipt } from '../../shared/src/router-rpc.ts';
import type { ScopeChange, ScopeReply } from '../../shared/src/router-scope.ts';
import { effectiveAllowances, effectivePauses } from '../../shared/src/router-schema.ts';
import type { RouterPolicy } from '../../shared/src/router-schema.ts';
import { normalizeRouterInventory } from '../../shared/src/router-inventory.ts';
import type { RouterInventory } from '../../shared/src/router-inventory.ts';
import type { RouterActivity } from '../../shared/src/router-activity.ts';

/** A device that is, or can be put, on the fictional Wi-Fi: the router only lets a device into its scope once it has seen it. */
export interface DemoDevice { mac: string; ipv4: string; hostname: string }

export class FakeIntegrationRouter implements AsyncRouter {
    readonly config: IntegrationConfig;
    readonly now: () => number;
    private readonly ssh: SSHRouter;
    private policy: RouterPolicy;
    private readonly receipts = new Map<string, RPCReceipt>();
    private scope: string[];
    private readonly known: DemoDevice[];
    private readonly seen = new Set<string>();
    /** Every scope change the fictional router has committed, newest last (for the console and tests; addresses are fictional). */
    readonly log: {action: 'add' | 'remove'; mac: string; at: number}[] = [];
    constructor(config: IntegrationConfig, devices: readonly DemoDevice[], options: {now?: () => number; seen?: readonly string[]} = {}) {
        this.config = config; this.ssh = new SSHRouter(config); this.now = options.now ?? (() => Math.floor(Date.now() / 1000));
        this.policy = config.enrollment; this.scope = [...routerScopeOf(config)].sort(); this.known = [...devices].sort((a, b) => a.mac < b.mac ? -1 : 1);
        for (const mac of options.seen ?? []) this.setSeen(mac, true);
    }
    /** Put a known device on the fictional network (or take it off). Only the demo's own devices can be toggled. */
    setSeen(mac: string, present: boolean): boolean {
        if (!this.known.some(d => d.mac === mac)) return false;
        if (present) this.seen.add(mac); else this.seen.delete(mac);
        return true;
    }
    devices(): (DemoDevice & {onNetwork: boolean; inScope: boolean})[] { return this.known.map(d => ({...d, onNetwork: this.seen.has(d.mac), inScope: this.scope.includes(d.mac)})); }
    currentScope(): readonly string[] { return this.scope; }
    invocation(kind: DispatchKind, envelope?: RPCEnvelope, operationId?: string, scope?: ScopeChange): FrozenInvocation { return this.ssh.invocation(kind, envelope, operationId, scope); }

    async invoke(i: FrozenInvocation): Promise<RPCObservation> {
        if (i.kind !== 'observe' && i.kind !== 'receipt' && i.kind !== 'apply') throw new RouterTransportError('invalid_dispatch_kind', 'not_delivered');
        if (i.kind === 'apply') {
            const e = normalizeEnvelope(JSON.parse(i.stdin));
            if (e.expected_revision !== this.policy.revision || e.expected_digest !== policyDigest(this.policy)) throw new RouterTransportError('router_rpc_conflict');
            this.policy = e.policy;
            this.receipts.set(e.operation_id, {operationId: e.operation_id, requestDigest: requestDigest(e), baseRevision: e.expected_revision, baseDigest: e.expected_digest,
                acceptedRevision: e.policy.revision, acceptedDigest: policyDigest(e.policy), outcome: 'accepted', current: true});
        }
        const current = [...this.receipts.values()].find(r => r.acceptedDigest === policyDigest(this.policy));
        const requested = i.operationId ? this.receipts.get(i.operationId) : current;
        const receipt = requested ? {...requested, current: requested.acceptedDigest === policyDigest(this.policy)} : null;
        const o = this.observation(receipt);
        o.currentOperationId = current?.operationId ?? null;
        return o;
    }
    private observation(receipt: RPCReceipt | null): RPCObservation {
        const policy = this.policy, time = this.now();
        // Like cf_enforced_policy: an active allowance lifts the person's pause, so their MACs are not observed paused.
        const kids = policy.people.flatMap(p => p.macs).sort(), effective = effectivePauses(policy, time), allowed = new Set(effectiveAllowances(policy, time).map(a => a.person));
        return {rpc_version: 1, generation: this.config.router.generation, acceptedPolicy: policy, policyDigest: policyDigest(policy), currentOperationId: receipt?.current ? receipt.operationId : null,
            routerTime: time, receipt, errors: [], scope: [...this.scope], scopeSha: scopeDigest(this.scope),
            status: {ok: true, desiredRevision: policy.revision, confirmedRevision: policy.revision, desiredPauses: policy.pauses, effectivePauses: effective,
                ...(policy.allowances ? {desiredAllowances: policy.allowances, effectiveAllowances: effectiveAllowances(policy, time)} : {}),
                observed: {kids, paused: effective.filter(p => !allowed.has(p.person)).flatMap(p => policy.people.find(person => person.id === p.person)!.macs).sort()},
                drift: false, errors: [], capabilities: {ipv6: true, conntrack: true, nativeKernelConfirmed: true, addressCoverageComplete: true, routerCompatibilityVerified: false}}};
    }
    async invokeActivity(i: FrozenInvocation): Promise<RouterActivity> {
        if (i.kind !== 'activity') throw new RouterTransportError('invalid_dispatch_kind', 'not_delivered');
        throw new RouterTransportError('activity_unavailable_in_demo', 'not_delivered');
    }
    /** What `rpc-inventory --json` would list: the devices currently on the network, never a protected address. */
    async invokeInventory(i: FrozenInvocation): Promise<RouterInventory> {
        if (i.kind !== 'inventory') throw new RouterTransportError('invalid_dispatch_kind', 'not_delivered');
        const devices = this.known.filter(d => this.seen.has(d.mac) && !this.config.protectedMacs.includes(d.mac)).map(d => ({mac: d.mac, ipv4: [d.ipv4], hostname: d.hostname, source: 'both' as const}));
        return normalizeRouterInventory({inventory_version: 1, generation: this.config.router.generation, routerTime: this.now(), devices, truncated: false, errors: []},
            {generation: this.config.router.generation, protectedMacs: this.config.protectedMacs});
    }
    /** Mirrors cf_scope_run for the service verbs: the same refusal order, one commit, one reply. */
    async invokeScope(i: FrozenInvocation): Promise<ScopeReply> {
        const change = i.scope;
        if (i.kind !== 'scope' || !change) throw new RouterTransportError('invalid_dispatch_kind', 'not_delivered');
        const refuse = (code: string): ScopeReply => ({ok: false, code});
        if (change.base !== scopeDigest(this.scope)) return refuse('scope_base_conflict');
        if (change.action === 'add') {
            if (this.config.protectedMacs.includes(change.mac)) return refuse('scope_mac_protected');
            if (!this.seen.has(change.mac)) return refuse('scope_no_evidence');
            if (this.scope.includes(change.mac)) return refuse('scope_mac_present');
            if (this.scope.length >= 256) return refuse('scope_full');
        } else {
            if (!this.scope.includes(change.mac)) return refuse('scope_mac_absent');
            if (routerScopeOf(this.config).includes(change.mac)) return refuse('scope_mac_in_floor');
            if (this.policy.people.some(p => p.macs.includes(change.mac))) return refuse('scope_mac_in_use');
        }
        const old = scopeDigest(this.scope);
        this.scope = (change.action === 'add' ? [...this.scope, change.mac] : this.scope.filter(m => m !== change.mac)).sort();
        this.log.push({action: change.action, mac: change.mac, at: this.now()});
        return {ok: true, action: change.action, mac: change.mac, oldScopeSha: old, scopeSha: scopeDigest(this.scope), scopeCount: this.scope.length};
    }
}
