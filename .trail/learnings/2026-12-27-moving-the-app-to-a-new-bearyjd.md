---
title: Moving the app to a new router install is blocked by leftover unconfirmed status reads
author: Bearyjd
date: 2026-12-27
branch: main
cost: { minutes: 1, tokens: 3996 }
id: l-f8ac228b
scope: repo
status: active
src: agent
touches:
  - service/src/integration-rebind.ts
  - service/src/integration-schedule-apply.ts
---

## Decided
For the live upgrade, cleared only read-kind dispatch steps left uncertain (observe, receipt, activity, inventory), then ran the rebind. A step that could have changed the router still refuses.
Why: a read changes nothing on the router, and ordinary operation settlement already clears them, and the rebind check did not tell reads and writes apart, which was then fixed.

## Tried and ruled out
Upgrading after rehearsing only on a freshly made database: the rebind refused after the service was stopped and the upgrade rolled back. A fresh database has no such steps.

## Watch out
Practise the whole database step on a temporary copy of the live database before stopping the service. The rebind check now ignores and settles uncertain reads; uncertain router changes and running steps still refuse.
In the code: service/src/integration-rebind.ts (rebind_uncertain_claim), service/src/integration-schedule-apply.ts (clears non-apply uncertain steps).
