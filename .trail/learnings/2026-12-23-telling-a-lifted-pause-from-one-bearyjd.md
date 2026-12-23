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

Decided: the request card (web/public/time-requests.js, pauseHeld) reads effectiveManualPause before manualPause. manualPause alone cannot tell a pause a grant is lifting from one already blocking access, and the second is usually the pause End extra time just sent: treating it as the first told the parent to pause until resume, which untimes it. On the resume path no grant_ended follows, so the row keeps its Granted until text. Why: tests that stopped at the Pause requested notice did not see this; assert the card after the next GET /people. Action outcomes are kept apart from list read errors so a failed poll cannot replace Outcome unknown.
