---
title: A PWA POST checked only against a mocked route was rejected by the real service
author: Bearyjd
date: 2026-12-14
cost: { minutes: 3, tokens: 103509 }
id: l-04321f16
scope: repo
status: active
src: agent
touches:
  - web/public/push-settings.js
  - web/tests/walkthrough-fixture.ts
---

## Decided
- A parent-page POST with nothing to say still sends an empty JSON object with Content-Type application/json, because the service reads and type-checks a body on every POST route. Changing the service to accept bodyless POSTs was not chosen: the type requirement is part of the request hardening.
- Cover a new parent-page button through the walkthrough stack, which runs the real service routes, not only a spec that fulfils the route itself.

## Tried and ruled out
- Relying on push-settings.spec.ts to prove the test-push button works: it mocks /push/test, so it stayed green while the button answered 415 json_required on the real service, and even asserted the bodyless request.
