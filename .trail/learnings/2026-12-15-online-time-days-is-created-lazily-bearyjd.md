---
title: "online_time_days is created lazily, not at open"
author: Bearyjd
date: 2026-12-15
cost: { minutes: 24, tokens: 2873 }
id: l-a703f150
scope: repo
status: active
src: agent
touches:
  - docs/service-contract.md
  - service/migrations/online-time.sql
  - service/src/db.ts
  - service/src/online-time.ts
  - service/tests/online-time.test.ts
  - docs/CODEMAPS/backend.md
  - docs/ROADMAP.md
  - service/src/activity-store.ts
  - service/src/http.ts
  - service/src/integration-config.ts
---

online_time_days is created by the first rollup (quota.enabled), not at database open: integration-schedule-parity.test.ts requires flag-off row dumps to match main's exact table set. Prune and read tolerate a missing table. Do not move the CREATE back into Store open.
