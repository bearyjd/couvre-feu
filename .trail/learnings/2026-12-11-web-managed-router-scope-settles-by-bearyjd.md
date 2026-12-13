---
title: "Web-managed router scope settles by re-reading the scope, not by trusting the transport"
author: Bearyjd
date: 2026-12-11
branch: feat/scope-apply-parent-flow
cost: { minutes: 40, tokens: 501199 }
id: l-cf42f3ad
scope: repo
status: active
src: agent
touches:
  - service/src/integration-automatic.ts
  - service/src/integration-scope.ts
  - service/src/integration-worker.ts
  - service/tests/scope-apply-worker.test.ts
  - service/migrations/integration-020.sql
  - service/src/integration-config.ts
  - service/src/integration-db.ts
  - service/src/integration-scope-apply.ts
  - service/src/router-transport.ts
  - service/src/ssh-router.ts
---

## Decided
- A scope change the service sends is idempotent under the router's compare-and-swap (`--base <observed scopeSha>`) and its present/absent refusals. So an unknown outcome (reply lost, timeout) is settled by the next clean observation of the router's scope, never by re-sending on the transport's word. The dispatch step always settles `resolved` (like inventory) and leaves the dispatch fence alone; the uncertainty lives on the `scope_applies` row.
- A `scope_base_conflict` reply means the scope moved between observation and send: nothing changed, so it requeues (capped at 3 tries) instead of refusing.
- The parent still adds the device a second time after the router allows it (a second passkey step-up). Auto-enrolling after the scope change would mean the service creating an operation later on the parent's behalf; that was left out on purpose.
- After a confirmed unenroll the service queues a scope removal (best effort, never the install-time floor).

## Tried and ruled out
- Parsing the router's scope reply with `parseJSON(text, true)` (router mode): router mode accepts only snake_case keys, and the verbs emit `oldScopeSha`/`scopeSha`/`scopeCount`, so every success would have been rejected and settled as unknown. Use the plain duplicate-aware parser.
- A demo-router browser spec: the demo router models no scope at all. The browser spec runs on the integration fixture with the in-process TestRouter instead.

## Watch out
- Everything is behind `scopeApply.enabled` (absent = off). It needs the router release with `rpc-scope-add|remove` (PR #230) to have passed independent review and live acceptance first; an older router never answers and the change ends as `scope_apply_unconfirmed`.
- `storeDump` hides an empty `scope_applies` table so flag-off rows stay identical to main's golden.

In the code: `service/src/integration-scope-apply.ts`, `service/src/integration-worker.ts` (`applyNextScope`, `claimScope`, `runScope`), `shared/src/router-scope.ts`, `docs/integration-004.md` (Web-managed router scope).
