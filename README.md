<!-- glowup:hero start -->
<div align="center">
<h1>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/banner.svg">
    <img src="docs/assets/banner-light.svg" alt="Couvre-feu" width="880">
  </picture>
</h1>

[![Build](https://img.shields.io/github/actions/workflow/status/bearyjd/couvre-feu/ci.yml?branch=main&style=for-the-badge&logo=githubactions&logoColor=white&label=build)](https://github.com/bearyjd/couvre-feu/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/bearyjd/couvre-feu?style=for-the-badge)](LICENSE)
![OpenWrt](https://img.shields.io/badge/OpenWrt-00B5E2?style=for-the-badge&logo=openwrt&logoColor=white)
![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=for-the-badge&logo=typescript&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-5FA04E?style=for-the-badge&logo=nodedotjs&logoColor=white)
![SQLite](https://img.shields.io/badge/SQLite-003B57?style=for-the-badge&logo=sqlite&logoColor=white)

</div>
<!-- glowup:hero end -->

# Couvre-feu

Router-local internet pause and schedules, an authenticated fictional parent demo, and a separate operator-dispatched one-device integration path. The shell core targets GL.iNet GL-XE3000 / OpenWrt 21.02 / fw3 + legacy iptables. Integration source implements exact policy CAS, durable receipts and asynchronous SSH; the router package is installed on the household router, but the service integration is not accepted there ([live state](#operate-the-separate-integration-path)). Real packet behavior and household production remain pending; companions are later work, and bonus time (Reward Time) is built but flagged off and unverified on this router. A service-side estimate of per-child network activity from router byte counters (not app use, websites or screen time) is described in [activity service](docs/activity-service.md); live collection needs the router counters command and an approved invocation.

AGPL-3.0; see [LICENSE](LICENSE). The original [PRP-001](docs/prp/PRP-001-enforcement-core.md) and [inspection report](docs/spike-001.md) explain the target. [Enforcement contract](docs/enforcement-contract.md), [acceptance and recovery](docs/acceptance-001.md), [parent PWA specification](docs/prp/PRP-002-parent-pwa.md), [policy service specification](docs/prp/PRP-003-policy-service.md), and [companion limits](docs/companion-capabilities.md) describe each phase. [PRP-005](docs/prp/PRP-005-domain-observations.md) is a proposal only for privacy-scoped domain observations; collection stays off. No Fengard source was copied.

## Run the local parent demo

Use Node 26.15.1 and npm 11.21.3. Install locked dependencies with `npm ci`. One command starts the fictional router and service, then prints the URL and a one-use enrollment token for Bryn; Ctrl-C stops both. Add `--fresh` to reset the fictional demo data first, or `jd` to enroll the fictional administrator:

```sh
npm run demo:all
```

`demo:all` keeps its fictional data in `.demo-data` between runs and shows the pause and resume flow. For the add-a-device flow (router scope, automatic dispatch) use `demo:integration` below, which keeps nothing between runs. Both listen on the same port, so run one at a time.

To run the pieces separately, use these in separate terminals from the repository:

```sh
npm run demo:router
```

```sh
npm run demo:start
```

```sh
npm run demo:bootstrap -- bryn
```

Open `http://localhost:4173`, enter the generated one-use token and create a demo passkey. Bryn is a fictional parent assigned only Alex; `jd` creates a fictional administrator token. Permissions are fixed by the server. The app provides pause, timed pause, resume, a weekly schedule editor (demo only; the integration path keeps owner-configured schedules read-only), schedule explanations, device enrollment evidence and read-only offline status. Device evidence shows policy enrollment, source and age; it does not show presence or activity. “Recent alerts in this browser” retains scoped operational warnings and verified recoveries; its history is local and partial. “Parent alerts” are saved by the service for 90 days, scoped to assigned people, and can be acknowledged; see the service contract for rules and gaps (no push notifications yet). Usage, domains and app history are unavailable; an assigned parent also sees a labelled estimate of network activity with coverage gaps (synthetic in the demo).

### Try the add-a-device flow (router scope) without a router

`npm run demo:integration` runs the real children card, automatic dispatch and router-scope flow against a **fictional** router in one process (no second terminal, nothing leaves the machine, the page says "Fictional router demo"). It prints a one-use token and three fictional Wi-Fi addresses: one the router can see (allowed, then added), one that is not on the network (the router says no and says why; type `on <address>` in that terminal and add it again) and a protected one (refused before the router is asked). State lives in a temporary directory that is deleted on exit, so every run starts fresh.

```sh
npm run demo:integration
```

The listener binds to loopback, and the demo has no SSH or production-router transport. Its separate fake engine owns expiry while the service is stopped. Local passkeys are tied to this localhost origin; household enrollment and private HTTPS deployment are separate work. The [activity prototype](docs/activity-evidence-prototype.md) runs fictional focused-browser interval checks; it collects no household data. The [companion guide](docs/companion-capabilities.md) describes planned Android, ChromeOS, iOS and Windows coverage and limits. [Demo runbook](docs/demo-002.md), [PWA acceptance](docs/acceptance-002.md), [service acceptance](docs/acceptance-003.md), and [dependency review](docs/dependencies-002.md) explain scenarios, reset, tested behavior and remaining gates.

```sh
npm run typecheck
npm run test:service
npm run test:web
```

## Operate the separate integration path

Before unattended router maintenance, follow the [operator SSH agent guide](docs/runbooks/operator-ssh-agent.md).

The scoped empty activation/uninstall rehearsal runs as one disclosed SSH session through `tools/live/first-rehearsal.py`; see the [live FIRST rehearsal runbook](docs/runbooks/live-first-rehearsal.md).

Use the [integration runbook](docs/integration-004.md), [PRP-004](docs/prp/PRP-004-router-integration.md) and [acceptance record](docs/acceptance-004.md). This limited mode admits one explicitly bound person/device/network MAC, with protected adult/control identities and a separate owner-only manifest/database outside the source tree. It selects an agent-held public identity and pinned host record; it never reads a private key or seeds demo accounts. Startup does not enroll the router or invoke SSH.

Replace the quoted placeholders with reviewed private absolute paths and account identifiers. The first commands are local; `execute` invokes SSH and requires approval of that exact prepared invocation first:

```sh
npm run integration:start -- "<PRIVATE_MANIFEST>"
npm run integration:bootstrap -- "<PRIVATE_MANIFEST>" "<ACCOUNT_ID>"
npm run integration:dispatch -- prepare "<PRIVATE_MANIFEST>" "<UNUSED_PRIVATE_PERMIT>" observe
npm run integration:dispatch -- execute "<PRIVATE_MANIFEST>" "<PRIVATE_PERMIT>" "<EXACT_SCRIPT_SHA256>"
npm run integration:dispatch -- stop "<PRIVATE_MANIFEST>"
```

`prepare` writes a private review artifact containing fixed argv and exact stdin; it does not connect. Each permit covers one invocation, expires after 15 minutes and has no automatic retries. HTTP requests and app polling only read cache or persist pending intent. Apply needs a separately approved cached observation no older than 30 seconds. Missing receipts, local timeouts and stopped processes cannot prove a delayed remote request is drained. Historical acceptance, fresh runtime health and real packet measurements are distinct; caches separate source, generation and account.

**Live state (from operator records).** On the household router, an uninstall/restoration rehearsal and then a permanent install passed on 2026-12-14. An earlier rehearsal attempt failed with `transition_address_changed`; it did not reproduce and its cause is unknown. On 2026-12-20 the release built from `main` at `21fc738` was permanently installed and passed. Guest Wi-Fi is an explicitly unmanaged zone. [Live scope acceptance](docs/runbooks/live-scope-service-verbs.md) steps 1 to 8 then passed with one authorized device; step 9 (the log read) returned nothing and is unverified. Packet checks, a real child enrolment and pause/resume on a device are not done, so household production is not claimed: packet behavior, IPv6, flow offload and the non-atomic transitions described below are unmeasured. This holds only while no later PR changes router release bytes; after one does, the installed release is older than `main`, and upgrading means uninstall, a fresh install and scope acceptance from step 1. The earlier read-only inspection ([spike-005](docs/spike-005.md)) is historical. A temporary separate service key must pass runtime restrictions before enrollment. Every live read, apply, recovery, retry and disruptive test needs its disclosed approval.

Read-only per-child byte/packet counters (`cfctl activity --json`) are described in [activity counters](docs/activity-counters.md); fixtures only, with no packet measurement.

The temporary [client probe](tests/client-probe/README.md) is prepared and tested offline only. Public WebSocket echoes are application observations, not packet acceptance or proof of family/offload coverage.

## Child time requests

A parent can create a private request link per child (parent app, "Time requests"). The child opens `/request.html#<token>` with no account or passkey, picks 15/30/60 minutes and sees pending/approved/declined. Approval ends a current manual pause and restores it when the allowance ends, through the existing revision-CAS write path. Schedules cannot be overridden yet and say so. Details and security model: [service contract](docs/service-contract.md#child-time-requests).

## Flagged features (all off by default, unverified on this router)

Each is a key in the private integration manifest; absent means off. Status and PR numbers: [roadmap](docs/ROADMAP.md#planned-additions-at-a-glance); behavior and rules: [service contract](docs/service-contract.md#operating-notes-for-the-flagged-features).

- Ask for time: `timeRequests.mode` `off`, `owner` or `parents` (with `ownerAccountId`); service and parent card built (PR #86, #88, #92, #94). In `owner` mode other admins cannot change the owner's account and the owner cannot lock themselves out (PR #100).
- Reward Time: `rewardTime.enabled`; service (PR #95) and parent buttons (PR #107, shown per viewer through the `rewardTime` field of `GET /people`).
- Focus window: `focus.enabled`; one-shot service (PR #104) with parent web buttons (`GET /people` `focusWindow`, "Focus" chip); unverified on this router.
- Audit log of parent actions: `auditLog.enabled`; table `parent_audit` (migrations 010 to 013), `GET /audit`, service (PR #93) and the parent "Activity log" view (shown per viewer through the `auditLog` field of `GET /people`; unverified on this router).
- DNS hardening: `dnsHardening.dohList` merges the static public DoH resolver list (`service/src/doh-list.ts`) into each submitted policy (seven providers, 32 IPv4 + 28 IPv6); explicit true or false strips twelve retired Mullvad addresses, while an absent flag preserves existing entries; see [DNS hardening](docs/dns-hardening.md).

## Local verification

```sh
sh tests/run.sh
sh tests/acceptance.sh --preflight
sh tests/acceptance.sh --fixtures
```

The runner executes installer recovery fixtures, offline probe fixtures, core/RPC fixtures and available shell checks. Fixtures use private marked roots below `/tmp/couvre-feu-*`, with simulated router tools. They do not prove packet forwarding, stream cutoff, DNS behavior, target ash/awk compatibility or firmware persistence. The acceptance script defaults to read-only local prerequisites; `--fixtures` runs local fixtures, while `--installed` is a separately approved read-only router invocation.

Reviewed releases include [PR #3](https://github.com/bearyjd/couvre-feu/pull/3) for RPC/integration, [PR #4](https://github.com/bearyjd/couvre-feu/pull/4) for the supplied empty witness and [PR #5](https://github.com/bearyjd/couvre-feu/pull/5) for the partial inspection record. PR #5's exact-head [CI](https://github.com/bearyjd/couvre-feu/pull/5/checks) passed 156 router/probe fixtures, 80 service/schema tests and 15 browser scenarios, including genuine BusyBox ash/awk/timeout checks. CI BusyBox is distinct from the target vendor build and its required tool semantics. See [acceptance-004](docs/acceptance-004.md) for evidence limits; source review and fixtures establish neither installed compatibility nor real packet behavior.

## Installation boundary

`router/install.sh` validates and stages by default; only `--activate` installs files and applies enforcement. Even staging on the router needs approval of its exact invocation. Scoped integration uses one or more `--rpc-allow <MAC>` options (repeatable, 1-256 unique unicast MACs, never a protected MAC; stored LC_ALL=C sorted, fixed per generation — changing the set means uninstall then install, which starts a new generation) and protected identities; legacy installations require a separately reviewed migration. On 2026-12-14 an uninstall/restoration rehearsal and then a permanent install passed on the household router. Those results cover only the release that was run; scope acceptance and packet checks are pending.

The router release includes a SHA-256-pinned aarch64 static BusyBox helper (`router/lib/busybox-static`) for `setsid` on vendor builds without that applet. Every launcher verifies it before execution. Activation installs it root:root0755 at `/usr/lib/couvrefeu/busybox-static` on persistent overlay; uninstall removes it or restores its exact prior bytes, mode, owner and mtime. It ships in the reviewed 16-entry payload, without a package-manager install. See [helper provenance and source obligations](docs/setsid-helper.md).

Installation records original contents, permissions and absent paths before mutation. The journal and expected checksums protect against overwriting unrelated later changes. `router/uninstall.sh` restores originals only after drift checks; it refuses destructive restoration on drift. After exact restoration it removes the external recovery release `/etc/.couvrefeu-release-<id>` only when that installation created it and its contents still match the reviewed manifest. It waits up to 20 seconds for an in-flight core operation's runtime lock before refusing. Preserve the journal and changed files for explicit resolution. Durable cleanup intent and uninstall phase markers block ordinary mutations through interrupted recovery; safe retries validate remaining owned objects and exact originals. Only validated durable zero-owned-mutation proof skips recovery firewall reload; partial-owned cleanup still reloads. Read the recovery runbook before activation. Do not delete the journal or replace refusal with blanket firewall restoration.

The installer does not install an SSH key. A future approved manual dedicated-key setup uses this authorized-key line; substitute only the service PUBLIC key blob (`from=` pins the application host address, which is deployment-specific):

```text
command="/usr/sbin/cfctl-ssh --rpc-only",restrict,no-port-forwarding,no-agent-forwarding,no-X11-forwarding,no-pty,from="192.0.2.17" ssh-ed25519 <PUBLIC_KEY_BLOB> couvrefeu-service
```

`restrict` is paired with the explicit `no-*` options so older Dropbear builds that ignore `restrict` still restrict; `restrict` support in the actual Dropbear version is unverified. Dropbear runtime restriction remains untested, and Dropbear may silently ignore authorized_keys options it does not know (fail-open), so only the live confinement probes prove enforcement. Keep a separately protected recovery session and original authorized-key bytes/mode before any approved edit; do not reuse an unrestricted administrator key for the service.

## Router interface

These are reference commands; no live command is authorized merely by appearing here.

| Command | Behavior |
|---|---|
| `cfctl status --json` | Desired/confirmed revision, effective pauses and allowances, observed sets, drift, capabilities and errors |
| `cfctl pause child` | Indefinite manual pause for all assigned MACs; also clears that person's allowance |
| `cfctl pause child --until 1800000000` | Manual pause ending at an absolute Unix epoch |
| `cfctl resume child` | Remove manual pause; an active schedule can still block |
| `cfctl expire` | Router-local pause/allowance expiry and policy reconstruction, normally from minute cron |
| `cfctl sync` | Read bounded desired JSON from stdin; apply and return observed status |
| `cfctl rpc-status --json [operation_id]` | Read accepted policy, installation generation, receipt and current runtime witness |
| `cfctl rpc-sync` | Exact generation/revision/digest CAS envelope from stdin; persist acceptance receipt, then apply |

The `--rpc-only` service wrapper admits only the RPC commands (sync, status, activity, inventory) and the two service scope verbs; legacy commands above need a separately authorized management path. Accepted history retains at most 128 identities: at capacity the router evicts the oldest receipt (never the current one) in the same state write as the policy change, so a replay of an evicted operation returns `policy_conflict` and its status receipt is `null` (unknown to the service, not proof it never applied). `check` is the local dependency/parser gate; `apply-fw` is include reconstruction. `remove-fw` is internal recovery. A status exit or receipt alone is insufficient: require fresh exact identity, healthy runtime/address coverage and no drift/errors. `routerCompatibilityVerified=false` remains explicit.

Example policy uses a fictional child MAC `02:00:00:00:00:20`; a fictional protected adult could be `02:00:00:00:00:10`. Neither is an enrollment instruction:

```json
{"version":1,"revision":1,"people":[{"id":"child","macs":["02:00:00:00:00:20"]}],"pauses":[],"schedules":[{"person":"child","id":"school","weekdays":["Mon","Tue","Wed","Thu","Fri"],"start":"22:00","stop":"06:30"}],"doh":{"ipv4":[],"ipv6":[]}}
```

Each MAC belongs to one person; protected overlap and unresolved/ambiguous current SSH identity are refused. Protection persists for cron/include execution. Sync requires a newer revision for changed policy; identical same-revision sync is idempotent and conflicting/stale revisions are rejected. `until:0` means indefinite. The bounded schema allows at most 64 people, 256 assigned MACs, 256 input schedules, at most 256 expanded per-device native windows, and 256 DoH addresses per family; revisions/epochs are integers at most 2147483647. JSON is normalized to one atomically replaced TSV state file at `/etc/couvrefeu/state`; runtime confirmation/lock/error data are auxiliary. Do not edit state by hand. The shipped strict POSIX awk parser intentionally accepts a bounded policy subset, not arbitrary JSON strings; target runtime behavior remains a gate. Sync input has a ten-second pre-lock deadline; the new timeout dependency is unverified on the router.

## Enforcement limits and PRP corrections

Manual pause and schedule decisions enter an unconditional early forwarding hook before established acceptance, with LAN-scoped outbound MAC rules and inbound destination/time mirrors for fresh unambiguous child IP mappings. Uncertain child addresses are omitted while plausible protected addresses retain exclusions; strict sync/pause require coverage for active policy, and inactive policy needs no offline-child address proof. Native fw3 schedule rules are retained with early time-match mirrors because zone-only rules cannot stop an existing stream. Native fallback alone does not guarantee the five-second cutoff if helpers fail. Native rules use local time (`utc_time=0`), early mirrors use `--kerneltz`, and cross-midnight windows split into two day-adjusted halves with exclusive stop boundaries. Clock, DST and accelerated-flow behavior require target testing.

IPv4 kids DNS redirection includes a narrowly scoped UDP INPUT allowance to precede GL leak drops; it must be validated with GL marks without editing dnsmasq or WAN configuration. IPv6 forwarded external DNS is blocked rather than NAT6 redirected; local UDP/53 allowance is scoped to validated observed router IPv6 addresses. This is a deliberate PRP deviation, with local IPv6 DNS usability still requiring verification. Kids' TCP/UDP 853 and UDP 784/8853 are rejected unconditionally, and DoH destinations from the policy `doh` arrays (at most 256 per family; the service can merge its static list behind `dnsHardening.dohList`, off by default) are rejected; see [DNS enforcement today](docs/enforcement-contract.md#dns-enforcement-today). All of this is unverified on a live router. Address lists give limited bypass resistance and need a future refresh owner. The owner's rule lift of 2026-10-27 covers only the kids' firewall DNS rules (`AGENTS.md` (Security & Configuration) still forbids changing dnsmasq or the WAN zone; DHCP and adult/management traffic stay out of scope because the lift covered only those rules). Cellular, VPNs, unknown/rotating MACs and unlisted encrypted resolvers are outside the claimed coverage. So is the guest Wi-Fi network, an [unmanaged zone](docs/runbooks/router-admission-facts.md#guest-wi-fi-is-an-unmanaged-zone-glinet-profile-only): a child who joins it can avoid a pause. Adults and existing GL controls must remain unaffected.

Healthy unchanged `expire`, `apply-fw` and identical same-revision sync verify actual objects and leave kernel rules/sets and conntrack intact. Fresh address/protection, effective policy or configuration changes and drift require reconstruction; higher revisions deliberately rebuild. Persistent native configuration and kernel witnesses are both checked before reporting health.

Reconstruction for changed policy, drift or selective reload is **fail-closed by ordering, not globally atomic**. The new effective policy is built into the inactive immutable generation (`cf2_<slot>_*` chains and sets), populated and verified while the stable `cf_fwd`, `cf_input` and `cf_dns` dispatchers still reach only the active generation.

A failure or crash while staging leaves the old generation dispatched and the command fails. The only prior edit to the old generation is exact removal of stale inbound reverse-address selectors no longer attributed to a child; source-MAC blocking stays intact. The next run removes the abandoned partial generation, and so does uninstall (after a killed process, only once one ordinary run has recovered the stale lock).

Before cutover, a temporary guard for the union of old and new children is attached in both forwarding families, so an added, removed or swapped child stays blocked until the switch completes. Each of the five dispatcher switches is one fixed-position `iptables -R`/`ip6tables -R`. On the **legacy (non-nft) iptables backend**, that commits as a single whole-table replacement, so one table/family sees either the old or the new target. Switches across families and tables are sequential, and the guard covers that window. This argument assumes the legacy backend; the GL-XE3000 firmware's actual iptables backend is unverified.

Fixtures record the modeled ruleset after every mutating command and assert the expected blocking at each step, including injected staging and switch failures and changed child sets. They prove ordering in a model, not real-kernel atomicity, concurrent GL tooling, fw3 selective-reload preservation or acceleration behavior on the target. A full firewall restart or reboot removes hooks and tables and remains degraded reconstruction with no continuity claim.

Household enforcement is not claimed: no child is enrolled, and actual integration and packet evidence for this residual behavior is pending. Local fixture passes do not remove this gate.

Allowances (`"allowances":[{"person":"child","until":<epoch>}]`, optional, one per person) temporarily unblock a person: while router time is before `until`, that person's manual/timed pauses and schedules are overridden but not deleted, and stay installed in the kernel, gated by `-m time --datestart <until UTC>`. They therefore re-apply at the deadline even if cron or the service is down. The minute cron's `cfctl expire` then rebuilds the ungated form. Native fw3 schedule sections stay dropped during an allowance. A new allowance must end within 4 hours (14400 s) of router time. With an invalid clock no allowance is honored. Extra-time and time-request features (PR #22, PR #29) should grant an allowance rather than unpausing and relying on the service to re-pause. Precedence for synced policy, such as a new parent pause clearing an allowance, is the service's job; at the router an active allowance wins over the pauses and schedules in that policy. A local `cfctl pause` is an emergency block that also clears the person's allowance. See the [allowance contract](docs/enforcement-contract.md#allowances).

Timed pauses expire through router cron even if the service is absent; normal cron tolerance is about one minute after expiry, subject to clock/cron health. Firmware file preservation is configured, but actual upgrade compatibility and enforcement recovery are unverified. This package has no production-readiness claim.
