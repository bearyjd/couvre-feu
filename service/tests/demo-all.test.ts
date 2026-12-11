import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';

const LAUNCHER = new URL('../src/demo-all.ts', import.meta.url).pathname;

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
