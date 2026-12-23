---
title: A 15 minute pause to end extra time can loosen access in two hidden ways
author: Bearyjd
date: 2026-12-23
branch: feat/extra-60-end-extra-time
cost: { minutes: 176, tokens: 708718 }
id: l-540ddf2d
scope: repo
status: active
src: agent
touches:
  - web/public/time-requests.js
  - web/public/app.js
---

Decided: End extra time on a request card (web/public/time-requests.js, pauseHeld) is withheld over any manual pause and also while any request of that child has repause waiting or applying, because a pause replaces the one already there. Watch out: the second case is not visible in GET /people. On the resume path (demo, pre-grant rows) approval removes the pause and TimeRequestService.repause drops the owed restore as superseded once it sees a newer pause, so a timed pause there silently discards an untimed one.
