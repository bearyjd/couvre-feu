import { object, parseJSON } from './json.ts';
import { AppError } from './errors.ts';
import { mac as canonicalMac } from './router-schema.ts';

/**
 * Output contract of `cfctl rpc-scope-add|rpc-scope-remove` (docs/contracts/tier1-rpc.md, scope administration), one JSON line:
 * success `{ok:true,action,mac,oldScopeSha,scopeSha,scopeCount,errors:[]}`, refusal `{ok:false,errors:[code]}`. Strict: any other
 * shape is rejected, and a reply that does not parse leaves the outcome UNKNOWN to the caller (the router may have committed).
 */
export type ScopeAction = 'add' | 'remove';
export interface ScopeChange { id: string; action: ScopeAction; mac: string; base: string }
export type ScopeReply =
    | {ok: true; action: ScopeAction; mac: string; oldScopeSha: string; scopeSha: string; scopeCount: number}
    | {ok: false; code: string};
export const SCOPE_APPLY_ID = /^scope_apply_[0-9a-f]{12}$/;
const SHA = /^[0-9a-f]{64}$/;
const CODE = /^[a-z][a-z0-9_]{0,63}$/;
const invalid = (): never => { throw new AppError(400, 'invalid_router_scope_reply'); };

/** A scope change as the transport sends it: validated here so no caller can put anything else on the command line. */
export function checkScopeChange(change: unknown): ScopeChange {
    const o = object(change, ['id', 'action', 'mac', 'base']);
    if (typeof o.id !== 'string' || !SCOPE_APPLY_ID.test(o.id)) invalid();
    if (o.action !== 'add' && o.action !== 'remove') invalid();
    let mac: string;
    try { mac = canonicalMac(o.mac); } catch { return invalid(); }
    if (typeof o.base !== 'string' || !SHA.test(o.base)) invalid();
    return {id: o.id as string, action: o.action as ScopeAction, mac, base: o.base as string};
}
export function parseScopeReply(text: string, expected: Pick<ScopeChange, 'action' | 'mac'>): ScopeReply {
    const lines = text.split('\n').filter(line => line.trim() !== '');
    if (lines.length !== 1) invalid();
    const raw = object(parseJSON(lines[0]!), ['ok', 'errors'], ['action', 'mac', 'oldScopeSha', 'scopeSha', 'scopeCount']);
    if (!Array.isArray(raw.errors) || raw.errors.some(code => typeof code !== 'string' || !CODE.test(code))) invalid();
    const errors = raw.errors as string[];
    if (raw.ok === false) {
        if (errors.length !== 1 || ['action', 'mac', 'oldScopeSha', 'scopeSha', 'scopeCount'].some(key => raw[key] !== undefined)) invalid();
        return {ok: false, code: errors[0]!};
    }
    if (raw.ok !== true || errors.length !== 0) invalid();
    // Keys are camelCase (cfctl's scope output), so this is the plain duplicate-aware parser, not router mode.
    // The router reports the plain verb name; it must be the one we sent, for the MAC we sent.
    if (raw.action !== `scope-${expected.action}` || raw.mac !== expected.mac) invalid();
    if (typeof raw.oldScopeSha !== 'string' || !SHA.test(raw.oldScopeSha) || typeof raw.scopeSha !== 'string' || !SHA.test(raw.scopeSha)) invalid();
    if (!Number.isInteger(raw.scopeCount) || (raw.scopeCount as number) < 0 || (raw.scopeCount as number) > 256) invalid();
    return {ok: true, action: expected.action, mac: expected.mac, oldScopeSha: raw.oldScopeSha as string, scopeSha: raw.scopeSha as string, scopeCount: raw.scopeCount as number};
}
