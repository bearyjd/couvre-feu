<!-- Generated: 2026-12-23 | Files scanned: 569 (origin/main e98732f, excl. .trail) | Token estimate: ~1100 -->
# Architecture
Monorepo: router (OpenWrt ash/awk) + service (Node 26.15.1 TS, no build) + static PWA.

```
parent browser (PWA, passkey)
  -> reverse proxy / NPM (TLS)            or direct TLS listener (tls.ts)
  -> service/src/http.ts  (trustedProxies allow-list, CSRF, cookies)
  -> Auth / PolicyService | IntegrationPolicy -> SQLite (service/src/db.ts)
  -> IntegrationWorker (single claim, lease) -> SSHRouter (ssh-router.ts)
  -> dropbear forced command router/cfctl-ssh (token grammar)
  -> cfctl rpc-sync | rpc-status | rpc-activity | rpc-inventory | rpc-scope-add/-remove (router/lib/rpc.sh, core.sh)
  -> fw3 iptables/ipset slots cf2_{a,b}_*  + generation-bound immutable cron callback
```

Entry points
- `npm run demo:start` main.ts: fake router (demo-router/) + synthetic data.
- `npm run integration:start <manifest>` integration-main.ts: real router over SSH; dispatch only if manifest `dispatch.enabled`.
- `integration:bootstrap` issues CLI-only enrollment token (further passkeys: admin UI add-device tokens, approved by an admin, step-up bound); `integration:dispatch` operator dispatch.
- Router: install.sh / uninstall.sh / cfctl, 16-entry release including the static aarch64 setsid helper pinned by router/release.sha256 (tools/freeze-router-release.py). The shipped tree is `--emit`ted: cfctl-ssh and cfctl-scope lose their CF_TEST_MODE block (tools/strip-test-mode.py); release.sha256 covers final emitted bytes; version-2 CF_RELEASE_ID binds all emitted sources, including install/uninstall/bootstrap, with generated assignments normalized to break pin cycles.

Flagged-off features (manifest keys; absent = off; all unverified on this router): `timeRequests.mode` off|owner|parents (+ `ownerAccountId`), `rewardTime.enabled`, `focus.enabled`, `auditLog.enabled` (table `parent_audit`), `dnsHardening.dohList` (service/src/doh-list.ts), `push.enabled` and `digest.enabled` (service/src/push-*.ts, digest.ts; ntfy settings from `COUVRE_NTFY_*` env), `digestPreview.enabled` (GET /digest/preview, admin only, read only), `contentFilter` (mode off|owner|parents, optional `counts`; NextDNS), `schedules.editable`, `installReadiness`, `inventoryUi`, `scopeApply.enabled` (needs `dispatch`), `guest.enabled` (needs `inventoryUi.triage`; refused with `inventoryUi.guest`), `deviceCoverage.enabled`, `osControls.enabled`, `bypassDetection.enabled`, `quota.enabled`. Details: [backend](backend.md), [data](data.md), docs/service-contract.md.
Trust boundaries
- Service never gets a shell: cfctl-ssh accepts only `cfctl rpc-*|status|pause|resume|sync|expire|apply-fw` tokens.
- In `owner` mode the owner account is guarded against other admins and against self-lockout (admin-accounts.ts, PR #100).
- Router is source of truth for enforcement; service holds desired policy (revision CAS) and an observation.
- First-run batch review binds an ordered list plus client key to one passkey assertion. Fresh scope/address coverage and accumulated limits are checked transactionally; all device adds become one policy revision +1. Local metadata batches never queue; additive SQLite tables keep the previous binary readable.
- Time-limited pause/allowance expires via the immutable generation-bound cron callback even if service is down.
- A permanent kernel mutex fences install/runtime/recovery workers; immutable PREPARED and a final retirement receipt bind exact restoration. Admin-only external-source recovery precedes the single uninstaller. Production legacy automatic restore refuses; target eligibility remains UNVERIFIED. [Recovery contract](../runbooks/vendor-platform-admission.md).

Maps: [backend](backend.md) [frontend](frontend.md) [data](data.md) [dependencies](dependencies.md) [router](router.md) [live-tools](live-tools.md)

Layout: router/ service/ (migrations 001..019 + admin-batches.sql + integration-001..010, -020, -021 + integration-019-version, online-time.sql, os-controls.sql) shared/src (contracts, router-rpc/-schema/-activity/-inventory/-scope, admin-inventory, activity-evidence, content-filter-classes, empty-witness, schedule-edit, inventory-hints, oui, json, errors) web/public tools/ (freeze, strip-test-mode, gen-oui, live/) deploy/ (CT107: docker, systemd, backup, heartbeat) tests/ docs/ demo-router/src.
CI: `fixture_preflight` -> `preflight_suites` + 43 `fixture_shards` -> `fixtures` gate; `local-demo` job runs typecheck, service tests, Playwright ([dependencies](dependencies.md)).
