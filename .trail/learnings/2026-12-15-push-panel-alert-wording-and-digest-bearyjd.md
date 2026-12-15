---
title: Push panel alert wording and digest wire test host port
author: Bearyjd
date: 2026-12-15
branch: fix/push-panel-digest-wiring
cost: { minutes: 241, tokens: 983986 }
id: l-3df5cc42
scope: repo
status: active
src: agent
touches:
  - docs/ROADMAP.md
  - docs/service-contract.md
  - service/src/integration-main.ts
  - service/src/push-settings-wiring.ts
  - service/tests/push-digest-blocked.test.ts
  - service/tests/push-settings-wiring.test.ts
  - web/public/push-settings.js
  - web/tests/push-settings.spec.ts
  - docs/enforcement-contract.md
  - router/cfctl
---

web/public/push-settings.js outcomeText: the failed-alert text must not name one alert, because the last-outcome record outlives it; it says 'Open alerts stay in the app.'. service/tests/push-digest-blocked.test.ts: the wire search must exclude the Host header, whose random port can contain '28'; the service never chooses to send Host.
