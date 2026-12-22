---
title: "Online-minutes spike: error comes from spreading reads over minutes"
author: Bearyjd
date: 2026-12-22
branch: worktree-wf_a0e443a3-61e-5
cost: { minutes: 15, tokens: 159439 }
id: l-e3933c66
scope: repo
status: active
src: agent
---

The offline spike (service/tests/activity-spike.ts) drives parseRouterActivity, ActivityStore.ingest and dailyEstimates with invented flows. Splitting each read interval evenly across minutes makes heavy use gain about a minute at each end, so an exact match between known and estimated minutes is not expected. A per-minute verdict comes from differencing dailyEstimates at successive times, halving ranges, because calling it for all 120 minutes made the suite take tens of seconds. docs/online-minutes-spike.md holds generated tables that a test compares, because a threshold change must republish them: run the script with --write.
