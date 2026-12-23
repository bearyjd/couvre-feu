# Live acceptance: service scope verbs (`rpc-scope-add` / `rpc-scope-remove`)

Status: **run once, one step unverified.** Per operator records, steps 1 to 8 passed on 2026-12-20 with one authorized device; step 9
(the log read) returned nothing. The service flag `scopeApply.enabled` stays off until every
step below has been done and its evidence kept privately. This is a plan to approve, not an approval: AGENTS.md requires approval for each
exact live-router invocation, reads included.

## Before any invocation

1. The release that adds the verbs (PR #230; new `router/release.sha256`) has had an independent adversarial review and its CI is green on
   the exact commit.
2. The previous live proof does not carry over: the release identity changed. Install the new release by the approved procedure
   ([live first rehearsal](live-first-rehearsal.md)), after testing uninstall/restoration, with protected management MACs preserved.
3. A fresh private authorization names each invocation below by its exact text. Keep the config, MACs, hashes and raw replies in private
   evidence storage; publish only counts, sizes and pass/fail.
4. One authorized test device that is on the LAN right now (the router needs br-lan evidence for it) and is **not** a protected adult or
   management device. Its MAC goes in the private config, never in this file.

## Sequence (one invocation per line, stop at the first surprise, no retries)

All run as the service's restricted key through `cfctl-ssh`, exactly as the service would. `<scopeSha>` is read in step 1; `<MAC12>` is the
test device's MAC without colons.

| # | Exact remote command | Expected | Changes scope? |
|---|---|---|---|
| 1 | `cfctl rpc-status --json` | reply carries `scope` and `scopeSha`; record the floor hash | no |
| 2 | `cfctl rpc-scope-add <PROTECTED_MAC12> --base <scopeSha>` | `{"ok":false,"errors":["scope_mac_protected"]}` | no |
| 3 | `cfctl rpc-scope-add <MAC12> --base <64 zeros>` | `scope_base_conflict` | no |
| 4 | `cfctl rpc-scope-add <MAC12> --base <scopeSha>` | `ok:true`, `action":"scope-add"`, `mac` echoed, `oldScopeSha` = step 1, new `scopeSha` | **yes (add)** |
| 5 | `cfctl rpc-status --json` | `scope` contains the MAC; `scopeSha` equals step 4's | no |
| 6 | `cfctl rpc-scope-add <MAC12> --base <new scopeSha>` | `scope_mac_present` (idempotent refusal) | no |
| 7 | `cfctl rpc-scope-remove <MAC12> --base <new scopeSha>` | `ok:true`, `action":"scope-remove"`, `scopeSha` equals step 1's floor hash | **yes (remove)** |
| 8 | `cfctl rpc-status --json` | scope equals the original floor | no |
| 9 | router log read for the `couvrefeu` tag | INTENT and COMMIT lines for steps 4 and 7 with `admin=service`; none for refusals | no |

Also record, from the router side and without extra invocations where possible: each reply is exactly one JSON line; exit status is 0 for
ok and nonzero for refusals; no lock is left behind (`transaction_contention` absent on the next call).

## Not covered here (separate approvals)

- The interactive verbs refuse the service marker, and the service verbs refuse to run without it (`scope_service_only`). Only the interactive side is covered by the pilot driver; the missing-marker refusal needs its own approved invocation if wanted.
- A lost reply after commit cannot be induced safely on a real router. The service's handling of it (re-read the scope, never re-send) is
  covered by fixtures only and stays labelled as such.
- Steps with the web UI, passkeys and the dispatch cycle belong to the service acceptance, after this one passes.

## Restoration

The sequence ends at the original floor hash. If step 4 succeeded and step 7 did not, remove the MAC with a separately approved
`rpc-scope-remove` (or the interactive `cfctl scope-remove` from an admin session) before anything else, and compare the final `scopeSha`
with step 1. Preserve recovery journals if any refusal mentions drift.
