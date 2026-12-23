---
title: The request card cannot tell a lifted pause from one in force
author: Bearyjd
date: 2026-12-23
cost: { minutes: 68, tokens: 237574 }
id: l-d9bbffea
scope: repo
status: active
src: agent
touches:
  - web/public/time-requests.js
---

Decided: the request card (web/public/time-requests.js, pauseHeld) withholds End extra time over any pause in the last GET /people and never says whether the child is blocked. Why: on the real router effectivePauses ignores allowances, so effectiveManualPause stays set while a grant lifts the pause (docs/enforcement-contract.md), and GET /people (every 10 s, and not at all while needsRefresh is set) is a separate read from GET /time-requests (every 5 s). Ruled out: calling a pause blocking when person.allowance is absent and observationHealth is healthy. A people read from just before the router confirmed the grant has exactly that shape, so a child with access was reported blocked. Also ruled out: advising a pause until resume in that text, since the recorded pause can be the 15 minute one End just sent. Watch out: a test that clicks Refresh status before asserting hides this; web/tests/time-requests-integration-pause.spec.ts holds back one of the two reads instead.
