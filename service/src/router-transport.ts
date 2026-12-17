import type { RPCObservation, RPCEnvelope } from '../../shared/src/router-rpc.ts';
import type { RouterActivity } from '../../shared/src/router-activity.ts';
import type { RouterInventory } from '../../shared/src/router-inventory.ts';
import type { ScopeChange, ScopeReply } from '../../shared/src/router-scope.ts';
export type DispatchKind = 'observe' | 'apply' | 'receipt' | 'activity' | 'inventory' | 'scope';
export interface FrozenInvocation {
    executable: '/usr/bin/ssh'; argv: string[]; stdin: string; deadlineMs: number;
    kind: DispatchKind; operationId: string | null; requestDigest: string;
    /** Only a `scope` invocation carries one: the exact router scope change, so it can be re-derived and compared before any spawn. */
    scope?: ScopeChange;
}
/** Asked before a write the router refused as busy is sent again: a resend is a new send, so it needs the claim's authority again. */
export type MayResend = () => boolean;
/** Network I/O consumes a bounded frozen invocation under maintenance or owner authority. */
export interface AsyncRouter {
    invocation(kind: DispatchKind, envelope?: RPCEnvelope, operationId?: string, scope?: ScopeChange): FrozenInvocation;
    invoke(invocation: FrozenInvocation, mayResend?: MayResend): Promise<RPCObservation>;
    /** Read-only counters (`cfctl rpc-activity --json`); only an `activity` invocation is accepted. */
    invokeActivity(invocation: FrozenInvocation): Promise<RouterActivity>;
    /** Read-only listing (`cfctl rpc-inventory --json`). Resolves only a valid v1 reply; every other outcome is a RouterTransportError. */
    invokeInventory(invocation: FrozenInvocation): Promise<RouterInventory>;
    /** `cfctl rpc-scope-add|remove`. Resolves a valid reply, an ok:false refusal included; any transport or parse failure is a RouterTransportError (delivery `possible` once spawned). */
    invokeScope(invocation: FrozenInvocation, mayResend?: MayResend): Promise<ScopeReply>;
}
export class RouterTransportError extends Error {
    readonly code: string;
    readonly delivery: 'not_delivered' | 'possible';
    /** The remote command's exit status when the child exited nonzero without usable output; otherwise null. */
    readonly exitCode: number | null;
    constructor(code: string, delivery: 'not_delivered' | 'possible' = 'possible', exitCode: number | null = null) {
        super(code); this.code = code; this.delivery = delivery; this.exitCode = exitCode;
    }
}
