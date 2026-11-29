---
title: "A first device that is off the network is refused differently with and without a schedule, so enroll it by remove and add and expect a short unconfirmed spell"
author: Bearyjd
date: 2026-11-29
branch: test/first-device-enrollment
id: l-3a59d2f2
scope: repo
status: active
replaces: l-625006d5
src: agent
touches:
  - service/tests/integration-first-enrollment.test.ts
  - tests/test-rpc.py
  - router/lib/rpc.sh
---

## Decided
Enroll the first device by removing the stored one in the app (database only) and adding it again. If it was off the network: without a schedule the router records the failure and stays unconfirmed until its minute job re-applies; with a schedule it refuses before writing anything. A rebind keeps accounts and passkeys. Probe app health only through its public name.

## Tried and ruled out
Concluding from reading the router scripts that every absent device is refused before anything is saved: CI showed the no-schedule case takes a later check that records the failure.
Testing from the fixture's fresh activation: it starts unconfirmed, so a recovery check passed without proving anything. Apply once first.

## Watch out
A change in LAN address bindings alone makes the router report drift. With automatic sending off each app step needs a reading under 30 seconds old, and reads prepared in the same second are one permit. Fake router and fixtures only; nothing ran on a real router.

In the code:
- tests/test-rpc.py RpcTests.confirmed_empty and the three first_enrollment tests
- service/tests/integration-first-enrollment.test.ts
- router/lib/rpc.sh cf_transition_prepare || cf_error_record
