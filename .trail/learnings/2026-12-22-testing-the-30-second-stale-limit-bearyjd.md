---
title: "Testing the 30 second stale limit on the waiting count needs a hidden page, not a hung route"
author: Bearyjd
date: 2026-12-22
cost: { minutes: 25, tokens: 23847 }
id: l-ffd11ee7
scope: repo
status: active
src: agent
touches:
  - web/tests/pending-deeplink.spec.ts
  - web/public/time-requests.js
---

## Decided
The test for STALE_MS in web/public/time-requests.js overrides document.hidden so no GET /time-requests is sent, moves the date with page.clock.setSystemTime and lets one poll run, asserting the count is there before 30 seconds and gone after.

## Tried and ruled out
Hanging the route and calling page.clock.runFor(40000) passed with the age rule deleted, because the faked abort timers fire too: the read fails or app.js goes Not responding, and publish() hides the count for that reason instead.
