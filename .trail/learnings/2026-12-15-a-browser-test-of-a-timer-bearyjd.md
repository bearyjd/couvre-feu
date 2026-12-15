---
title: "A browser test of a timer-driven redraw must pause the clock, or a late poll hides the regression"
author: Bearyjd
date: 2026-12-15
branch: fix/device-coverage-followups
cost: { minutes: 197, tokens: 724879 }
id: l-44ffbe7e
scope: repo
status: active
src: agent
touches:
  - web/tests/coverage.spec.ts
  - web/public/coverage.js
  - web/public/app.js
---

The stale-status test in web/tests/coverage.spec.ts passed with coverage.update() removed from tick(), because page.clock.runFor lets real poll responses land after the status is already old, and render() redraws the panel anyway. Holding the requests is not enough: api() in web/public/app.js aborts after 12s on the faked setTimeout, which flips the page offline and empties the panel. Hold the request and jump with page.clock.pauseAt, then check the test fails with the line under test deleted.
