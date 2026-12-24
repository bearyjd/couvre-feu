---
title: A schedule tap waits for the running status read instead of being disabled
author: Bearyjd
date: 2026-12-24
branch: fix/schedule-save-missed-tap-pr
id: l-2edc3b99
scope: repo
status: active
src: agent
touches:
  - web/public/app.js
  - web/public/schedule-editor.js
---

Cause: a browser fires no click on a disabled button, so disabling Save during each background status refresh lost taps without any message. The demo walkthrough failed now and then for this reason.

Decided: `submit` in web/public/schedule-editor.js locks the form, then `refreshNext` in web/public/app.js waits for the running read and does its own before sending. `controlBlock` takes `duringRefresh` for callers that wait like this; every other control still uses `canControl`.

Watch out: `refreshNext` must await the same promise that `refresh` returned, because `mutate` awaited it first and so continues first. With a separate promise resolved in the finally block, Save started a new read before `mutate` resumed, and the earlier Pause was dropped.

Ruled out: a zero-delay timer to let the earlier tap go first, because the browser tests that freeze the page clock never fire it and the tap hangs.
