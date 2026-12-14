---
title: "Device coverage reads a rise in cumulative counters as traffic, however far apart the reads are"
author: Bearyjd
date: 2026-12-14
cost: { minutes: 22, tokens: 0 }
id: l-8ed77c80
scope: repo
status: active
replaces: l-3ec51ee9
src: agent
touches:
  - docs/service-contract.md
  - service/src/device-coverage.ts
  - service/tests/device-coverage.test.ts
  - shared/src/contracts.ts
  - web/public/coverage.js
  - web/tests/coverage.spec.ts
  - docs/ROADMAP.md
  - service/src/http.ts
  - service/src/integration-config.ts
---

## Decided
- In service/src/device-coverage.ts a device's traffic is a rise in its cumulative counters between consecutive stored reads with the same `counter_epoch`, at any spacing. Counting only `delta_state='valid'` rows showed "0 of 1" after a 30 s quiet pair while a later `gap` row had risen by gigabytes.
- A device with no rise that has a `gap` or `reset` row in the window is unmeasured, never a measured zero, and web/public/coverage.js says the count is between reads, because reads do not span the whole day.
- web/public/coverage.js takes a `stale` callback and web/public/app.js calls `coverage.update()` from `tick()`. Once a status passes 30 s, `needsRefresh` stops the 10 s poll, so `render()` never runs again and a panel fed only by `render()` keeps its last claim forever.
- When stale the panel shows "Router status unknown" with no "0 of N" rules row, keeps the older counts under a line saying when they were read, and stays that way until a new GET /coverage answers, so a recovering status does not flash the old claim.
## Watch out
- `router_epoch` in the activity reply is the router clock at read time (router/lib/activity.sh), so it differs on every real poll and service/src/activity-store.ts stores consecutive live samples as `reset`. Fixtures hold it constant, which hides this. Do not require equal `router_epoch` for counter continuity.
- Browser tests must run through `npm run test:web`. Plain `npx playwright test` skips web/playwright.config.ts and fails hundreds of specs with EADDRINUSE on the shared test port.
