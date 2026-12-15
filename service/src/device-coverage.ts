// Per-child device coverage counts (ROADMAP item 13), behind the manifest key deviceCoverage (absent = off). Read-only: SELECT
// statements and the persisted router observation; no router call. The response holds child ids and integers, never an address,
// label, vendor or hostname. Unverified on this router.
import type { Actor, DeviceCoverageDTO } from '../../shared/src/contracts.ts';
import { isPrivateAddress } from '../../shared/src/router-inventory.ts';
import { activeChildren, devicesOf } from './integration-children.ts';
import type { DeviceRow } from './integration-children.ts';
import type { IntegrationPolicy } from './integration-policy.ts';

/** How far back stored counter reads say anything about a device's traffic. */
export const COVERAGE_WINDOW_SECONDS = 86400;

/**
 * Newest sample times of one device. `lastRead`: any stored sample, whatever its delta_state. `lastMeasured`: a 'valid' one.
 * `lastUnmeasured`: a 'gap' or 'reset' one, which rules out calling the device quiet. `lastTraffic`: a read where the counters had
 * risen: a 'valid' one with bytes moved, or one above the read before it in the same counter_epoch. All but `lastRead` look only at
 * reads inside the window. The
 * router reports every configured device, idle or not, so a sample alone is never traffic.
 */
interface CoverageSamples { lastRead: number | null; lastMeasured: number | null; lastUnmeasured: number | null; lastTraffic: number | null }
interface CoverageDevice extends CoverageSamples { mac: string; state: DeviceRow['state']; stableConfirmed: boolean }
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
        const recent = (at: number | null) => at !== null && at > generatedAt - COVERAGE_WINDOW_SECONDS;
        const countedLastDay = count(d => recent(d.lastTraffic));
        for (const d of devices) if (d.lastRead !== null && (countersReadAt === null || d.lastRead > countersReadAt)) countersReadAt = d.lastRead;
        return {personId, devices: devices.length, inRouterRules, notInRouterRules: routerUsable ? devices.length - inRouterRules : 0,
            unknown: routerUsable ? 0 : devices.length, countedLastDay, noRecentCount: devices.length - countedLastDay,
            unmeasuredLastDay: count(d => !recent(d.lastTraffic) && (!recent(d.lastMeasured) || recent(d.lastUnmeasured))),
            changingAddress: count(d => isPrivateAddress(d.mac) && !d.stableConfirmed)};
    });
    return {generatedAt, countersReadAt, children: counted};
}

/**
 * The viewer's active children only. Never calls ActivityStore.report(), which purges rows.
 */
export function readDeviceCoverage(policy: IntegrationPolicy, actor: Actor): DeviceCoverageDTO {
    const {store} = policy, generatedAt = policy.now(), observed = store.observation().value;
    const stable = new Set(store.all<{mac: string}>('SELECT mac FROM inventory_decisions WHERE generation=? AND stable_confirmed=1', store.config.router.generation).map(r => r.mac));
    // Counters are cumulative within one counter_epoch, so two reads show a rise however far apart they are. router_epoch is not
    // compared: it is the router's clock at read time (docs/activity-counters.md). Only the newest read counts at any age: the rest
    // of the statement reads the window alone, a range of the primary key, so it does not grow with the retention period.
    const since = generatedAt - COVERAGE_WINDOW_SECONDS;
    const samples = (person: string, mac: string) => store.get<CoverageSamples>(`SELECT
            (SELECT MAX(sampled_at) FROM activity_samples WHERE person_id=? AND mac=?) AS lastRead,
            MAX(CASE WHEN delta_state='valid' THEN sampled_at END) AS lastMeasured,
            MAX(CASE WHEN delta_state IN ('gap','reset') THEN sampled_at END) AS lastUnmeasured,
            MAX(CASE WHEN (delta_state='valid' AND delta_bytes>0) OR (counter_epoch=prev_epoch AND tx_bytes>=prev_tx
                AND rx_bytes>=prev_rx AND (tx_bytes>prev_tx OR rx_bytes>prev_rx)) THEN sampled_at END) AS lastTraffic
        FROM (SELECT sampled_at, delta_state, delta_bytes, counter_epoch, tx_bytes, rx_bytes,
                LAG(counter_epoch) OVER reads AS prev_epoch, LAG(tx_bytes) OVER reads AS prev_tx, LAG(rx_bytes) OVER reads AS prev_rx
            FROM activity_samples WHERE person_id=? AND mac=? AND sampled_at>? WINDOW reads AS (ORDER BY sampled_at))`,
        person, mac, person, mac, since)!;
    return buildDeviceCoverage({generatedAt, routerUsable: policy.routerHealthy(),
        children: activeChildren(store).filter(child => actor.personIds.includes(child.id)).map(child => ({
            personId: child.id,
            routed: observed?.acceptedPolicy.people.find(p => p.id === child.id)?.macs ?? [],
            devices: devicesOf(store, child.id).map(d => ({mac: d.identifier, state: d.state, ...samples(child.id, d.identifier), stableConfirmed: stable.has(d.identifier)})),
        }))});
}
