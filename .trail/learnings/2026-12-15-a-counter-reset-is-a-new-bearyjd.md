---
title: "A counter reset is a new counter_epoch or a lower counter, never a change of router_epoch"
author: Bearyjd
date: 2026-12-15
branch: fix/activity-counter-reset
cost: { minutes: 1, tokens: 44065 }
id: l-a5e6e72c
scope: repo
status: active
replaces: l-8ed77c80
src: agent
touches:
  - service/src/activity-store.ts
  - service/src/device-coverage.ts
  - service/tests/activity-store.test.ts
  - demo-router/src/activity.ts
  - web/public/coverage.js
---

## Decided
- router/lib/activity.sh fills `router_epoch` with the router clock at read time, so service/src/activity-store.ts must not compare it: doing so stored every consecutive real read as `reset` with no delta. Reset is a new `counter_epoch` (chain rebuild, reboot, slot swap; persisted monotonic in activity.epoch) or a lower counter. No router change was needed.
- Rows stored as `reset` by the old comparison are left in place, with no migration: permit-gated reads are more than 90 s apart, so recomputing them would give `gap`, not a delta.
- In service/src/device-coverage.ts a device's traffic is a rise in its cumulative counters between consecutive stored reads with the same `counter_epoch`, at any spacing. Counting only `delta_state='valid'` rows showed "0 of 1" after a 30 s quiet pair while a later `gap` row had risen by gigabytes.
- A device with no rise that has a `gap` or `reset` row in the window is unmeasured, never a measured zero, and web/public/coverage.js says the count is between reads, because reads do not span the whole day.
- web/public/coverage.js takes a `stale` callback and web/public/app.js calls `coverage.update()` from `tick()`. Once a status passes 30 s, `needsRefresh` stops the 10 s poll, so `render()` never runs again and a panel fed only by `render()` keeps its last claim forever. When stale the panel shows "Router status unknown" with no "0 of N" row until a new GET /coverage answers.
## Watch out
- Activity fixtures must advance `router_epoch` on every read. A constant one hid this bug through every suite.
- Browser tests must run through `npm run test:web`. Plain `npx playwright test` skips web/playwright.config.ts and fails hundreds of specs with EADDRINUSE on the shared test port.
