// Per-child device coverage counts (ROADMAP item 13), behind the manifest key deviceCoverage (absent = off). Read-only: SELECT
// statements and the persisted router observation; no router call. The response holds child ids and integers, never an address,
// label, vendor or hostname. Unverified on this router.
import type { Actor, DeviceCoverageDTO } from '../../shared/src/contracts.ts';
import { isPrivateAddress } from '../../shared/src/router-inventory.ts';
import { activeChildren, devicesOf } from './integration-children.ts';
import type { DeviceRow } from './integration-children.ts';
import type { IntegrationPolicy } from './integration-policy.ts';

/** A device is counted when it has a valid counter sample newer than this. */
export const COVERAGE_WINDOW_SECONDS = 86400;

interface CoverageDevice { mac: string; state: DeviceRow['state']; lastSample: number | null; stableConfirmed: boolean }
export interface CoverageInput {
    generatedAt: number;
    /** False when the router observation is not fresh and healthy: nothing can then be said about its rules. */
    routerUsable: boolean;
    /** `routed`: the addresses the router's accepted policy holds for this child. */
    children: {personId: string; routed: readonly string[]; devices: CoverageDevice[]}[];
}

export function buildDeviceCoverage({generatedAt, routerUsable, children}: CoverageInput): DeviceCoverageDTO {
    let countersReadAt: number | null = null;
    const counted = children.map(({personId, routed, devices}) => {
        const count = (test: (d: CoverageDevice) => boolean) => devices.filter(test).length;
        const inRouterRules = routerUsable ? count(d => d.state === 'active' && routed.includes(d.mac)) : 0;
        const countedLastDay = count(d => d.lastSample !== null && d.lastSample > generatedAt - COVERAGE_WINDOW_SECONDS);
        for (const d of devices) if (d.lastSample !== null && (countersReadAt === null || d.lastSample > countersReadAt)) countersReadAt = d.lastSample;
        return {personId, devices: devices.length, inRouterRules, notInRouterRules: routerUsable ? devices.length - inRouterRules : 0,
            unknown: routerUsable ? 0 : devices.length, countedLastDay, noRecentCount: devices.length - countedLastDay,
            changingAddress: count(d => isPrivateAddress(d.mac) && !d.stableConfirmed)};
    });
    return {generatedAt, countersReadAt, children: counted};
}

/**
 * The viewer's active children only. Never calls ActivityStore.report(), which purges rows.
 */
export function readDeviceCoverage(policy: IntegrationPolicy, actor: Actor): DeviceCoverageDTO {
    const {store} = policy, observed = store.observation().value;
    const stable = new Set(store.all<{mac: string}>('SELECT mac FROM inventory_decisions WHERE generation=? AND stable_confirmed=1', store.config.router.generation).map(r => r.mac));
    const lastSample = (person: string, mac: string) => store.get<{at: number | null}>("SELECT MAX(sampled_at) AS at FROM activity_samples WHERE person_id=? AND mac=? AND delta_state='valid'", person, mac)!.at;
    return buildDeviceCoverage({generatedAt: policy.now(), routerUsable: policy.routerHealthy(),
        children: activeChildren(store).filter(child => actor.personIds.includes(child.id)).map(child => ({
            personId: child.id,
            routed: observed?.acceptedPolicy.people.find(p => p.id === child.id)?.macs ?? [],
            devices: devicesOf(store, child.id).map(d => ({mac: d.identifier, state: d.state, lastSample: lastSample(child.id, d.identifier), stableConfirmed: stable.has(d.identifier)})),
        }))});
}
