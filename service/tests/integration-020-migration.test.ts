import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { IntegrationStore } from '../src/integration-db.ts';
import { testConfig } from './fixtures/integration.ts';

const sqlOf = (store: IntegrationStore, name: string) => store.get<{sql: string}>('SELECT sql FROM sqlite_master WHERE name=?', name)!.sql;
const APPLY = "INSERT INTO scope_applies(id,action,mac,requested_by,state,attempts,generation,created_at,updated_at) VALUES(?,?,?,'operator',?,0,?,1,1)";

test('integration-020 gives a fresh store the scope step kind and the scope_applies table, and reopening is a no-op', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cf-i020-')), config = testConfig(dir);
    try {
        const first = new IntegrationStore(config);
        try {
            assert.match(sqlOf(first, 'dispatch_steps'), /'scope'/);
            assert.match(sqlOf(first, 'scope_applies'), /STRICT/);
            first.run(APPLY, 'scope_apply_000000000001', 'add', '02:aa:bb:cc:dd:ee', 'queued', config.router.generation);
            assert.throws(() => first.run(APPLY, 'scope_apply_000000000002', 'add', '02:aa:bb:cc:dd:ee', 'sent', config.router.generation), /UNIQUE/, 'one active change per device');
            first.run("UPDATE scope_applies SET state='done' WHERE id='scope_apply_000000000001'");
            first.run(APPLY, 'scope_apply_000000000003', 'remove', '02:aa:bb:cc:dd:ee', 'queued', config.router.generation);
            for (const [id, action, mac, state, generation] of [['scope_apply_x', 'add', '02:aa:bb:cc:dd:01', 'queued', config.router.generation], ['scope_apply_000000000009', 'reset', '02:aa:bb:cc:dd:01', 'queued', config.router.generation], ['scope_apply_000000000009', 'add', '02AABBCCDD01', 'queued', config.router.generation], ['scope_apply_000000000009', 'add', '02:AA:BB:CC:DD:01', 'queued', config.router.generation], ['scope_apply_000000000009', 'add', '02:aa:bb:cc:dd:01', 'weird', config.router.generation], ['scope_apply_000000000009', 'add', '02:aa:bb:cc:dd:01', 'queued', 'short']])
                assert.throws(() => first.run(APPLY, id!, action!, mac!, state!, generation!), /CHECK/, `${id} ${action} ${mac} ${state}`);
            assert.throws(() => first.run("UPDATE scope_applies SET error='Bad Code' WHERE id='scope_apply_000000000003'"), /CHECK/);
            assert.throws(() => first.run("UPDATE scope_applies SET attempts=4 WHERE id='scope_apply_000000000003'"), /CHECK/);
            assert.deepEqual(first.all('PRAGMA foreign_key_check'), []);
        } finally { first.close(); }
        const again = new IntegrationStore(config);
        try { assert.equal(again.get<{n: number}>('SELECT count(*) n FROM scope_applies')!.n, 2); assert.match(sqlOf(again, 'dispatch_steps'), /'scope'/); } finally { again.close(); }
    } finally { rmSync(dir, {recursive: true, force: true}); }
});
test('integration-020 upgrades a database whose dispatch_steps lacks the scope kind, keeping every step row', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cf-i020-up-')), config = testConfig(dir), path = join(dir, 'integration.sqlite');
    try {
        const fresh = new IntegrationStore(config);
        fresh.run("INSERT INTO dispatch_batches(id,script_sha256,target_digest,generation,dispatch_epoch,approved_at,expires_at,state) VALUES('b1',?,?,?,0,1,2,'spent')", 'e'.repeat(64), config.targetDigest, config.router.generation);
        fresh.close();
        const db = new DatabaseSync(path);
        db.exec('PRAGMA foreign_keys=OFF');
        const old = sqlOfDb(db, 'dispatch_steps').replace(",'scope'", '').replace(/CREATE TABLE "?dispatch_steps"?/, 'CREATE TABLE dispatch_steps_x');
        db.exec(`${old}; DROP TABLE dispatch_steps; ALTER TABLE dispatch_steps_x RENAME TO dispatch_steps; DROP TABLE scope_applies`);
        db.exec("INSERT INTO dispatch_steps(batch_id,ordinal,operation_id,kind,request_digest,argv_json,stdin_text,deadline_ms,state,claim_token,lease_until) VALUES('b1',1,NULL,'observe','d','[]','',5000,'resolved','t',1)");
        db.close(); chmodSync(path, 0o600);
        const store = new IntegrationStore(config);
        try {
            assert.match(sqlOf(store, 'dispatch_steps'), /'scope'/);
            assert.deepEqual(store.all<{batch_id: string; kind: string}>('SELECT batch_id,kind FROM dispatch_steps').map(r => `${r.batch_id}:${r.kind}`), ['b1:observe']);
            assert.equal(store.get<{n: number}>('SELECT count(*) n FROM scope_applies')!.n, 0);
            assert.deepEqual(store.all('PRAGMA foreign_key_check'), []);
            assert.equal(store.get<{foreign_keys: number}>('PRAGMA foreign_keys')!.foreign_keys, 1);
            assert.ok(store.get("SELECT 1 FROM sqlite_master WHERE name='dispatch_live_claims'"), 'claims index rebuilt');
        } finally { store.close(); }
    } finally { rmSync(dir, {recursive: true, force: true}); }
});
function sqlOfDb(db: DatabaseSync, name: string): string { return (db.prepare('SELECT sql FROM sqlite_master WHERE name=?').get(name) as {sql: string}).sql; }
