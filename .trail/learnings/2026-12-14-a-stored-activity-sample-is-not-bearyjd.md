---
title: "A stored activity sample is not traffic, and a non-valid one is still a read"
author: Bearyjd
date: 2026-12-14
cost: { minutes: 24, tokens: 0 }
id: l-3ec51ee9
scope: repo
status: active
src: agent
touches:
  - service/src/device-coverage.ts
  - web/public/coverage.js
---

In service/src/device-coverage.ts, counting any delta_state='valid' row as traffic told parents an idle or absent phone was going through the router: router/lib/activity.sh cf_activity_json emits every configured device, so delta_bytes=0 rows are normal. Taking countersReadAt from valid rows only also said 'never read' after real reads, because permit-gated polls are more than MAX_SAMPLE_INTERVAL_SECONDS apart and store only baseline or gap. So traffic needs delta_bytes>0, last read is any delta_state, and no valid row means unmeasured, not zero. Test through ActivityStore.ingest, not hand-inserted rows alone: hand-inserted zero-byte 'valid' rows had locked the wrong claim in.
