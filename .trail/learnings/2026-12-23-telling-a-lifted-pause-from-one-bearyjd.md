---
title: Telling a lifted pause from one in force on the request card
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

Decided: the request card (web/public/time-requests.js, pauseHeld) treats an effective pause as blocking only when person.allowance is absent and observationHealth is healthy, as web/public/reward-time.js does for blocking. Why: on the real router effectivePauses ignores allowances, so effectiveManualPause stays set while a grant lifts the pause (docs/enforcement-contract.md); reading it alone told the parent a child with access was blocked. allowance is null on any unhealthy status, so that state claims neither. After End sends its own pause, keep advising nothing: pausing until resume would untime it. Ruled out: mocking a lifted pause as manualPause set with effectiveManualPause null, a shape the service never sends; web/tests/time-requests-integration-pause.spec.ts runs the card against the integration service.
