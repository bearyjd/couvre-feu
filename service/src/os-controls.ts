// Per-child OS-control coverage matrix (ROADMAP item 13, PRP-006 5.5), behind the manifest key osControls (absent = off).
// The parent records, by hand, which OS control (Family Link, Screen Time, ...) guards each added device; the service only
// counts those records. Nothing is observed or enforced, and the router is never called. The response holds child ids and
// integers, never an address, label or hostname. Unverified on this router.
import { readFileSync } from 'node:fs';
import type { Actor, OsControlsChildDTO, OsControlsDTO } from '../../shared/src/contracts.ts';
import { AppError } from '../../shared/src/errors.ts';
import type { Store } from './db.ts';
import { activeChildren } from './integration-children.ts';
import type { DeviceRow } from './integration-children.ts';
import type { IntegrationPolicy } from './integration-policy.ts';
import { auditFor } from './parent-audit.ts';

export const PLATFORMS = ['android', 'ios', 'windows', 'macos', 'chromeos', 'console', 'other'] as const;
export const OS_CONTROLS = ['family_link', 'screen_time', 'family_safety', 'console', 'none'] as const;
/** A hand check older than this no longer counts as current. */
export const OS_CONTROL_STALE_SECONDS = 90 * 86400;
export interface OsControlRecord { platform: typeof PLATFORMS[number]; osControl: typeof OS_CONTROLS[number]; installApproval: boolean; dnsLocked: boolean }
interface Stored { device_id: string; platform: string; os_control: string; install_approval: number; dns_locked: number; checked_at: number }

const tableExists = (store: Store): boolean => store.all<{n: number}>("SELECT 1 AS n FROM sqlite_master WHERE type='table' AND name='device_os_controls'").length > 0;

/** Strict body check: exactly these four keys, enums from the lists, real booleans. Anything else is a 400. */
export function parseOsControl(input: unknown): OsControlRecord {
    if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new AppError(400, 'invalid_os_control');
    const o = input as Record<string, unknown>;
    if (Object.keys(o).sort().join() !== 'dnsLocked,installApproval,osControl,platform') throw new AppError(400, 'invalid_os_control');
    if (!(PLATFORMS as readonly unknown[]).includes(o.platform) || !(OS_CONTROLS as readonly unknown[]).includes(o.osControl)
        || typeof o.installApproval !== 'boolean' || typeof o.dnsLocked !== 'boolean') throw new AppError(400, 'invalid_os_control');
    return o as unknown as OsControlRecord;
}

/** Upsert one device's record, with its audit row (action and child only, when auditLog is on) in the same transaction. The device must belong to an active child in the actor's scope and not be mid-removal; otherwise 404. */
export function writeOsControl(policy: IntegrationPolicy, actor: Actor, deviceId: string, record: OsControlRecord): void {
    const {store} = policy;
    store.transaction(() => {
        const device = store.get<DeviceRow>('SELECT * FROM devices WHERE id=?', deviceId);
        if (!device) throw new AppError(404, 'device_not_found');
        try { policy.authorized(actor, device.person_id); } catch { throw new AppError(404, 'device_not_found'); }
        if (device.state === 'removing') throw new AppError(404, 'device_not_found');
        if (!tableExists(store)) store.run(readFileSync(new URL('../migrations/os-controls.sql', import.meta.url), 'utf8'));
        store.run(`INSERT INTO device_os_controls(device_id,platform,os_control,install_approval,dns_locked,checked_at) VALUES(?,?,?,?,?,?)
            ON CONFLICT(device_id) DO UPDATE SET platform=excluded.platform, os_control=excluded.os_control, install_approval=excluded.install_approval,
            dns_locked=excluded.dns_locked, checked_at=excluded.checked_at`, deviceId, record.platform, record.osControl, record.installApproval ? 1 : 0, record.dnsLocked ? 1 : 0, policy.now());
        auditFor(store).recordOrThrow({actor: actor.id, action: 'os_control_set', people: [device.person_id], result: 'applied', at: policy.now()});
    });
}

/** Counts per child over the viewer's active children. A device with no record, or whose check is stale, is a gap, never a guess. */
export function readOsControls(policy: IntegrationPolicy, actor: Actor): OsControlsDTO {
    const {store} = policy, generatedAt = policy.now();
    const records = new Map((tableExists(store) ? store.all<Stored>('SELECT * FROM device_os_controls') : []).map(r => [r.device_id, r]));
    const children: OsControlsChildDTO[] = activeChildren(store).filter(c => actor.personIds.includes(c.id)).map(child => {
        const devices = store.all<{id: string}>("SELECT id FROM devices WHERE person_id=? AND state<>'removing'", child.id);
        const out: OsControlsChildDTO = {personId: child.id, devices: devices.length, recorded: 0, notRecorded: 0, stale: 0, noOsControl: 0, installApprovalOn: 0, dnsLocked: 0,
            byControl: {family_link: 0, screen_time: 0, family_safety: 0, console: 0, none: 0}, gaps: 0};
        for (const {id} of devices) {
            const r = records.get(id);
            if (!r) { out.notRecorded++; out.gaps++; continue; }
            out.recorded++;
            const old = r.checked_at <= generatedAt - OS_CONTROL_STALE_SECONDS;
            if (old) out.stale++;
            if (r.os_control in out.byControl) out.byControl[r.os_control as keyof OsControlsChildDTO['byControl']]++;
            if (r.os_control === 'none') out.noOsControl++;
            if (r.install_approval === 1) out.installApprovalOn++;
            if (r.dns_locked === 1) out.dnsLocked++;
            // A gap: no control, stale check, or a control whose install approval is off.
            if (r.os_control === 'none' || old || r.install_approval !== 1) out.gaps++;
        }
        return out;
    });
    return {generatedAt, children};
}
