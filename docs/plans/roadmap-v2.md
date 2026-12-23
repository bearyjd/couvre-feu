# Roadmap v2: remaining work and friction removal

Status: proposal for owner review. Nothing here is enabled, built or decided. The owner decisions D1 to D9 in [ROADMAP.md](../ROADMAP.md) are not changed. PRP-006 has its own D1 to D8, so new proposals here use the prefix **RD** (RD1 to RD5) to avoid collisions.

Evidence labels:
- **[E-market]**: public pages, forums, reviews. Mostly anecdotal. Existence of a feature in a big vendor shows a pattern, not that it works for this product.
- **[E-code]**: static read of the repo. No demo was run and tap counts are estimates.
- **[Inference]**: hypotheses to test with a short parent and child walkthrough.

Input gaps: the schedule-editor audit first stopped after parent task 4 and is now complete ([schedule-editor-audit.md](schedule-editor-audit.md)). The Bark, Qustodio and Net Nanny takeaways stopped after the structural-weakness point. Items built on missing parts are marked "audit incomplete" and must be re-audited before build.

## 1. Scope and base

This plan covers two things: where the remaining ROADMAP phases stand, and a layer of low-friction UX changes. It does not replace the ROADMAP.

**Everything below sits on an unverified base.** Per ROADMAP "Open from the 2026-12-14 reviews": the live router runs an older release than main (PRs #245 and #249 changed the release id), so Phase 0 means uninstall, fresh install of the current release, live scope acceptance steps 1 to 9, then packet checks. `scopeApply.enabled` stays off until that passes. A reinstall with the real CT107 protected is still due. Node 26.15.0 must be installed on the appliance before the next deploy. All feature flags are off and no child is enrolled, so no UX item here can be tested on a real child yet. Each exact live-router invocation needs owner approval (AGENTS.md).

## 2. Remaining ROADMAP items, sequenced

These are not re-planned here, only placed. Source: ROADMAP.md.

1. **Phase 0 live proof** (blocks everything that needs enforcement truth): uninstall, fresh install, scope acceptance, packet checks, one-device MVP.
2. **Phase 2 completion**: push receipt on the phone (the Phase 2 exit), subscription lifecycle, honest delivery states, then rollout owner-only before all parents, with the digest off until two weekly digests are checked. Stop rule: any grant shown approved that the router did not confirm.
3. **Phase 3 schedules**: still open is the timezone strategy at the live test.
4. **Phase 4 router release**: items 3 (default-restrict, decide after a month) and 10 (guest). PR #241 waits for scope acceptance and owner acceptance of same-segment traffic and the 16-device cap. The C3 per-MAC DNS counter, scoped conntrack read and reject rules for bypass detection (item 13) are unbuilt router changes that would ride this release.
5. **Phase 5**: item 8 measurement spike, item 9 DoH list.
6. **Content filtering** (items 11 and 12): the C0 live probe awaits owner approval; the NextDNS CLI on the router needs exception E1 to AGENTS.md, Security & Configuration.
7. **Open owner calls**: IPv6 rotation of a protected device counting as drift (PR #251 left it); the iOS restyle (#80) iPhone check; PR #249 and #254 follow-ups.

## 3. Evidence summary

**Pattern is common, not proven here.** Family Link and Apple Screen Time both use a child request, a parent decision and timed bonus time kept apart from standing limits. That matches the existing request, Grant, Reward and Focus design. [E-market, support pages: shows the pattern exists, not outcomes]

**Router-side enforcement avoids some device-side weaknesses** (clock tampering, uninstalling an app). It has its own: MAC randomisation, VPN or DoH bypass, device swapping, mobile data and hotspots. Item 2.9 below and bypass detection exist for the first ones; docs should keep pointing to Family Link or Screen Time as the complement. [E-market, E-code]

**Complaint themes (anecdotal, status of 2023 to 2025 bugs unknown today):** reports of silent failure in Screen Time (settings reset, approvals not applying) and alert fatigue in Bark. Some sources are weak (a competitor vendor blog, single complaint pages, a ranking blog). "Dominant" is not established. Bark's "5 to 10 flags a week, 1 to 2 real" is UNVERIFIED. Statements that Family Link warns before lock and that Net Nanny's child meter is praised are unsourced in the pass and are dropped as evidence.

**Comparable category gap:** no router or DNS peers (Firewalla, Circle, NextDNS-style tools) were researched. The existing [comparable-products-features.md](../research/comparable-products-features.md) covers feature rows; this adds only the device-app complaint layer.

**Design response (Inference):** confirm every action from router-confirmed state, keep alerts rare and content-free, do not depend on one channel.

## 4. Facts checked in the code

- `REQUEST_TTL_SECONDS = 900` and `REQUEST_COOLDOWN_SECONDS = 300` (service/src/time-requests.ts). An unanswered request lapses after 15 minutes on its own.
- The push sender sets `Click` to `origin + '/'` (service/src/push-sender.ts). There is no deep link today.
- `hiddenAlerts` (service/src/http.ts) hides `time_request_pending` from actors who may not decide. Any "N waiting" count must use the same rule.
- The child page (web/public/request.js) has `approved` copy showing an absolute clock time. `RequestState` includes `approving`, and `describe()` in request.js has no case for it, but the child never receives that state: `childStatus()` in `service/src/time-requests.ts` maps `approving` to `pending` on purpose, so the child sees "Waiting for a parent" until the router confirms the grant (`approved`, which can later become `apply_failed`); a refused apply sends `approving` back to `pending`. A client `approving` message would be dead code and would contradict that choice. The ROADMAP already records that the child "starting..." copy was not part of F3/PR #94.
- D3 held-until-morning is **already built and merged** (#201, #207): `HELD_KINDS` in service/src/push-runtime.ts holds `time_request_pending` and `repeated_blocked_attempts` from 21:00 to 07:00 New York, and `GET /push/settings` exposes `quietHours` and `heldKinds`. ROADMAP table row 4 says so. The sentence in the ROADMAP decisions section that says alert pushes have no quiet-hours check today (about line 220) is stale and contradicts row 4; it should be corrected separately. Push is still off and unverified on the phone, so the bedtime dead end below is current behaviour of the code as soon as push is enabled, not a hypothetical.
- The weekly counts-only digest is **already built** (B7, `digest.enabled`, admins only, Sunday 18:00, requests, grants and pauses, plus a C4 blocked-lookup line). Delivery is self-hosted ntfy. Email is not in any owner decision.

## 5. Proposed changes

Categories: **A** client or copy only; **B** needs a service contract change; **C** needs an owner decision; **D** audit incomplete. All are behind existing off-by-default flags and gated by Phase 0.

### 5.1 Push deep link and pending count (A/B, small)
- Today the push opens `/`. Propose Click to a pending-requests view (a route that must exist in app.js; verify) and an "N waiting" count that respects `hiddenAlerts`.
- Not proposed: Grant inside the push (an unauthenticated approve breaks the passkey session model).
- Unverified: whether Click survives the ntfy iPhone relay, and how often the session or passkey gate appears. Approval is "push, open, possibly an auth prompt, 1 tap". Do not claim fewer taps until measured. Depends on push receipt on the phone.

### 5.2 Child request page (B, medium)
- Show remaining time from **server-supplied remaining seconds**, not a client clock. Client clocks are the weakness cited against device-side tools.
- An "approving, switching on..." copy is not a client-only change: the server hides `approving` from the child by design (see the `childStatus()` note in section 4), so showing it would be a contract change on the link-based status endpoint and would reveal a pending grant before the router confirms it. Not recommended unless the owner wants that disclosure.
- Copy: "A parent will see this" while pending; "Paused for focus until HH:MM, a parent decides" in place of "Not supported". Pull-based, counts-only, no child accounts.
- Link rate limits and the 5 s poll cost are not analysed here. Check before changing poll behaviour. The offline cache of the child page must not serve a stale countdown.

### 5.3 Grant card defaults (A)
- Default Grant to the last minutes chosen for that child; collapse "Grant less".
- Concurrency: two parents tapping Grant must resolve to one "approving" outcome with the second seeing the result. Add a test.
- A "N min granted today" chip is deferred, see 5.8.

### 5.4 Focus and Reward controls (C, owner sign-off)
- Fewer default focus durations is cosmetic and unevidenced; low priority.
- "End focus" on a pending-request card keeps F5 literally (parent only) but puts a one-tap undo next to a child's ask, which can make asks end focus in practice. That is the pressure F5 was meant to avoid. Treat as a behaviour change needing owner sign-off, not build-ready.

### 5.5 Request-link issuing (A, small to medium)
- Show copy plus add-to-home-screen guidance at issue time. iOS needs manual Safari steps and cannot be triggered by script.
- The link is a bearer credential shown once. A QR on the parent's screen can be shoulder-surfed, and a hand-written QR encoder is security-sensitive. Prefer copy and share only; add QR only with a vetted dependency and the AGENTS.md dependency review.
- Canned reason chips (no stored text) need a privacy review. Proposal RD5 below.

### 5.6 Quiet-hours handling of requests (C, RD1)
- This changes **built** D3 behaviour (the hold list exists), so it needs the owner's decision before push is enabled for real use.
- Today a request made at 22:00 is held by D3, and the `time_request_pending` alert is derived from unanswered requests, so by 07:00 the request has lapsed (TTL 15 minutes) and there is nothing left to push.
- The earlier idea "hold, then send a 07:00 push" does not work: a request made at 22:00 expires at 22:15 and nothing is left to point to at 07:00 unless the TTL is extended overnight, which also raises the risk of a stale request being granted hours later.
- Options: (a) per-parent opt-in to push `time_request_pending` at night (honest, no TTL change); (b) keep D3 and change child copy to "Ask a parent in the morning" at night instead of "Nobody answered in time". Minimum proposed: (b) copy, plus (a) as opt-in. A TTL extension is a separate, larger change and not recommended.

### 5.7 Escalation (C, largely redundant)
- In owner mode only the owner may decide (F1). Pushing a request to another parent who cannot decide is a dead end, and per-parent push subscriptions are not built (Phase 2 lifecycle). The existing runbook order already moves to parents mode after a clean owner-only week. Proposal: no escalation build; instead, child copy "Ask a parent directly" when nobody can decide. RD3 asks the owner to confirm dropping this.

### 5.8 Soft extension budget and "granted today" chip (deferred)
- Based on one UNVERIFIED anecdote, adds a nag against the decided "no daily limit", and has no enforcement. Defer. Measure first: audit rows and the digest already count grants.

### 5.9 Schedule editor and Extra time / Skip tonight (A, audit complete)
Full evidence and the sorted findings: [schedule-editor-audit.md](schedule-editor-audit.md). Checked in code and in the browser fixture; unverified on this router.
- Loosening step-up is sound and the classifier fails closed.
- Two windows with different times take 8 taps on the editor (9 from Home), counting a select as two. The second must wait until the first settles, because the service holds one unsettled change at a time. One window already covers several days with the same times.
- Extra time and Skip tonight **can already be ended**: any manual pause removes the allowance. "Pause 15 min" on Home ends it and the schedule applies again by itself. The editor has no End control. The claim that this is a safety gap stays withdrawn, and no router change is needed.
- Build-ready, web only: stop the 10-second refresh rebuilding an open form (it erases a half-typed time); show results and reasons in the child's card (a missing `revisionToken` is not proof of a pending change); an End control using the existing 15-minute pause; focus and error semantics.
- Needs a contract change: saving both windows at once; ending an allowance without a pause. Needs an owner decision: Skip tonight beyond 60 minutes; Extra time before a window starts; whether the request card's End becomes a timed pause.
- Decided 2026-12-22: the 60-minute cap stays and Skip tonight is now labelled **Extra 60 min**; Extra time before a window starts stays refused; the request card's End extra time is a 15-minute pause (see [schedule-editor-audit.md](schedule-editor-audit.md)).

### 5.10 Bypass detection (D, premature)
- PR #257 added signals behind `bypassDetection`, but per ROADMAP item 13 there is no live producer: the C3 DNS counter, scoped conntrack read and reject rules are unbuilt router changes, thresholds are placeholders, and the C0 probe awaits approval. Tuning and a sensitivity control are premature. The coverage matrix has no web panel or audit entry yet.
- Design principles to keep (Inference): few contextual alerts, show why one fired, network-level and content-free, no blame framing.

### 5.11 Digest (no change)
- Already built; admin-only; ntfy. Leave alone. The idea of using request counts as a "dead flow" signal is already available in the existing requests count. Email delivery is out of scope: no owner decision supports it.

### 5.12 Drift honesty (existing, with owner call)
- "Applying..." until router-confirmed is already built. Drift alerts for IPv6 rotation of a protected device depend on the open owner call (PR #251); do not call this build-ready. Document the known fail-open window at expiry when the router service is down.

## 6. Dependencies

| Item | Needs |
|---|---|
| 5.1 | push receipt on phone; app route; `hiddenAlerts` rule |
| 5.2 | status endpoint field (contract), live grant proof for the "switching on" state |
| 5.3 | none beyond flags; concurrency test |
| 5.4 | owner sign-off; live focus and reward tests |
| 5.5 | privacy review for chips; dependency review for QR |
| 5.6 | RD1 before push is enabled for real use |
| 5.9 | none beyond flags for the web-only items; the rest needs a contract change or an owner decision (audit complete) |
| 5.10 | Phase 4 router release, C0 probe approval |

Global gate: Phase 0 and the scoped grant, reward and focus live tests.

## 7. Order

1. Phase 0 live proof (Section 2). Nothing below changes what must come first.
2. RD1 owner decision, asked now because D3's hold is already built and push is not yet enabled.
3. Read the child status states (small, unblocks 5.2). The schedule editor audit is done.
4. 5.3 and 5.5 (client only), then 5.1 once push receipt is proven, then 5.2.
5. 5.4 after owner sign-off; the web-only items of 5.9 at any time.
6. 5.10 rides the Phase 4 release.

## 8. Success measures and kill criteria

Proposed, to be agreed with the owner. Audit rows can supply most of this data cheaply before building anything.
- Median time from request to grant, and the share of requests expiring unanswered. Baseline first from the owner-only week.
- Count of "approved but not router-confirmed" events. Any occurrence is the existing stop rule.
- Kill or revert a change if time-to-grant does not improve or unanswered share rises over two weeks.
- Run a short parent and child walkthrough on the demo router before 5.2 and 5.6 copy is final.

## 9. Proposed owner decisions (RD prefix)

- **RD1**: quiet-hours handling of `time_request_pending` (changes built D3 behaviour). Recommend (b) copy plus (a) opt-in; no TTL extension.
- **RD2**: whether "End focus" on a request card is acceptable given F5.
- **RD3**: confirm dropping escalation in favour of the runbook order and "Ask a parent directly" copy.
- **RD4**: standing allowance or auto-approve: whether to build it at all. If yes, only after live grant proof and a clean owner-only week, with the 60-minute cap and audit rows. Not recommended before then.
- **RD5**: canned reason chips versus the optional free-text reason.

## 10. Do not build

- Grant inside the push; child, minutes or reason text in pushes; message or content scanning; a hard daily cap; auto-approve before live proof; child accounts or child push; router-side child warnings; automatic focus end on an ask; billing features; mobile data or hotspot control; email digests; a TTL extension for overnight requests.

## 11. Caveats

- Complaint evidence is anecdotal and several sources are weak; verify before quoting.
- No Family Link request-flow complaints were found (UNVERIFIED either way). Apple's iOS 26 exception flow was not read. Prices are UNVERIFIED.
- Tap counts are static-read estimates.

## 12. Sources

Market pass: support.google.com/families/answer/7103340; support.apple.com/en-us/105121; 9to5mac 2023-07-31 and 2024-02-01 Screen Time pieces; macrumors 2023-07-30; techcrunch 2023-07-31; phonearena (id149334); discussions.apple.com threads 255548978 and 256154725 (and the jp-prz thread); security.org Bark review; techradar Qustodio and Net Nanny reviews; safewise and tomsguide Net Nanny reviews; netnanny.com blog; sikayetvar Family Link complaint; airdroid Family Link and Bark pages (competitor vendor, low weight); unstar.app ranking (low weight); App Store listing id1150085200. Repo (static read): web/public request.js, time-requests.js, schedule-editor.js, app.js; service/src time-requests.ts, push-sender.ts, http.ts; docs/ROADMAP.md.
