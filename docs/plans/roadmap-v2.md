# Roadmap v2: remaining work and friction removal

Status: proposal; the owner decided RD1 to RD5 on 2026-12-22 ([section 9](#9-proposed-owner-decisions-rd-prefix)). Parts have since been built, each noted in its section as "Built since" (checked against `main` on 2026-12-23); everything built stays behind off-by-default flags and unverified on this router. The owner decisions D1 to D9 in [ROADMAP.md](../ROADMAP.md) are not changed. PRP-006 has its own D1 to D8, so new proposals here use the prefix **RD** (RD1 to RD5) to avoid collisions.

Evidence labels:
- **[E-market]**: public pages, forums, reviews. Mostly anecdotal. Existence of a feature in a big vendor shows a pattern, not that it works for this product.
- **[E-code]**: static read of the repo. No demo was run and tap counts are estimates.
- **[Inference]**: hypotheses to test with a short parent and child walkthrough.

Input gaps: the schedule-editor audit first stopped after parent task 4 and is now complete ([schedule-editor-audit.md](schedule-editor-audit.md)). The Bark, Qustodio and Net Nanny takeaways stopped after the structural-weakness point. Items built on missing parts are marked "audit incomplete" and must be re-audited before build.

## 1. Scope and base

This plan covers two things: where the remaining ROADMAP phases stand, and a layer of low-friction UX changes. It does not replace the ROADMAP.

**Everything below sits on a partly verified base.** Per ROADMAP "Live proof" (operator records): the release built from `main` at `21fc738` passed a permanent install on 2026-12-20 and live scope acceptance steps 1 to 8 with one authorized device; step 9 returned nothing and is unverified. Packet checks, a real child enrolment and pause/resume on a device are not done, so no UX item here has been tested on a real child. This holds only while no later PR changes router release bytes. An earlier note here said a reinstall with the real appliance protected was due; whether the 2026-12-20 install covered it is not recorded. All feature flags are off by default. Each exact live-router invocation needs owner approval (AGENTS.md).

## 2. Remaining ROADMAP items, sequenced

These are not re-planned here, only placed. Source: ROADMAP.md.

1. **Phase 0 live proof** (blocks everything that needs enforcement truth): install and scope acceptance steps 1 to 8 are done (2026-12-20); the step 9 log evidence, packet checks and the one-device MVP remain.
2. **Phase 2 completion**: push receipt on the phone (the Phase 2 exit), subscription lifecycle, honest delivery states, then rollout owner-only before all parents, with the digest off until two weekly digests are checked. Stop rule: any grant shown approved that the router did not confirm.
3. **Phase 3 schedules**: still open is the timezone strategy at the live test.
4. **Phase 4 router release**: items 3 (default-restrict, decide after a month) and 10 (guest). The guest profile (PR #241) was merged 2026-12-17, behind `guest.enabled` (off), and is unverified on this router; same-segment traffic is not blocked and the cap is 16 devices. The C3 per-MAC DNS counter, scoped conntrack read and reject rules for bypass detection (item 13) are unbuilt router changes that would ride this release.
5. **Phase 5**: item 8 measurement spike (offline half done, #276; live half not run), item 9 DoH list.
6. **Content filtering** (items 11 and 12): the C0 live probe awaits owner approval; the NextDNS CLI on the router needs exception E1 to AGENTS.md, Security & Configuration.
7. **Open owner calls**: IPv6 rotation of a protected device counting as drift (PR #251 left it); the two PR #249 router follow-ups (the #254 follow-ups are closed by #274).

## 3. Evidence summary

**Pattern is common, not proven here.** Family Link and Apple Screen Time both use a child request, a parent decision and timed bonus time kept apart from standing limits. That matches the existing request, Grant, Reward and Focus design. [E-market, support pages: shows the pattern exists, not outcomes]

**Router-side enforcement avoids some device-side weaknesses** (clock tampering, uninstalling an app). It has its own: MAC randomisation, VPN or DoH bypass, device swapping, mobile data and hotspots. Item 2.9 below and bypass detection exist for the first ones; docs should keep pointing to Family Link or Screen Time as the complement. [E-market, E-code]

**Complaint themes (anecdotal, status of 2023 to 2025 bugs unknown today):** reports of silent failure in Screen Time (settings reset, approvals not applying) and alert fatigue in Bark. Some sources are weak (a competitor vendor blog, single complaint pages, a ranking blog). "Dominant" is not established. Bark's "5 to 10 flags a week, 1 to 2 real" is UNVERIFIED. Statements that Family Link warns before lock and that Net Nanny's child meter is praised are unsourced in the pass and are dropped as evidence.

**Comparable category gap:** no router or DNS peers (Firewalla, Circle, NextDNS-style tools) were researched. The existing [comparable-products-features.md](../research/comparable-products-features.md) covers feature rows; this adds only the device-app complaint layer.

**Design response (Inference):** confirm every action from router-confirmed state, keep alerts rare and content-free, do not depend on one channel.

## 4. Facts checked in the code

- `REQUEST_TTL_SECONDS = 900` and `REQUEST_COOLDOWN_SECONDS = 300` (service/src/time-requests.ts). An unanswered request lapses after 15 minutes on its own.
- The push sender sets `Click` to `origin + '/#home/requests'` for alert pushes and `origin + '/'` for digest and test pushes (service/src/push-sender.ts, #279).
- `hiddenAlerts` (service/src/http.ts) hides `time_request_pending` from actors who may not decide. Any "N waiting" count must use the same rule.
- The child page (web/public/request.js) has `approved` copy showing an absolute clock time. `RequestState` includes `approving`, and `describe()` in request.js has no case for it, but the child never receives that state: `childStatus()` in `service/src/time-requests.ts` maps `approving` to `pending` on purpose, so the child sees "Waiting for a parent" until the router confirms the grant (`approved`, which can later become `apply_failed`); a refused apply sends `approving` back to `pending`. A client `approving` message would be dead code and would contradict that choice. The ROADMAP already records that the child "starting..." copy was not part of F3/PR #94.
- D3 held-until-morning is **already built and merged** (#201, #207): `heldKinds()` in service/src/push-runtime.ts (`HELD_KINDS` before #284) holds `time_request_pending` and `repeated_blocked_attempts` from 21:00 to 07:00 New York, and `GET /push/settings` exposes `quietHours` and `heldKinds`. ROADMAP table row 4 says so. Push is still off and unverified on the phone. Since #284 the child page says at night that a parent may not see the request, so the bedtime dead end below is no longer silent; the request is still held unless `push.requestsAtNight` is on.
- The weekly counts-only digest is **already built** (B7, `digest.enabled`, admins only, Sunday 18:00, requests, grants and pauses, plus a C4 blocked-lookup line). Delivery is self-hosted ntfy. Email is not in any owner decision.

## 5. Proposed changes

Categories: **A** client or copy only; **B** needs a service contract change; **C** needs an owner decision; **D** audit incomplete. All are behind existing off-by-default flags and gated by Phase 0.

### 5.1 Push deep link and pending count (A/B, small)
**Built since:** #279. Alert pushes open `#home/requests`; the pending count shows in the card and as the Home tab badge. Unverified: whether the link survives the ntfy iPhone relay, and push receipt on a phone. The proposal as written:

- Before #279 the push opened `/`. Propose Click to a pending-requests view (a route that must exist in app.js; verify) and an "N waiting" count that respects `hiddenAlerts`.
- Not proposed: Grant inside the push (an unauthenticated approve breaks the passkey session model).
- Unverified: whether Click survives the ntfy iPhone relay, and how often the session or passkey gate appears. Approval is "push, open, possibly an auth prompt, 1 tap". Do not claim fewer taps until measured. Depends on push receipt on the phone.

### 5.2 Child request page (B, medium)
**Built since:** #266 (countdown from the server's `Date` header and the "A parent will see this" copy, no contract change) and #275 (a `focusUntil` field and "Paused for focus until HH:MM, a parent decides."). Not built: an "approving" message, a notice for recurring focus, and the parent and child walkthrough of the copy. The proposal as written:

- Show remaining time from **server-supplied remaining seconds**, not a client clock. Client clocks are the weakness cited against device-side tools.
- An "approving, switching on..." copy is not a client-only change: the server hides `approving` from the child by design (see the `childStatus()` note in section 4), so showing it would be a contract change on the link-based status endpoint and would reveal a pending grant before the router confirms it. Not recommended unless the owner wants that disclosure.
- Copy: "A parent will see this" while pending; "Paused for focus until HH:MM, a parent decides" in place of "Not supported". Pull-based, counts-only, no child accounts.
- Link rate limits and the 5 s poll cost are not analysed here. Check before changing poll behaviour. The offline cache of the child page must not serve a stale countdown.

### 5.3 Grant card defaults (A)
**Built since:** #268. Grant defaults to the minutes last granted for that child, never above the request; the other amounts are under "Other amounts"; tests cover two parents approving at once. The "granted today" chip is not built. The proposal as written:

- Default Grant to the last minutes chosen for that child; collapse "Grant less".
- Concurrency: two parents tapping Grant must resolve to one "approving" outcome with the second seeing the result. Add a test.
- A "N min granted today" chip is deferred, see 5.8.

### 5.4 Focus and Reward controls (C, owner sign-off)
**Decided 2026-12-22 (RD2):** no End focus on a request card. The proposal as written:

- Fewer default focus durations is cosmetic and unevidenced; low priority.
- "End focus" on a pending-request card keeps F5 literally (parent only) but puts a one-tap undo next to a child's ask, which can make asks end focus in practice. That is the pressure F5 was meant to avoid. Treat as a behaviour change needing owner sign-off, not build-ready.

### 5.5 Request-link issuing (A, small to medium)
**Built since:** #267. Copy link, Share (where the browser has it) and manual home-screen steps. No QR code. **Decided 2026-12-22 (RD5):** no reason chips; the optional free text stays. The proposal as written:

- Show copy plus add-to-home-screen guidance at issue time. iOS needs manual Safari steps and cannot be triggered by script.
- The link is a bearer credential shown once. A QR on the parent's screen can be shoulder-surfed, and a hand-written QR encoder is security-sensitive. Prefer copy and share only; add QR only with a vetted dependency and the AGENTS.md dependency review.
- Canned reason chips (no stored text) need a privacy review. Proposal RD5 below.

### 5.6 Quiet-hours handling of requests (C, RD1)
**Decided 2026-12-22 (RD1):** yes, morning copy plus an off-by-default night push, no TTL extension. **Built since:** #284. The child page says to ask in the morning, and `push.requestsAtNight` (off) lets requests push at night. That option covers the whole installation, not one parent, because there is one shared ntfy topic. The proposal as written:

- This changes **built** D3 behaviour (the hold list exists), so it needs the owner's decision before push is enabled for real use.
- Today a request made at 22:00 is held by D3, and the `time_request_pending` alert is derived from unanswered requests, so by 07:00 the request has lapsed (TTL 15 minutes) and there is nothing left to push.
- The earlier idea "hold, then send a 07:00 push" does not work: a request made at 22:00 expires at 22:15 and nothing is left to point to at 07:00 unless the TTL is extended overnight, which also raises the risk of a stale request being granted hours later.
- Options: (a) per-parent opt-in to push `time_request_pending` at night (honest, no TTL change); (b) keep D3 and change child copy to "Ask a parent in the morning" at night instead of "Nobody answered in time". Minimum proposed: (b) copy, plus (a) as opt-in. A TTL extension is a separate, larger change and not recommended.

### 5.7 Escalation (C, largely redundant)
**Decided 2026-12-22 (RD3):** no escalation; say "Ask a parent directly". **Built since:** #284, on the child page in owner mode while the owner account cannot decide. The proposal as written:

- In owner mode only the owner may decide (F1). Pushing a request to another parent who cannot decide is a dead end, and per-parent push subscriptions are not built (Phase 2 lifecycle). The existing runbook order already moves to parents mode after a clean owner-only week. Proposal: no escalation build; instead, child copy "Ask a parent directly" when nobody can decide. RD3 asks the owner to confirm dropping this.

### 5.8 Soft extension budget and "granted today" chip (deferred)
- Based on one UNVERIFIED anecdote, adds a nag against the decided "no daily limit", and has no enforcement. Defer. Measure first: audit rows and the digest already count grants.

### 5.9 Schedule editor and Extra time / Skip tonight (A, audit complete)
Full evidence and the sorted findings: [schedule-editor-audit.md](schedule-editor-audit.md). Checked in code and in the browser fixture; unverified on this router.

**Built since:** #282 built the six web-only findings (including the End control). The contract changes below are not built. The bullets describe the page as audited.

**Decided 2026-12-22, not built on `main`:** keep the 60-minute cap and rename Skip tonight to "Extra 60 min"; keep refusing Extra time before a window starts (no change needed); the request card's End extra time becomes a 15-minute pause.

- Loosening step-up is sound and the classifier fails closed.
- Two windows with different times take 8 taps on the editor (9 from Home), counting a select as two. The second must wait until the first settles, because the service holds one unsettled change at a time. One window already covers several days with the same times.
- Extra time and Skip tonight **can already be ended**: any manual pause removes the allowance. "Pause 15 min" on Home ends it and the schedule applies again by itself. The editor has no End control. The claim that this is a safety gap stays withdrawn, and no router change is needed.
- Build-ready, web only: stop the 10-second refresh rebuilding an open form (it erases a half-typed time); show results and reasons in the child's card (a missing `revisionToken` is not proof of a pending change); an End control using the existing 15-minute pause; focus and error semantics.
- Needs a contract change: saving both windows at once; ending an allowance without a pause. The three owner questions (Skip tonight beyond 60 minutes, Extra time before a window starts, a timed End on the request card) are decided, see above.

### 5.10 Bypass detection (D, premature)
- PR #257 added signals behind `bypassDetection`, but per ROADMAP item 13 there is no live producer: the C3 DNS counter, scoped conntrack read and reject rules are unbuilt router changes, thresholds are placeholders, and the C0 probe awaits approval. Tuning and a sensitivity control are premature. The hand-recorded coverage matrix has had a web panel and an audit entry since #281.
- Design principles to keep (Inference): few contextual alerts, show why one fired, network-level and content-free, no blame framing.

### 5.11 Digest (no change)
- Already built; admin-only; ntfy. Leave alone. The idea of using request counts as a "dead flow" signal is already available in the existing requests count. Email delivery is out of scope: no owner decision supports it.

### 5.12 Drift honesty (existing, with owner call)
- "Applying..." until router-confirmed is already built. Drift alerts for IPv6 rotation of a protected device depend on the open owner call (PR #251); do not call this build-ready. Document the known fail-open window at expiry when the router service is down.

## 6. Dependencies

| Item | Needs |
|---|---|
| 5.1 | built (#279); push receipt on phone still to check |
| 5.2 | built in part (#266, #275); live grant proof for any "switching on" state |
| 5.3 | built (#268) |
| 5.4 | live focus and reward tests; End focus on a request card is not built (RD2) |
| 5.5 | built (#267); dependency review for QR; no chips (RD5) |
| 5.6 | built (#284), night push off; phone receipt at night is unverified |
| 5.9 | web-only items built (#282); decided on 2026-12-22 and to build: the rename and the 15-minute End; the rest needs a contract change |
| 5.10 | Phase 4 router release, C0 probe approval |

Global gate: Phase 0 and the scoped grant, reward and focus live tests.

## 7. Order

**The next step is the live pilot, not more features.**

1. Phase 0 live proof and the pilot (Section 2). Nothing below changes what must come first.
2. RD1: done (#284). The night push stays off by default.
3. Read the child status states (small, unblocks 5.2). The schedule editor audit is done.
4. Done: 5.1, 5.2 (in part), 5.3 and 5.5, ahead of the push receipt check.
5. The 5.9 changes decided on 2026-12-22 (rename, 15-minute End on the request card): not on `main`; PR #286 is open. Its web-only audit items are done. 5.4 has no End focus to build (RD2).
6. 5.10 rides the Phase 4 release.

## 8. Success measures and kill criteria

Proposed, to be agreed with the owner. Audit rows can supply most of this data cheaply before building anything.
- Median time from request to grant, and the share of requests expiring unanswered. Baseline first from the owner-only week.
- Count of "approved but not router-confirmed" events. Any occurrence is the existing stop rule.
- Kill or revert a change if time-to-grant does not improve or unanswered share rises over two weeks.
- Run a short parent and child walkthrough on the demo router before 5.2 and 5.6 copy is final.

## 9. Proposed owner decisions (RD prefix)

**Decided 2026-12-22.** RD1 and RD3 are built (#284); RD2, RD4 and RD5 need no build. The reasons are this plan's analysis, not a quotation of the owner:

- **RD1** yes: morning copy plus an off-by-default night push. A request lapses after 15 minutes, so a held push has nothing to point to in the morning, and a longer lifetime risks a stale grant.
- **RD2** no End focus on a request card. A one-tap end next to a child's ask could make asking end focus (F5).
- **RD3** no escalation; say "Ask a parent directly". In owner mode only the owner can decide.
- **RD4** no auto-approve; revisit after the owner-only week. Grants are not yet proven on this router.
- **RD5** no preset reasons; keep the optional free text. Preset reasons would first need a privacy review.

The other decisions of the same date are in [ROADMAP.md](../ROADMAP.md#decisions-of-2026-12-22). **The next step is the live pilot, not more features.**

The questions as asked:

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
