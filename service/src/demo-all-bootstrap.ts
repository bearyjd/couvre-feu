// How demo:all reads the result of the enrollment-token step. Ctrl-C reaches the token process with the launcher, so a signal
// is a stop request, not a failure to create the token.
export type BootstrapResult = { status: number | null; signal: NodeJS.Signals | null; stderr: string; error?: Error };
export type BootstrapOutcome = { kind: 'ok' } | { kind: 'interrupted' } | { kind: 'failed'; message: string };
export function bootstrapOutcome(result: BootstrapResult, account: string, dataDir: string): BootstrapOutcome {
    if (result.status === 0) return { kind: 'ok' };
    // A timeout kills the process with SIGTERM and sets error: that is a failure, not a stop request.
    if (!result.error && (result.signal === 'SIGINT' || result.signal === 'SIGTERM')) return { kind: 'interrupted' };
    const message = /account_already_enrolled/.test(result.stderr)
        ? `${account} is already enrolled in ${dataDir}. Run again with --fresh to reset the fictional demo data.`
        : 'the enrollment token could not be created';
    return { kind: 'failed', message };
}
