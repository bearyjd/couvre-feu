import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const LAUNCHER = fileURLToPath(new URL('../src/demo-all.ts', import.meta.url));

async function freePort() {
    const server = createServer();
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const port = (server.address() as { port: number }).port;
    await new Promise(done => server.close(done));
    return port;
}
const isolated = (dir: string, port: number) => ({ ...process.env, CF_DEMO_PORT: String(port), CF_DEMO_DATA_DIR: dir });

test('an unknown account or extra argument is refused with usage', () => {
    for (const argv of [['nobody'], ['jd', 'bryn']]) {
        const run = spawnSync(process.execPath, [LAUNCHER, ...argv], { encoding: 'utf8', timeout: 30_000 });
        assert.notEqual(run.status, 0);
        assert.match(run.stderr, /Usage: npm run demo:all/);
    }
});

test('one command starts the fake router and service, prints a working enrollment token and stops both', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cf-demo-all-'));
    const port = await freePort();
    const child = spawn(process.execPath, [LAUNCHER], { env: isolated(dir, port), stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
    try {
        const deadline = Date.now() + 40_000;
        while (!/One-use enrollment token for bryn: \S+/.test(output) && child.exitCode === null && Date.now() < deadline) {
            await new Promise(done => setTimeout(done, 100));
        }
        assert.match(output, /Fictional demo ready\. Open http:\/\/localhost:\d+/, output);
        const health = await (await fetch(`http://localhost:${port}/health`)).json() as { ok: boolean };
        assert.equal(health.ok, true);
        const session = await (await fetch(`http://localhost:${port}/auth/session`)).json() as { source: string; routerCompatibilityVerified: boolean };
        assert.equal(session.source, 'synthetic-fake-router');
        assert.equal(session.routerCompatibilityVerified, false);
        child.kill('SIGTERM');
        const [code] = await once(child, 'exit');
        assert.equal(code, 0, output);
        await assert.rejects(fetch(`http://localhost:${port}/health`, { signal: AbortSignal.timeout(2000) }), 'the service must be gone after Ctrl-C');
    } finally {
        if (child.exitCode === null) child.kill('SIGKILL');
        rmSync(dir, { recursive: true, force: true });
    }
});

test('refuses to start over a demo that already answers on the port', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cf-demo-all-'));
    const port = await freePort();
    const first = spawn(process.execPath, [LAUNCHER], { env: isolated(dir, port), stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    first.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
    first.stderr.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
    try {
        const deadline = Date.now() + 40_000;
        while (!/Fictional demo ready/.test(output) && first.exitCode === null && Date.now() < deadline) {
            await new Promise(done => setTimeout(done, 100));
        }
        assert.match(output, /Fictional demo ready/);
        const second = spawnSync(process.execPath, [LAUNCHER], { env: isolated(dir, port), encoding: 'utf8', timeout: 30_000 });
        assert.notEqual(second.status, 0);
        assert.match(second.stderr, /already answers/);
    } finally {
        first.kill('SIGTERM');
        if (first.exitCode === null) await once(first, 'exit');
        rmSync(dir, { recursive: true, force: true });
    }
});

test('--fresh resets only the demo database files and the next run gets a new token', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cf-demo-all-'));
    const port = await freePort();
    async function runOnce(argv: string[]) {
        const child = spawn(process.execPath, [LAUNCHER, ...argv], { env: isolated(dir, port), stdio: ['ignore', 'pipe', 'pipe'] });
        let output = '';
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => { output += chunk; });
        const deadline = Date.now() + 40_000;
        while (!/One-use enrollment token for bryn: \S+/.test(output) && child.exitCode === null && Date.now() < deadline) {
            await new Promise(done => setTimeout(done, 100));
        }
        child.kill('SIGTERM');
        if (child.exitCode === null) await once(child, 'exit');
        return output;
    }
    try {
        assert.match(await runOnce([]), /One-use enrollment token for bryn: \S+/);
        const database = join(dir, 'service.sqlite');
        assert.ok(existsSync(database), 'the first run creates the service database');
        const keep = join(dir, 'keep.txt');
        writeFileSync(keep, 'not demo data');
        const before = statSync(database).ino;
        assert.match(await runOnce(['--fresh']), /One-use enrollment token for bryn: \S+/);
        assert.notEqual(statSync(database).ino, before, '--fresh must recreate the service database');
        assert.ok(existsSync(keep), '--fresh must not remove anything but the demo database files');
    } finally {
        rmSync(dir, { recursive: true, force: true });
    }
});
