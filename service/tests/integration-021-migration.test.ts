import test from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { IntegrationStore } from '../src/integration-db.ts';
import { AUDIT_ACTIONS } from '../src/parent-audit.ts';
import { testConfig } from './fixtures/integration.ts';

const sql = (name: string) => readFileSync(new URL(`../migrations/${name}`, import.meta.url), 'utf8');
const INSERT = 'INSERT INTO parent_audit(at,actor_id,action,person_id,operation_id,result) VALUES(9,?,?,?,?,?)';

function assertMigrated(store: IntegrationStore): void {
    assert.equal(store.get<{user_version: number}>('PRAGMA user_version')!.user_version, 17, 'marker migration: the version does not move');
    assert.equal(store.get<{strict: number}>("SELECT strict FROM pragma_table_list WHERE name='parent_audit'")!.strict, 1);
    assert.deepEqual(store.all('PRAGMA foreign_key_check'), []);
    assert.equal(store.get<{foreign_keys: number}>('PRAGMA foreign_keys')!.foreign_keys, 1);
    assert.equal(store.get("SELECT 1 FROM sqlite_master WHERE name='parent_audit_next'"), undefined);
    assert.deepEqual(store.all<{name: string}>("SELECT name FROM pragma_table_info('parent_audit')").map(c => c.name), ['id', 'at', 'actor_id', 'action', 'person_id', 'operation_id', 'result'], 'no new column');
    assert.deepEqual(store.all<{name: string}>("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='parent_audit' AND sql IS NOT NULL ORDER BY name").map(i => i.name), ['parent_audit_at', 'parent_audit_once', 'parent_audit_person']);
    assert.throws(() => store.run(INSERT, 'operator', 'os_control_clear', 'pilot', null, 'applied'), /CHECK/, 'the action list stays closed');
    assert.throws(() => store.run(INSERT, 'operator', 'os_control_set', 'pilot', null, 'maybe'), /CHECK/);
    assert.throws(() => store.run(INSERT, 'operator', 'os_control_set', 'p'.repeat(65), null, 'applied'), /CHECK/);
}

test('AUDIT_ACTIONS lists exactly the actions the integration-021 CHECK admits', () => {
    const listed = /action IN \(([^)]*)\)/.exec(sql('integration-021.sql'))![1]!.split(',').map(c => c.trim().slice(1, -1));
    assert.deepEqual(listed, [...AUDIT_ACTIONS]);
});

test('integration-021 upgrades an existing audit table once, keeping rows and never reusing an id', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cf-i021-')), config = testConfig(dir), path = join(dir, 'integration.sqlite');
    try {
        const fresh = new IntegrationStore(config);
        try { assertMigrated(fresh); } finally { fresh.close(); }
        const db = new DatabaseSync(path);
        // Back to the audit table as 018 left it, with live rows and one pruned id.
        db.exec("DELETE FROM parent_audit; DELETE FROM sqlite_sequence WHERE name='parent_audit'");
        db.exec(sql('018.sql'));
        db.prepare(INSERT).run('operator', 'pause', 'pilot', 'op_one', 'applied');
        db.prepare(INSERT).run('operator', 'schedule_skip_tonight', 'pilot', null, 'refused');
        db.exec('DELETE FROM parent_audit WHERE id=2');
        assert.throws(() => db.prepare(INSERT).run('operator', 'os_control_set', 'pilot', null, 'applied'), /CHECK/, 'precondition: the old table refuses the new action');
        db.close(); chmodSync(path, 0o600);
        const rows = (store: IntegrationStore) => store.all<{id: number; action: string}>('SELECT id,action FROM parent_audit ORDER BY id').map(r => ({...r}));
        const store = new IntegrationStore(config);
        try {
            assert.deepEqual(rows(store), [{id: 1, action: 'pause'}]);
            assertMigrated(store);
            store.run(INSERT, 'operator', 'os_control_set', 'pilot', null, 'applied');
            assert.ok(rows(store)[1]!.id > 2, 'the pruned id is not reused');
        } finally { store.close(); }
        const again = new IntegrationStore(config);
        try { assert.deepEqual(rows(again).map(r => r.action), ['pause', 'os_control_set'], 'reopening is a no-op'); assertMigrated(again); } finally { again.close(); }
    } finally { rmSync(dir, {recursive: true, force: true}); }
});
