# Operations runbook

Operational reference for people running Couvre-feu. It links to the detailed runbooks rather than repeating them. Every live-router command, including reads, needs approval of that exact invocation.

## Live rehearsal and pilot

Live status from operator records: on 2026-12-20 the release built from `main` at `21fc738` was permanently installed on the household router and passed, and scope acceptance steps 1 to 8 passed with one authorized device; step 9 (the log read) returned nothing and is unverified. Packet checks, a real child enrolment and pause/resume on a device are not done ([ROADMAP live proof](ROADMAP.md#live-proof)). This holds only while no later PR changes router release bytes; after one does, the installed release is older than `main`, and upgrading means uninstall, a fresh install and scope acceptance from step 1.

| Task | Where |
|---|---|
| First empty install, verify, exact uninstall, restoration proof | [live-first-rehearsal](runbooks/live-first-rehearsal.md), tool `tools/live/first-rehearsal.py` |
| One-device pilot (gate 3) | [tools/live/README.md](../tools/live/README.md), tool `tools/live/penn-pilot.py` |
| Ordered live gates and integration manifest | [integration-004](integration-004.md) |
| SSH agent for the operator | [operator-ssh-agent](runbooks/operator-ssh-agent.md) |
| Vendor platform admission | [vendor-platform-admission](runbooks/vendor-platform-admission.md) |
| Service scope verbs acceptance (run once, step 9 unverified) | [live-scope-service-verbs](runbooks/live-scope-service-verbs.md) |

Both tools run only as `python3 -I`, first `plan` (local, disclosed), then `execute ... --expect-plan-sha256 <HEX>` once. Keep the configuration, evidence and authorization record in a private directory outside the repository.

<!-- AUTO-GENERATED -->
| Task | Where |
|---|---|
| Permanent install (the install stays; no uninstall step) | [tools/live/README.md](../tools/live/README.md#permanent-install-permanent-installpy), tool `tools/live/permanent-install.py` |
| Live pilot, schema v2 | [live-penn-pilot-v2](runbooks/live-penn-pilot-v2.md) |
| Router admission facts | [router-admission-facts](runbooks/router-admission-facts.md) |
<!-- /AUTO-GENERATED -->

## Deployment

- LAN HTTPS: [lan-https](runbooks/lan-https.md)
- Plain HTTP behind a TLS-terminating proxy: [http-behind-proxy](runbooks/http-behind-proxy.md)

<!-- AUTO-GENERATED -->
| Task | Where |
|---|---|
| Deploy the parent app (systemd or Docker), first-admin enrollment, monitoring, backups; start here | [deploy](runbooks/deploy.md) |
| Push settings and test push (off by default) | [push-settings](runbooks/push-settings.md) |
| NextDNS blocked-lookup counts | [content-filter-counts](runbooks/content-filter-counts.md) |
<!-- /AUTO-GENERATED -->

## Health and status checks

<!-- AUTO-GENERATED -->
| Command (on the router) | Reads |
|---|---|
| `cfctl status --json` | Desired and confirmed revision, effective pauses, observed sets, drift, capabilities, errors |
| `cfctl rpc-status --json [operation_id]` | Accepted policy, installation generation, receipt and runtime witness |

A healthy fresh install reports ok, no drift, no errors, revision 0, no kids and no pauses. `cfctl expire` runs from minute cron; confirm crond is running. If every `cfctl` call answers `platform_busy`, run `cfctl status --json`: `platform_lock.state` of `stale` (with `reason`) means the owner died and the explicit, approved `cfctl recover-platform-lock` is the fix; `held` means wait. Nothing clears the lock automatically. Install checks (`cron_preflight`, `cron_running`) that `/etc/init.d/cron` is a `USE_PROCD=1` script, enabled at boot, and that procd reports a running cron instance. A separate firmware crond on `/tmp/gl_crontabs` (GL firmware) is normal.

Service side: `npm run integration:start -- "<PRIVATE_MANIFEST>"` refuses an edited manifest (its digest is bound in the database); `dispatch -- stop` revokes dispatch locally only; it does not prove remote drain or authorize router rollback.
<!-- /AUTO-GENERATED -->

<!-- AUTO-GENERATED -->
### Service health, monitoring and alerts

| Signal | Meaning |
|---|---|
| `GET /health` (or HEAD) | No sign-in, but the proxy-mode source allow-list and the `Host` check still apply (untrusted sources are disconnected; a wrong `Host` gets 403 `host_rejected`), so probe it through the public name. 200 with `ok`, `version`, `uptimeSeconds`, `schemaVersion`, `inventoryFresh`; 503 `{"ok":false}` if the database read fails; 429 when rate limited. Never contacts the router |
| `couvrefeu-heartbeat.timer` | Every minute pushes `status=up msg=ok`, or `status=down` with `service-disabled`, `service-down`, `agent-empty` or `health-failed`. Alert on `down` and on missing beats |
| `couvrefeu-backup.timer` | Daily at 03:30 plus up to 30 minutes; `deploy/backup.mjs` writes to `/var/backups/couvrefeu` and keeps 14 by default |
| Service exit code 78 | Startup refused (log line `startup_refused <code>`). systemd does not restart it; read `journalctl -u couvrefeu` and fix the cause |
| Container healthcheck | TCP connect only. It does not prove the proxy allow-list is enforced |

Setup and details: [deploy](runbooks/deploy.md#monitoring-heartbeat).
<!-- /AUTO-GENERATED -->

## Common failures

| Symptom | Meaning and action |
|---|---|
| `FAIL_AFTER_MUTATION` | Mutation began and a step failed. **Never retry.** Do not rerun install or uninstall to clean up. Preserve the evidence directory, read the `DIFF` lines, and get explicit operator approval for a specific recovery command |
| Exit 2 / UNKNOWN (ssh 255, timeout) | The router may be mid-transaction. Wait until `/tmp/couvrefeu-install.lock` and `/tmp/couvrefeu-platform.lock` are gone, then use an approved read-only command to read the retained `phase.log` |
| Install failed | The installer kept its journal and uninstall is deliberately not attempted. Recovery needs approval |
| Uninstall refused (drift) | The journal and changed files are kept. Resolve the drift explicitly ([shared-file drift](runbooks/shared-file-drift.md)); never delete the journal |
| `shared_file_drift` (only router releases with #288) | A shared file has drifted. A refused change was not saved, and no guard was attached. If `cfctl status --json` shows the code, a child's extra time ended during the drift: that child is blocked, and other changes can be refused. Restore the file, run `cfctl expire`, then send the refused change again; each router command needs approval. Go to [Releases with #288](runbooks/shared-file-drift.md#releases-with-288) |
| `native_journal_failed` or `firewall_transition_incomplete`, or all children offline while `cfctl status --json` shows `ok` false | A shared file may have drifted and the transition guard may be cutting off every managed child; this can start without a parent change. Before #288 any change that rewrites the schedule sections can cause it; with #288 only a few cases do ([which release is installed](runbooks/shared-file-drift.md#which-release-is-installed)). Go to [When the children are cut off](runbooks/shared-file-drift.md#when-the-children-are-cut-off) |
| `uninstall_recovery_in_progress` | Recovery markers exist under `/etc/couvrefeu/backup`; `cfctl expire` and `resume` refuse. Only `uninstall.sh` clears them. Do not run `cfctl remove-fw` by hand |
| `PENN_KERNEL_STATE paused` or `unknown` | The child's MAC may still be blocked and the pause has no kernel time bound. Treat `unknown` as paused. Lifting it is a mutation needing its own approval |
| Restore `DIFF` mismatch | Report the `DIFF -` and `DIFF +` lines before doing anything else. Directory mtimes are a known non-restored attribute |
| `unsafe_private_path` / `unsafe_private_ancestor` | A manifest, key or data path is group/world accessible, a symlink, or has an unsafe ancestor. Fix the permissions; the service never repairs them |
| `unsupported_database_version` / `unsupported_database_schema` | The database is newer than or foreign to this build. Restore a backup or use a matching build |

## Rollback

- Router: `router/uninstall.sh` restores originals by rename after drift checks and proves exact restoration. It refuses on drift and keeps the journal. Uninstall exactness is part of every rehearsal; do not enroll before it has been proven.
- Service: database migrations (`PRAGMA user_version`, forward only) are not reversible. Before upgrading or any migration, stop the service and copy `integration.sqlite` together with `integration.sqlite-wal` and `integration.sqlite-shm` from `dataDir` into a private backup. Restore all three files together.
- A manifest edit changes its digest and existing database bindings refuse it. With the service and dispatch stopped, and after a backup, move the database with `integration:rebind` ([rebinding](integration-004.md#rebinding-to-a-later-manifest)); never edit identity markers to bypass the refusal.

## Feature flags

Optional features ship off: time requests, Reward Time, focus windows, editable schedules, the audit log, push and the weekly digest, the digest preview, the DoH list, the content filter and its counts, install readiness, the guest profile and the inventory UI. The [guest profile](enforcement-contract.md#guest-profile) needs a new router release, and does not separate devices on the same network. Turning it off (false or removed) clears the router's list only with the next router change, so make one. Operating notes and the turn-on and turn-off checklist (including why a manifest edit needs `integration:rebind`) are in the [service contract](service-contract.md#operating-notes-for-the-flagged-features).

## Known limits

Couvre-feu enforces at the router. These cases are outside what a router can do:

- Mobile data and hotspots: a device that leaves the home network is not enforced.
- Guest Wi-Fi: an explicitly unmanaged zone. Pause, schedules and allowances do not apply there, so keep it off or give it a password the children do not have ([details](runbooks/router-admission-facts.md#guest-wi-fi-is-an-unmanaged-zone-glinet-profile-only)).
- VPN and IP-direct traffic: traffic that avoids DNS or tunnels past the router is not reliably blocked. There is no VPN/Tor list and none is planned (owner decision 2026-10-28; reasons in [ROADMAP.md](ROADMAP.md#do-not-build)). A router cannot reliably stop Tor or a VPN; on-device controls (Screen Time, Family Link) are the real answer. The DoT/DoH/853 and port-53 enforcement is unchanged.
- Encrypted DNS: kids' port 853 and UDP 784/8853 are blocked, but DoH is blocked only for addresses in the policy `doh` arrays (at most 256 per family; supplied by hand, or from the built-in list when the manifest sets [`dnsHardening.dohList`](dns-hardening.md), off by default), so any DoH resolver not listed still works. Unverified on a live router.
- A skilled kid: a determined child with technical knowledge may find a way around router-level controls.

These are unproven; do not rely on them until live evidence exists:

- Per-device and client-IPv6 traffic
- Flow offload interaction
- Inbound UDP
- The 5 s cutoff
- Confinement of the router key

Other constraints:

- Floor MACs (install-time scope) are removable only by reinstall.
- Growing the installed scope widens what `rpc-activity` exposes to the service.
