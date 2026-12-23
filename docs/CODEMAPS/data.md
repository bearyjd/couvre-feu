<!-- Generated: 2026-12-23 | Files scanned: 569 (origin/main e98732f, excl. .trail) | Token estimate: ~1450 -->
# Data (SQLite, STRICT tables; db.ts `Store`, migrations in service/migrations)
Main DB migrations 001..019 (`PRAGMA user_version`; integration mode runs 001, 002, 005..019, list at db.ts:9). The integration DB adds integration-001..010, -020 and -021 (integration-db.ts); `integration-019-version.sql` is a `SELECT 1` placeholder that reserves the version before schedule migration 019.

| Migration | Adds |
|---|---|
| 001 | accounts (role admin/parent, person_ids, permission_version), credentials (1 per account), bootstrap_tokens, challenges, sessions, service_state (desired_json, highwater, observation), operations, audit |
| 002 | auth_contexts; browser_epoch/generation on challenges, browser_hash/epoch on sessions |
| 003 | operations rebuilt: actions pause/resume/schedule_{create,update,delete}; state pending/confirmed/unknown/failed/conflict; UNIQUE(actor,idempotency_key) |
| 004 | parent_alerts (6 kinds; open/acknowledged/resolved; one unresolved per kind+person) |
| 005 | activity_samples (delta_state baseline/valid/reset/gap; PK person,mac,sampled_at) |
| 006 | request_links (one active per person), time_requests (state machine incl. approving, repause_state) |
| 007 | credentials rebuilt without UNIQUE(account_id) (many passkeys per account; label, state active/pending); sessions.credential_id; bootstrap_tokens purpose/created_by/label/first_enrollment; step_ups (passkey confirmation bound to one change) |
| 008 | accounts.scope_all; people (kind child/device_group); devices (state enrolling/active/removing) |
| 009 | time_requests.apply_via (resume/allowance), grant_operation_id |
| 010 | parent_audit (ids and closed enums only; no free text, domains, MACs or addresses; pruned after 90 days) |
| 011, 012, 013 | parent_audit rebuilt to admit action `reward_add` (011), `focus_start` (012) and `owner_guard_refused` (013); ids and AUTOINCREMENT counter carried over |
| 014 | content_filter_desired; parent_audit rebuilt to admit `content_filter_set`, `content_filter_loosened` |
| 015 | inventory_decisions (parent roles/labels/links/stable checks, keyed by generation + mac, FK to inventory_devices ON DELETE CASCADE); parent_audit rebuilt to admit the five `inventory_*` actions. One-way: snapshot first |
| 016 | content_filter_day, content_filter_day_class (NextDNS counts per child per New York day; integers and fixed state codes only; empty when `contentFilter.counts` is off) |
| 017, 018 | parent_audit rebuilt to admit `schedule_set`, `schedule_loosened` (017) and `schedule_extra_time`, `schedule_skip_tonight` (018) |
| 019 | schedule_windows.kind (bedtime/focus), schedule_kind_intents (digest-keyed); applied by IntegrationStore once the schedule tables exist |
| integration-001 | integration_state (singleton, generation, dispatch_epoch, dispatch_stopped), operation_rpc (phase queued/claimed/uncertain/resolved; delivery), dispatch_batches, dispatch_steps |
| integration-002 | dispatch_steps rebuilt (single ordinal, kinds observe/apply/receipt/activity, states consumed/resolved/uncertain/revoked); index dispatch_live_claims |
| integration-003 | operations.action admits device enrollment (`enroll`) |
| integration-004 | router scope tracking, operation_people, bulk/move operation shapes (`pause_all`) |
| integration-005 | devices state `moving` (move_to) |
| integration-006 | network inventory tables, `inventory` step kind, `new_device` alert kind |
| integration-007 | operations.action admits `allow` (router allowance for ask-for-time grants and Reward Time; a focus window is a labelled timed pause, not a new kind) |
| integration-008 | parent_alerts.kind admits `filter_drift` (content filter drift check, PRP-006 A5) |
| integration-009 | schedule_windows, schedule_seed (weekday sets and clocks only; `schedule_windows_cap` trigger; behind `schedules.editable`) |
| integration-010 | operations.action admits `schedule_create`, `schedule_update`, `schedule_delete` |
| integration-020 | dispatch_steps rebuilt to admit the `scope` step kind; `scope_applies` queue (`scopeApply`) |
| online-time.sql | online_time_days (one row per child and UTC day, minutes only, 8 weeks; created lazily under `quota.enabled`) |
| os-controls.sql | device_os_controls (hand-recorded; created by the first write under `osControls.enabled`) |
| integration-021 | parent_audit rebuilt to admit `os_control_set` (marker: the action CHECK; does not move `user_version`). Runs after the numbered migrations, so a later numbered rebuild of parent_audit must keep this action |

Also referenced: automatic_read_summary (created in integration-db.ts). `notify_state` (key/value: `alert_push_id` urgent-alert watermark, `alert_held_push_id` quiet-hours watermark (seeded from the urgent one on upgrade), `alert_request_push_id` time-request watermark (seeded from the held one on upgrade), `digest_slot` last sent slot) is created by push-runtime.ts only when `push.enabled`.
`admin-batches.sql` is additive and does not advance user_version: `admin_batches` stores actor/client_key uniqueness, canonical digest, stored success/refusal response, operation id and creation time (90-day retry retention); `admin_batch_setup` preserves setup completion independently of retry retention; `inventory_coverage` is the latest complete poll's generation/MAC/address-coverage timestamp, separate from historical inventory last_seen. No parent_audit rebuild, action or batch_id column is added. Legacy audit carries one child id/device-count row per touched child; parent audit reuses device_assign per child, inside the batch transaction.
Highest numbered migration: 019 (service/migrations). Features that write to `parent_audit` are flagged off by default (`auditLog.enabled`).
Router-side state: see [router.md](router.md).

Admin inventory HTTP DTOs: `shared/src/admin-inventory.ts` (`InventoryDTO`, `InventoryDeviceDTO`).
The additive `inScope` boolean is computed when listing/acknowledging by the same scope predicate
as device assignment; it is not persisted and does not change `inventory_devices` or the strict
`shared/src/router-inventory.ts` router protocol. MAC fields remain admin-only and protected rows
stay filtered.
