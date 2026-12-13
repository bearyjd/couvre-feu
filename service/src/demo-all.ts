import { spawn, spawnSync } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { demoConfig } from './config.ts';
// One command for the fictional demo: fake router, loopback parent service and a fresh enrollment token.
// It starts the same two entry points as demo:router and demo:start; nothing here reaches a real router.
const USAGE = 'Usage: npm run demo:all -- [--fresh] [jd|bryn]';
const START_TIMEOUT_MS = 20_000;
const DATA_FILES = ['service.sqlite', 'service.sqlite-wal', 'service.sqlite-shm', 'fake-router.sqlite', 'fake-router.sqlite-wal', 'fake-router.sqlite-shm'];
const args = process.argv.slice(2);
const fresh = args.includes('--fresh');
const accounts = args.filter(argument => argument !== '--fresh');
if (accounts.length > 1 || (accounts[0] !== undefined && !['jd', 'bryn'].includes(accounts[0]))) {
    throw new Error(USAGE);
}
const account = accounts[0] ?? 'bryn';
const config = demoConfig();
const entry = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));
const children: ChildProcess[] = [];
let stopping = false;
function prefixed(name: string, child: ChildProcess, onLine?: (line: string) => void) {
    for (const stream of [child.stdout, child.stderr]) {
        let pending = '';
        stream?.setEncoding('utf8');
        stream?.on('data', (chunk: string) => {
            pending += chunk;
            const lines = pending.split('\n');
            pending = lines.pop() ?? '';
            for (const line of lines) {
                process.stdout.write(`[${name}] ${line}\n`);
                onLine?.(line);
            }
        });
    }
}
function start(name: string, file: string, ready: RegExp): Promise<void> {
    return new Promise((resolveReady, reject) => {
        const child = spawn(process.execPath, [entry(file)], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
        children.push(child);
        prefixed(name, child, line => { if (ready.test(line)) resolveReady(); });
        child.once('error', reject);
        child.once('exit', (code, signal) => {
            // Ctrl-C reaches the children and this process together; give the SIGINT handler a moment so a normal stop is not reported as a failure.
            setTimeout(() => {
                if (stopping) return;
                reject(new Error(`${name} exited before it was ready (${signal ?? code})`));
                void shutdown(1);
            }, 200);
        });
    });
}
async function healthy(): Promise<boolean> {
    try {
        const response = await fetch(`${config.origin}/health`, { signal: AbortSignal.timeout(1000) });
        return response.ok;
    }
    catch {
        return false;
    }
}
async function shutdown(code: number) {
    if (stopping) return;
    stopping = true;
    for (const child of children) child.kill('SIGTERM');
    await Promise.all(children.map(child => child.exitCode !== null || child.signalCode !== null
        ? Promise.resolve()
        : new Promise<void>(done => { child.once('exit', () => done()); setTimeout(() => { child.kill('SIGKILL'); }, 3000).unref(); })));
    process.exit(code);
}
process.on('SIGINT', () => { void shutdown(0); });
process.on('SIGTERM', () => { void shutdown(0); });
if (await healthy()) {
    throw new Error(`A demo service already answers at ${config.origin}; stop it first.`);
}
if (fresh) {
    // Only the known demo database files are removed, never the directory.
    for (const name of DATA_FILES) {
        const path = resolve(config.dataDir, name);
        if (existsSync(path)) unlinkSync(path);
    }
}
await start('router', '../../demo-router/src/main.ts', /fake-router engine running/);
await start('service', './main.ts', /Fictional authenticated demo/);
const deadline = Date.now() + START_TIMEOUT_MS;
while (!await healthy()) {
    if (Date.now() > deadline) {
        process.stderr.write(`demo:all: the service did not answer at ${config.origin} within ${START_TIMEOUT_MS / 1000} seconds\n`);
        await shutdown(1);
    }
    await sleep(200);
}
const bootstrap = spawnSync(process.execPath, [entry('./bootstrap.ts'), account], { encoding: 'utf8', env: process.env, timeout: 15_000 });
if (bootstrap.status !== 0) {
    const reason = /account_already_enrolled/.test(bootstrap.stderr)
        ? `${account} is already enrolled in ${config.dataDir}. Run again with --fresh to reset the fictional demo data.`
        : 'the enrollment token could not be created';
    process.stderr.write(`demo:all: ${reason}\n`);
    await shutdown(1);
}
process.stdout.write(`\nFictional demo ready. Open ${config.origin}\nOne-use enrollment token for ${account}: ${bootstrap.stdout.trim()}\nCtrl-C stops the fake router and the service.\n`);
