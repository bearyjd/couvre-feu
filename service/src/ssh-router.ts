import { setTimeout as sleep } from 'node:timers/promises';
import { spawn } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { validateTransportFiles } from './integration-config.ts';
import type { IntegrationConfig } from './integration-config.ts';
import { FORMAT_ONLY, normalizeEnvelope, parseObservation, requestDigest, rpcId, sha256 } from '../../shared/src/router-rpc.ts';
import type { RPCEnvelope, RPCObservation } from '../../shared/src/router-rpc.ts';
import { parseRouterActivity } from '../../shared/src/router-activity.ts';
import type { RouterActivity } from '../../shared/src/router-activity.ts';
import { classifyInventoryReply } from '../../shared/src/router-inventory.ts';
import type { RouterInventory } from '../../shared/src/router-inventory.ts';
import { checkScopeChange, parseScopeReply } from '../../shared/src/router-scope.ts';
import type { ScopeChange, ScopeReply } from '../../shared/src/router-scope.ts';
import { RouterTransportError } from './router-transport.ts';
import type { AsyncRouter, DispatchKind, FrozenInvocation, MayResend } from './router-transport.ts';

/** Inventory is polled on its own short budget; the claim lease and the dispatch_steps CHECK (1000..30000 ms) both accept it. */
export const INVENTORY_DEADLINE_MS = 8000;
/**
 * Transport failure -> the error the inventory poller records. An old cfctl-ssh exits 2 silently (D7); ssh's own failures (255: host-key
 * mismatch, auth) are returned as the distinct code `ssh_exit_255` so they are never hidden as "inventory unavailable".
 */
export function inventoryFailure(error: unknown): RouterTransportError {
    if (!(error instanceof RouterTransportError)) return new RouterTransportError('inventory_unavailable:invalid_router_inventory', 'not_delivered');
    if (error.code === 'ssh_exit_failed' && error.exitCode === 2) return new RouterTransportError('inventory_unavailable:old_router', error.delivery, 2);
    if (error.code === 'ssh_exit_failed' && error.exitCode === 255) return new RouterTransportError('ssh_exit_255', error.delivery, 255);
    return error;
}
/** Anything other than a valid v1 reply is `inventory_unavailable:<code>` (both old-router shapes, unknown version, parse failure). */
export function inventoryFromReply(text: string, config: IntegrationConfig): RouterInventory {
    const result = classifyInventoryReply(text, {generation: config.router.generation, protectedMacs: config.protectedMacs});
    if (!result.ok) throw new RouterTransportError(`inventory_unavailable:${result.code}`, 'not_delivered');
    return result.inventory;
}
export class SSHRouter implements AsyncRouter {
    readonly config: IntegrationConfig;
    readonly busySends: number;
    constructor(config: IntegrationConfig, busySends = BUSY_SENDS) { this.config = config; this.busySends = busySends; }
    invocation(kind: DispatchKind, envelope?: RPCEnvelope, operationId?: string, scope?: ScopeChange): FrozenInvocation {
        const r = this.config.router;
        const argv = ['-F', '/dev/null', '-T', '-p', String(r.port), '-i', r.publicIdentity,
            '-o', 'BatchMode=yes', '-o', 'PasswordAuthentication=no', '-o', 'KbdInteractiveAuthentication=no',
            '-o', 'PreferredAuthentications=publickey', '-o', 'IdentitiesOnly=yes', '-o', `IdentityAgent=${r.agentSocket}`,
            '-o', `UserKnownHostsFile=${r.knownHosts}`, '-o', 'GlobalKnownHostsFile=/dev/null', '-o', 'StrictHostKeyChecking=yes',
            '-o', 'UpdateHostKeys=no', '-o', 'VerifyHostKeyDNS=no', '-o', 'AddKeysToAgent=no',
            '-o', 'ForwardAgent=no', '-o', 'ForwardX11=no', '-o', 'ClearAllForwardings=yes', '-o', 'PermitLocalCommand=no',
            '-o', 'ControlMaster=no', '-o', 'ControlPath=none', '-o', 'ProxyCommand=none', '-o', 'ProxyJump=none',
            '-o', 'ConnectionAttempts=1', '-o', 'ConnectTimeout=5', '-o', 'ServerAliveInterval=5', '-o', 'ServerAliveCountMax=1',
            '-o', 'LogLevel=ERROR', '--', `${r.user}@${r.host}`];
        let stdin = '', op: string | null = null, digest: string, checked: ScopeChange | undefined;
        if (kind === 'scope') {
            // The only variable parts are a validated apply id, a verb, a colon-free canonical MAC and a 64-hex base; nothing else reaches the command line.
            if (envelope !== undefined || operationId !== undefined || scope === undefined) throw new RouterTransportError('invalid_dispatch_kind', 'not_delivered');
            try { checked = checkScopeChange(scope); } catch { throw new RouterTransportError('invalid_scope_change', 'not_delivered'); }
            argv.push(`cfctl rpc-scope-${checked.action} ${checked.mac.replaceAll(':', '')} --base ${checked.base}`);
            digest = sha256(`scope\n${r.generation}\n${checked.id}\n${checked.action}\n${checked.mac}\n${checked.base}\n`);
        } else if (scope !== undefined) throw new RouterTransportError('invalid_dispatch_kind', 'not_delivered');
        else if (kind === 'apply') {
            const e = normalizeEnvelope(envelope);
            if (e.generation !== r.generation) throw new RouterTransportError('generation_mismatch', 'not_delivered');
            stdin = JSON.stringify(e) + '\n'; op = e.operation_id; digest = requestDigest(e); argv.push('cfctl rpc-sync');
        } else {
            if (kind === 'receipt') op = rpcId(operationId);
            else if ((kind !== 'observe' && kind !== 'activity' && kind !== 'inventory') || envelope !== undefined || operationId !== undefined) throw new RouterTransportError('invalid_dispatch_kind', 'not_delivered');
            argv.push(kind === 'activity' ? 'cfctl rpc-activity --json' : kind === 'inventory' ? 'cfctl rpc-inventory --json' : `cfctl rpc-status --json${op ? ' ' + op : ''}`);
            digest = sha256(`${kind}\n${r.generation}\n${op ?? ''}\n`);
        }
        return {executable: '/usr/bin/ssh', argv, stdin, deadlineMs: kind === 'inventory' ? INVENTORY_DEADLINE_MS : 15000, kind, operationId: op, requestDigest: digest, ...(checked ? {scope: checked} : {})};
    }
    async invoke(invocation: FrozenInvocation, mayResend?: MayResend): Promise<RPCObservation> {
        if (invocation.kind === 'activity' || invocation.kind === 'inventory' || invocation.kind === 'scope') throw new RouterTransportError('invalid_dispatch_kind', 'not_delivered');
        const text = await this.run(invocation, mayResend);
        try { return parseObservation(text, FORMAT_ONLY); } catch { throw new RouterTransportError('invalid_router_response'); }
    }
    async invokeActivity(invocation: FrozenInvocation): Promise<RouterActivity> {
        if (invocation.kind !== 'activity') throw new RouterTransportError('invalid_dispatch_kind', 'not_delivered');
        const text = await this.run(invocation);
        try { return parseRouterActivity(text); } catch { throw new RouterTransportError('invalid_router_response'); }
    }
    async invokeInventory(invocation: FrozenInvocation): Promise<RouterInventory> {
        if (invocation.kind !== 'inventory') throw new RouterTransportError('invalid_dispatch_kind', 'not_delivered');
        let text: string;
        try { text = await this.run(invocation); } catch (error) { throw inventoryFailure(error); }
        return inventoryFromReply(text, this.config);
    }
    async invokeScope(invocation: FrozenInvocation, mayResend?: MayResend): Promise<ScopeReply> {
        if (invocation.kind !== 'scope' || !invocation.scope) throw new RouterTransportError('invalid_dispatch_kind', 'not_delivered');
        const change = invocation.scope, text = await this.run(invocation, mayResend);
        // Once spawned, a reply that does not parse says nothing about whether the router committed: delivery stays `possible`.
        try { return parseScopeReply(text, change); } catch { throw new RouterTransportError('invalid_router_response'); }
    }
    private async run(invocation: FrozenInvocation, mayResend?: MayResend): Promise<string> {
        const expected = invocation.kind === 'apply'
            ? this.invocation('apply', JSON.parse(invocation.stdin))
            : this.invocation(invocation.kind, undefined, invocation.operationId ?? undefined, invocation.scope);
        if (JSON.stringify(invocation) !== JSON.stringify(expected)) throw new RouterTransportError('invocation_changed', 'not_delivered');
        try { validateTransportFiles(this.config); } catch { throw new RouterTransportError('private_transport_configuration_unavailable', 'not_delivered'); }
        return sendWhenFree(deadlineMs => boundedChild(invocation.executable, invocation.argv, invocation.stdin, deadlineMs,
            {PATH: '/usr/bin:/bin', LANG: 'C', LC_ALL: 'C', SSH_AUTH_SOCK: this.config.router.agentSocket}, true), invocation.deadlineMs, {maxSends: this.busySends, mayResend});
    }
}
/**
 * The router's whole reply when another command holds one of its locks (router/lib/platform-bootstrap.sh). It is printed only there, before
 * the command reads or writes anything, so sending the same command again cannot apply it twice. The router's own once-a-minute `expire`
 * holds the locks for a few seconds, and nothing on the router waits for them.
 */
export const BUSY_REPLY = '{"ok":false,"errors":["platform_busy"]}';
const BUSY_SENDS = 3, BUSY_PAUSE_MS = 4000, BUSY_MIN_SEND_MS = 5000;
/** Sends again while the router answers that it is busy and the caller still wants it, all within one deadline. Anything else is returned. */
export async function sendWhenFree(send: (deadlineMs: number) => Promise<string>, deadlineMs: number, options: {
    time?: {now: () => number; pause: (ms: number) => Promise<unknown>}; maxSends?: number; mayResend?: MayResend;
} = {}): Promise<string> {
    const {time = {now: () => performance.now(), pause: (ms: number) => sleep(ms)}, maxSends = BUSY_SENDS, mayResend = () => true} = options;
    const end = time.now() + deadlineMs, busy = () => new RouterTransportError('router_busy', 'not_delivered');
    for (let sends = 1, budget = deadlineMs; ; sends++) {
        const reply = await send(budget);
        if (reply.trim() !== BUSY_REPLY) return reply;
        budget = Math.floor(end - time.now()) - BUSY_PAUSE_MS;
        if (sends >= maxSends || budget < BUSY_MIN_SEND_MS) throw busy();
        await time.pause(BUSY_PAUSE_MS);
        if (!mayResend()) throw busy();
    }
}
/** No shell, secret-bearing inherited environment, unbounded capture, or retry of its own (see sendWhenFree). */
export async function boundedChild(executable: string, argv: readonly string[], input: string, deadlineMs: number, env: NodeJS.ProcessEnv, allowNonzeroOutput = false): Promise<string> {
    if (Buffer.byteLength(input) > 65536 || deadlineMs < 1 || deadlineMs > 30000) throw new RouterTransportError('invalid_transport_bounds', 'not_delivered');
    return new Promise((resolve, reject) => {
        let child: ChildProcessWithoutNullStreams;
        try { child = spawn(executable, [...argv], {shell: false, stdio: ['pipe', 'pipe', 'pipe'], env}); }
        catch { reject(new RouterTransportError('ssh_spawn_failed', 'not_delivered')); return; }
        let spawned = false, done = false, size = 0, errorSize = 0;
        const output: Buffer[] = [];
        let timer: ReturnType<typeof setTimeout>;
        let killTimer: ReturnType<typeof setTimeout> | undefined;
        const fail = (code: string, delivery: 'not_delivered' | 'possible' = spawned ? 'possible' : 'not_delivered') => {
            if (done) return;
            done = true; clearTimeout(timer);
            child.kill('SIGTERM');
            killTimer = setTimeout(() => child.kill('SIGKILL'), 100);
            killTimer.unref();
            reject(new RouterTransportError(code, delivery));
        };
        timer = setTimeout(() => fail('ssh_timeout'), deadlineMs);
        child.once('spawn', () => { spawned = true; });
        child.once('error', () => fail('ssh_spawn_failed'));
        child.stdin.on('error', () => fail('ssh_input_failed'));
        child.stdout.on('data', (chunk: Buffer) => { size += chunk.length; if (size > 131072) fail('ssh_output_limit'); else if (!done) output.push(chunk); });
        // Discard diagnostic content: remote/environment values never become HTTP errors or logs.
        child.stderr.on('data', (chunk: Buffer) => { errorSize += chunk.length; if (errorSize > 16384) fail('ssh_diagnostic_limit'); });
        child.once('close', (code, signal) => {
            clearTimeout(timer); if (killTimer) clearTimeout(killTimer);
            if (done) return;
            done = true;
            // An accepted RPC may exit nonzero because firewall application failed. Its validated receipt
            // remains useful; neither a zero nor a nonzero process exit substitutes for that witness.
            if (signal || (code !== 0 && (!allowNonzeroOutput || size === 0))) { reject(new RouterTransportError('ssh_exit_failed', spawned ? 'possible' : 'not_delivered', signal ? null : code)); return; }
            const result = Buffer.concat(output).toString('utf8');
            if (result.includes('\uFFFD')) reject(new RouterTransportError('ssh_invalid_utf8'));
            else resolve(result);
        });
        child.stdin.end(input);
    });
}
