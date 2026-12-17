export const SOURCE = 'synthetic-fake-router' as const;
export type Provenance = {
    source: typeof SOURCE | 'real-router-integration';
    routerCompatibilityVerified: false;
    integrationScope?: string;
};
export const provenance: Provenance = {
    source: SOURCE, routerCompatibilityVerified: false
};
export type Role = 'admin' | 'parent';
export interface Actor {
    id: string;
    displayName: string;
    role: Role;
    personIds: string[];
    permissionVersion: string;
}
export interface SessionDTO extends Provenance {
    actor: Actor;
    csrfToken: string;
    expiresAt: number;
}
/** GET /auth/session: the session plus the running build, so the UI can compare it with the loaded one. */
export interface SessionInfoDTO extends SessionDTO {
    version: string;
    schemaVersion: number;
    /** Admins only (absent for parents): seconds since the last good inventory poll, null if never polled or inventory is off. */
    lastInventoryOkAgeSeconds?: number | null;
}
export type OperationAction = 'pause' | 'resume' | 'schedule_create' | 'schedule_update' | 'schedule_delete' | 'enroll' | 'unenroll' | 'pause_all' | 'resume_all' | 'move' | 'allow';
export type ScheduleKind = 'bedtime' | 'focus';
export interface ScheduleWindowDTO {
    id: string;
    weekdays: string[];
    start: string;
    stop: string;
    /** Service-only label, filled on integrations with recurring focus enabled. */
    kind?: ScheduleKind;
}
export type OperationState = 'pending' | 'confirmed' | 'unknown' | 'failed' | 'conflict';
export interface OperationDTO extends Provenance {
    id: string;
    personId: string;
    action: OperationAction;
    revision: number;
    state: OperationState;
    createdAt: number;
    updatedAt: number;
    error: string | null;
    confirmedAt: number | null;
    /**
     * Bulk blocks only. What the household can rely on right now: a block is `blocking` only when healthy-confirmed; anything
     * unconfirmed is `not_blocking`. A resume that is unconfirmed `may_still_be_blocked`; a refused one is `unchanged`.
     */
    effect?: 'blocking' | 'not_blocking' | 'unblocked' | 'may_still_be_blocked' | 'unchanged';
    currentHealthy?: boolean;
    accepted?: boolean;
    dispatch?: 'awaiting_operator_dispatch' | 'awaiting_automatic_dispatch' | 'consumed' | 'uncertain' | 'resolved';
}
export interface DeviceEvidenceDTO {
    source: 'synthetic-policy' | 'router-policy';
    sourceObservedAt: number | null;
    serviceReceivedAt: number | null;
    /** Exclusive epoch deadline; observations remain fresh at age exactly 30 seconds. */
    freshUntil: number | null;
    freshness: 'fresh' | 'stale' | 'unknown';
    enrollment: 'included' | 'not-included' | 'unknown';
}
export interface AssignedDeviceDTO {
    id: string;
    label: string;
    /** A queued router change for this device (integration only); absent once the router confirmed it. */
    change?: 'adding' | 'removing' | 'moving';
    /** Policy enrollment evidence only, never network presence or activity. */
    evidence?: DeviceEvidenceDTO;
}
export type OperationalAlertCode = 'observation-unavailable' | 'observation-stale' | 'control-verification-unavailable' | 'observed-drift' | 'pause-expiry-unverified';
export interface OperationalAlertSignalDTO {
    code: OperationalAlertCode;
    operationId?: string;
    pauseUntil?: number;
}
/** Existing router policy witnesses only. Evaluation time is not failure onset. */
export interface OperationalAlertEvidenceDTO {
    source: DeviceEvidenceDTO['source'];
    evaluatedAt: number;
    sourceObservedAt: number | null;
    serviceReceivedAt: number | null;
    freshUntil: number | null;
    freshness: 'fresh' | 'stale' | 'unknown';
    healthy: boolean;
    confirmedOperationId: string | null;
    expiryVerifiedThrough: number | null;
    conditions: OperationalAlertSignalDTO[];
}
export type EntryKind = 'child' | 'device_group';
/** Ordered first-run review items. References name an earlier child_create index (e.g. @0). */
export type ChildBatchItem =
    | {action: 'child_create'; target: ''; params: {name: string; kind: EntryKind}; key: string}
    | {action: 'child_rename'; target: string; params: {name: string}; key: string}
    | {action: 'device_add'; target: string; params: {label: string; mac: string}; key: string};
export interface ChildBatchItemResult {
    key: string;
    index: number;
    status: 'saved' | 'queued';
    childId?: string;
    deviceId?: string;
}
export interface ChildBatchResult {
    batchId: string;
    results: ChildBatchItemResult[];
    operation?: OperationDTO;
}
/** clientKey is part of the commitment as well as the execute request's Idempotency-Key. */
export interface ChildBatchOptionsRequest {
    action: 'child_batch';
    clientKey: string;
    precondition: string | null;
    items: ChildBatchItem[];
}
export interface PersonDTO {
    /** Integration only: a child, or a named group of shared devices (e.g. a TV) paused/scheduled the same way. */
    kind?: EntryKind;
    id: string;
    name: string;
    devices: AssignedDeviceDTO[];
    manualPause: {
        until: number;
    } | null;
    effectiveManualPause: {
        until: number;
    } | null;
    /** Integration only: `focus` while the pause in force is a parent-started focus window; null for any other pause or none. */
    pauseLabel?: 'focus' | null;
    scheduleBlocked: boolean | null;
    scheduleExplanation: string;
    /** Integration only: the router-confirmed time allowance in force now (it lifts pause and schedule until `until`); null when none. */
    allowance?: {
        until: number;
    } | null;
    /** Weekly windows from the latest observed policy; present only where this installation allows editing them. */
    schedules?: ScheduleWindowDTO[];
    schedulesEditable?: boolean;
    /** Scoped integration editor only, when both schedule editing and recurring focus are enabled. */
    recurringFocusEditable?: true;
    /** Editable integration only: exclusive allowance eligibility deadline, bounded by window, observation, and clock review, or null. */
    scheduleAllowanceValidUntil?: number | null;
    /** Editable integration only: the proposed skip meets the clock review and cap at observation time. */
    scheduleSkipTonightAvailable?: boolean;
    scheduleTimezone?: string;
    scheduleWitness?: 'none' | 'unverified' | 'owner-reviewed-clock';
    /** Exclusive epoch deadline for a configured schedule claim; null means unknown. */
    scheduleValidUntil?: number | null;
    /** Service epoch when this configured schedule claim was evaluated. */
    scheduleCheckedAt?: number | null;
    observationHealth: 'healthy' | 'unconfirmed' | 'unreachable';
    status: OperationState;
    latestOperation: OperationDTO | null;
    operationalAlerts?: OperationalAlertEvidenceDTO;
}
export interface PeopleDTO extends Provenance {
    people: PersonDTO[];
    serviceDesiredRevision: number;
    routerDesiredRevision: number | null;
    revisionToken: string | null;
    routerConfirmedRevision: number | null;
    observedAt: number | null;
    statusAgeSeconds: number | null;
    lastSuccessfulConfirmationAt: number | null;
    errors: string[];
    packetAcceptance?: 'unmeasured';
}
/** One child's device coverage counts (GET /coverage). Integers only; inRouterRules + notInRouterRules + unknown = devices. */
export interface DeviceCoverageChildDTO {
    personId: string;
    devices: number;
    inRouterRules: number;
    notInRouterRules: number;
    unknown: number;
    /** Devices whose traffic counter rose between two reads in the last 24 hours (same counter_epoch), or over a measured interval; the rest are noRecentCount. */
    countedLastDay: number;
    noRecentCount: number;
    /** Uncounted devices with no measured interval, or with a gap or reset, in the last 24 hours: they cannot be called quiet. Included in noRecentCount. */
    unmeasuredLastDay: number;
    /** Private (locally administered) address that no one confirmed as stable. */
    changingAddress: number;
}
export interface DeviceCoverageDTO {
    generatedAt: number;
    /** Newest stored counter sample, of any delta_state, among the returned children's devices, at any age; null when there is none. */
    countersReadAt: number | null;
    children: DeviceCoverageChildDTO[];
}
/** One child's hand-recorded OS-control counts (GET /coverage/os-controls). Integers only; recorded + notRecorded = devices. A gap is a device with no record, no OS control, a stale check or install approval off. */
export interface OsControlsChildDTO {
    personId: string;
    devices: number;
    recorded: number;
    notRecorded: number;
    /** Recorded devices whose hand check is older than 90 days. */
    stale: number;
    noOsControl: number;
    installApprovalOn: number;
    dnsLocked: number;
    byControl: {family_link: number; screen_time: number; family_safety: number; console: number; none: number};
    gaps: number;
}
export interface OsControlsDTO {
    generatedAt: number;
    children: OsControlsChildDTO[];
}
/** One UTC day of a child's online-time estimate (GET /online-time). Null minutes mean unknown, never zero. */
export interface OnlineTimeDayDTO {
    date: string;
    expectedMinutes: number;
    coveredMinutes: number;
    unknownMinutes: number;
    coverage: 'complete' | 'partial' | 'none';
    estimatedOnlineMinutes: number | null;
    /** True when some minutes were unmeasured, so the real figure is at least this. */
    atLeast: boolean;
    possiblyUndercounted: boolean;
    /** `live`: computed now from stored counter samples; `stored`: the kept daily total; `none`: nothing known. */
    source: 'live' | 'stored' | 'none';
}
export interface OnlineTimeChildDTO { personId: string; days: OnlineTimeDayDTO[] }
export interface OnlineTimeDTO {
    generatedAt: number;
    estimate: true;
    /** Accuracy has not been measured against real use on the router. */
    accuracy: 'unmeasured';
    disclaimer: string;
    retentionDays: number;
    children: OnlineTimeChildDTO[];
}
export interface OperationResult extends Provenance {
    operation: OperationDTO;
    operationUrl: string;
}
export interface ErrorDTO extends Provenance {
    error: {
        code: string;
        message: string;
    };
}
export interface ActivityGapDTO {
    start: number;
    end: number;
}
/** One UTC day of router-counter evidence. Null means unknown, never zero. */
export interface ActivityDayDTO {
    date: string;
    start: number;
    /** Exclusive end of the evaluated range: the end of the day, or the last completed minute for today. */
    end: number;
    expectedMinutes: number;
    coveredMinutes: number;
    unknownMinutes: number;
    coverage: 'complete' | 'partial' | 'none';
    estimatedOnlineMinutes: number | null;
    totalBytes: number | null;
    blockedAttempts: number | null;
    offload: 'off' | 'on' | 'unknown' | null;
    possiblyUndercounted: boolean;
    gaps: ActivityGapDTO[];
    gapsTruncated: boolean;
}
export interface ActivityDTO extends Provenance {
    personId: string;
    generatedAt: number;
    scope: 'estimated-network-activity';
    disclaimer: string;
    thresholdBytesPerMinute: number;
    retentionDays: number;
    days: ActivityDayDTO[];
}
