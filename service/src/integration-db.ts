import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomBytes } from 'node:crypto';
import { Store } from './db.ts';
import { requirePrivatePath } from './integration-config.ts';
import type { IntegrationConfig } from './integration-config.ts';
import { policyJSON } from '../../shared/src/router-schema.ts';
import { AppError } from '../../shared/src/errors.ts';
import type { RPCObservation } from '../../shared/src/router-rpc.ts';
import { seedChildren } from './integration-children.ts';
import { schedulesInDatabase, seedScheduleWindows } from './integration-schedule-store.ts';
import { withFixedErrorCodes } from './integration-router-codes.ts';

export interface IntegrationState {
    generation: string; dispatch_epoch: number; dispatch_stopped: number; active_operation_id: string | null;
    observation_sequence: number; observation_error: string | null;
}
export const AUTOMATIC_READ_RETENTION = 64;
export interface IntegrationStoreOptions {
    /** Seed schedule_windows on open (flag on, no seed yet). The rebind CLI opens with false: its seed commits only inside a successful rebind. */
    seedSchedules?: boolean;
}
export class IntegrationStore extends Store {
    readonly config: IntegrationConfig;
    constructor(config: IntegrationConfig, options: IntegrationStoreOptions = {}) {
        requirePrivatePath(config.dataDir, 'directory');
        const path = join(config.dataDir, 'integration.sqlite');
        for (const name of [path, path + '-wal', path + '-shm', path + '-journal']) {
            try { lstatSync(name); }
            catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
            // lstat sees dangling links as existing. Never let SQLite follow one into another directory.
            requirePrivatePath(name, 'file');
        }
        super(path, undefined, 'integration');
        this.config = config;
        try {
            this.transaction(() => {
                const marker = this.get<{target_digest: string; manifest_digest: string; generation: string; schema_version: number; mode: string}>("SELECT * FROM integration_state WHERE singleton=1");
                if (marker) {
                    if (marker.target_digest !== config.targetDigest || marker.manifest_digest !== config.manifestDigest || marker.generation !== config.router.generation || marker.schema_version !== 1 || marker.mode !== 'integration') throw new Error('integration_database_identity_mismatch');
                    return;
                }
                throw new Error('integration_database_uninitialized');
            });
        } catch (error) {
            // A new DB has no marker table. Initialize only that exact fresh schema, never a foreign/demo DB.
            if (!(error instanceof Error) || !/no such table: integration_state/.test(error.message)) { this.close(); throw error; }
            try {
                this.transaction(() => {
                    this.db.exec(readFileSync(new URL('../migrations/integration-001.sql', import.meta.url), 'utf8'));
                    this.run("INSERT INTO integration_state(singleton,mode,schema_version,target_digest,manifest_digest,generation) VALUES(1,'integration',1,?,?,?)", config.targetDigest, config.manifestDigest, config.router.generation);
                    this.run('INSERT INTO service_state(singleton,desired_json,highwater) VALUES(1,?,?)', policyJSON(config.enrollment), config.enrollment.revision);
                    for (const a of config.accounts) this.run('INSERT INTO accounts(id,display_name,role,person_ids,webauthn_user_id) VALUES(?,?,?,?,?)', a.id, a.displayName, a.role, JSON.stringify(a.personIds), randomBytes(32).toString('base64url'));
                });
            } catch (initializationError) { this.close(); throw initializationError; }
        }
        // integration-002 admits the read-only `activity` step kind. Fresh and existing databases both pass through it exactly once.
        if (!this.get<{sql: string}>("SELECT sql FROM sqlite_master WHERE type='table' AND name='dispatch_steps'")!.sql.includes("'activity'")) {
            this.transaction(() => this.db.exec(readFileSync(new URL('../migrations/integration-002.sql', import.meta.url), 'utf8')));
        }
        // integration-003 widens operations.action for device enrollment. operations is a parent table, so the rebuild runs with
        // foreign keys off (a no-op inside a transaction) and must leave no dangling reference behind before it commits.
        this.runMigration('integration-003.sql', 'operations', "'enroll'");
        // integration-004: scope tracking tables, ParentAlerts storage and the widened operations.action. One marker covers the whole step: the
        // transaction is atomic, so 'pause_all' in operations.sql means every table in the file exists.
        this.runMigration('integration-004.sql', 'operations', "'pause_all'");
        // integration-005: devices may be `moving` between children (M2b). Same marker pattern: the table's own SQL carries the new state.
        this.runMigration('integration-005.sql', 'devices', "'moving'");
        // integration-006 (M2c): inventory tables, the `inventory` step kind and the `new_device` alert kind. The marker is the step-kind CHECK.
        this.runMigration('integration-006.sql', 'dispatch_steps', "'inventory'");
        // integration-007 (ask-for-time): operations.action admits 'allow'. Marker: the action CHECK.
        this.runMigration('integration-007.sql', 'operations', "'allow'");
        // integration-008 (content filtering A5): parent_alerts admits `filter_drift`. Marker: the kind CHECK.
        this.runMigration('integration-008.sql', 'parent_alerts', "'filter_drift'");
        // integration-010 (schedules.editable, S2a): operations.action admits schedule_create/update/delete. Marker: the action CHECK. Only schedule_update is written (flag on).
        this.runMigration('integration-010.sql', 'operations', "'schedule_delete'");
        // integration-020 (scopeApply, off by default): the `scope` step kind and the scope_applies table. Marker: the step-kind CHECK.
        this.runMigration('integration-020.sql', 'dispatch_steps', "'scope'");
        // integration-021 (osControls, off by default): parent_audit admits os_control_set. Marker: the action CHECK.
        this.runMigration('integration-021.sql', 'parent_audit', "'os_control_set'");
        // Migration 008 data: the manifest's single child and device seed the database exactly once. Time 0 keeps the seed
        // deterministic and ordered before anything an admin adds later.
        this.transaction(() => seedChildren(this, config, 0));
        // integration-009 (schedules.editable, S1): additive schedule_windows and schedule_seed tables; applied once (marker: the schedule_seed table). Seeded once, only with the flag on.
        if (!this.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schedule_seed'")) this.transaction(() => this.db.exec(readFileSync(new URL('../migrations/integration-009.sql', import.meta.url), 'utf8')));
        // Store has reserved integration user_version 17. This atomic marker lets startup resume after an interruption.
        const hasScheduleKinds = () => this.get("SELECT 1 FROM sqlite_master WHERE type='table' AND name='schedule_kind_intents'");
        if (!hasScheduleKinds()) {
            try {
                this.transaction(() => {
                    if (!hasScheduleKinds()) this.db.exec(readFileSync(new URL('../migrations/019.sql', import.meta.url), 'utf8'));
                });
            } catch (error) { this.close(); throw error; }
        }
        if (options.seedSchedules !== false) {
            try { this.transaction(() => seedScheduleWindows(this, config)); } catch (error) { this.close(); throw error; }
        }
        // Separate additive state keeps existing manifest-bound databases readable.
        this.db.exec(`CREATE TABLE IF NOT EXISTS automatic_dispatch (
            singleton INTEGER PRIMARY KEY CHECK(singleton=1), epoch INTEGER NOT NULL,
            owner_token TEXT NOT NULL, enabled INTEGER NOT NULL CHECK(enabled IN (0,1))
        ) STRICT`);
        this.db.exec(`CREATE TABLE IF NOT EXISTS automatic_read_polls (
            sequence INTEGER PRIMARY KEY, batch_id TEXT NOT NULL UNIQUE REFERENCES dispatch_batches(id)
        ) STRICT;
        CREATE TABLE IF NOT EXISTS automatic_read_summary (
            kind TEXT PRIMARY KEY CHECK(kind IN ('observe','receipt')), dispatch_count INTEGER NOT NULL,
            dispatched_at INTEGER NOT NULL, completed_at INTEGER, outcome TEXT NOT NULL
        ) STRICT;
        CREATE INDEX IF NOT EXISTS dispatch_live_claims ON dispatch_steps(state,lease_until)`);
        // Startup never releases an uncertain claim or starts dispatch.
    }
    /**
     * Applies a table-rebuilding migration once: it runs only while `table`'s own SQL lacks `marker`. Foreign keys are off outside the
     * transaction (a no-op inside one) and foreign_key_check must be clean before commit, or the migration is rolled back and the store closes.
     */
    private runMigration(file: string, table: string, marker: string): void {
        if (this.get<{sql: string}>("SELECT sql FROM sqlite_master WHERE type='table' AND name=?", table)!.sql.includes(marker)) return;
        this.db.exec('PRAGMA foreign_keys=OFF');
        try {
            this.transaction(() => {
                this.db.exec(readFileSync(new URL(`../migrations/${file}`, import.meta.url), 'utf8'));
                if (this.all('PRAGMA foreign_key_check').length) throw new Error('integration_migration_foreign_key_violation');
            });
        } catch (error) { this.close(); throw error; }
        finally { if (this.db.isOpen) this.db.exec('PRAGMA foreign_keys=ON'); }
    }
    /** A rebind can rewrite the marker under a running process. Mutate and dispatch transactions re-check it and fail closed. */
    assertIdentity(): void {
        const m = this.get<{target_digest: string; manifest_digest: string; generation: string}>('SELECT target_digest,manifest_digest,generation FROM integration_state WHERE singleton=1');
        if (!m || m.target_digest !== this.config.targetDigest || m.manifest_digest !== this.config.manifestDigest || m.generation !== this.config.router.generation) throw new AppError(503, 'integration_database_identity_mismatch');
    }
    integrationState(): IntegrationState { return this.get<IntegrationState>('SELECT * FROM integration_state WHERE singleton=1')!; }
    observation(): {value: RPCObservation | null; observedAt: number | null} {
        const s = this.get<{observation_json: string | null; observed_at: number | null}>('SELECT observation_json,observed_at FROM service_state WHERE singleton=1')!;
        const value = s.observation_json ? JSON.parse(s.observation_json) as RPCObservation : null;
        // schedules.editable on (S2a, unverified on this router): router text cached before the flag flip (a rebind keeps observation_json) is never served.
        return {value: value && schedulesInDatabase(this.config) ? withFixedErrorCodes(value) : value, observedAt: s.observed_at};
    }
    /** Local fence only. It revokes future invocations; it cannot prove remote drain. */
    stopDispatch(now = Math.floor(Date.now() / 1000)): void {
        this.transaction(() => {
            this.run('UPDATE integration_state SET dispatch_stopped=1,dispatch_epoch=dispatch_epoch+1 WHERE singleton=1');
            this.run('UPDATE automatic_dispatch SET enabled=0 WHERE singleton=1');
            this.run("INSERT INTO audit(actor_id,action,timestamp,outcome) VALUES('operator','dispatch_revoked',?,'local_fence_only')", now);
            this.run("UPDATE dispatch_batches SET state='revoked' WHERE state='running'");
            this.run("UPDATE dispatch_steps SET state='uncertain' WHERE state='consumed'");
            this.run("UPDATE operations SET state='unknown',error='dispatch_stopped_remote_outcome_unknown',updated_at=? WHERE id=(SELECT active_operation_id FROM integration_state WHERE singleton=1) AND state IN ('pending','unknown') AND id IN (SELECT operation_id FROM operation_rpc WHERE attempt_count>0)", now);
            this.run("UPDATE operation_rpc SET phase='uncertain' WHERE phase='claimed'");
            this.pruneAutomaticReads();
        });
    }
    /** Only marked automatic reads can be compacted; maintenance and every write remain. */
    pruneAutomaticReads(): void {
        if (!this.db.isTransaction) throw new Error('read_retention_requires_transaction');
        const old = this.all<{batch_id: string}>(`SELECT p.batch_id FROM automatic_read_polls p
            JOIN dispatch_steps s ON s.batch_id=p.batch_id AND s.ordinal=1
            WHERE s.kind IN ('observe','receipt','inventory') AND s.state<>'consumed'
            ORDER BY p.sequence DESC LIMIT -1 OFFSET ?`, AUTOMATIC_READ_RETENTION);
        for (const row of old) {
            // No consumed callback survives this selection; do not remove its fence witness.
            this.run('DELETE FROM dispatch_steps WHERE batch_id=?', row.batch_id);
            this.run('DELETE FROM automatic_read_polls WHERE batch_id=?', row.batch_id);
            this.run('DELETE FROM dispatch_batches WHERE id=?', row.batch_id);
        }
    }
}
