---
title: Unwritable held push mark no longer repeats the push within a running service
author: Bearyjd
date: 2026-12-22
branch: fix/review-round-service-defects
cost: { minutes: 19, tokens: 215583 }
id: l-17cbdb8e
scope: repo
status: active
src: agent
touches:
  - service/src/push-runtime.ts
  - service/tests/push-digest.test.ts
---

The open held alert used to be pushed again on every pass while its sent mark could not be written. service/src/push-runtime.ts now remembers in memory (heldPushed) the newest held alert it pushed, queries above that as well as above the stored mark, and retries the write each pass, because the process does know it sent. Memory is set only after an accepted send, so a failed send is retried. A restart forgets it, and one more push then is still accepted rather than risking a lost alert. The urgent mark has no such memory, so it still repeats while unwritable. This updates the closing note of the schedule template pre-fill learning, which recorded the repeat as unfixed.
