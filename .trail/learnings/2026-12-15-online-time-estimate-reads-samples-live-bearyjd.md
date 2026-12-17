---
title: Online-time estimate reads samples live and keeps only daily minute totals
author: Bearyjd
date: 2026-12-15
branch: feat/online-time-estimate
cost: { minutes: 23, tokens: 2873 }
id: l-866343f3
scope: repo
status: active
src: agent
touches:
  - docs/CODEMAPS/backend.md
  - docs/ROADMAP.md
  - docs/enforcement-contract.md
  - service/src/demo-all-bootstrap.ts
  - service/src/demo-all.ts
  - service/tests/demo-all-bootstrap.test.ts
  - service/tests/scope-apply-prune.test.ts
  - tests/fixtures/partition.py
  - tests/test-platform-integration-partitions.py
  - tools/live/penn-pilot.sh
---

service/src/online-time.ts (flag quota, GET /online-time) computes the recent 8 days live through ActivityStore.dailyEstimates, which is read-only: ActivityStore.report() purges rows, so a GET must not call it. Only an hourly rollup writes online_time_days (additive online-time.sql, no user_version bump so the previous binary still opens the DB). A rollup must never overwrite a stored day from a day with no coverage, because raw samples age out first; a day with no row and no samples is null/unknown, never 0. Owner decisions D7-D9: no auto-pause, no limits, so the manifest accepts only {enabled}. Days are UTC days (same as the activity view), a known gap. web/tests/bulk-fixture.ts only wires the activity store when a spec sets activityRoutes, so other specs do not gain the activity routes.
