---
title: "The first device on a fresh router is enrolled by removing it in the app and adding it again, proven only against the fake router"
author: Bearyjd
date: 2026-11-29
branch: test/first-device-enrollment
id: l-625006d5
scope: repo
status: active
replaces: l-b14f0bca
src: agent
touches:
  - service/tests/integration-first-enrollment.test.ts
  - tests/test-rpc.py
  - router/lib/firewall.sh
  - service/src/integration-policy.ts
  - service/src/http.ts
---

## Decided
Enroll the first device by removing the stored one in the app, which only changes the database, and adding it again, which queues an enrollment. A device that is not on the network at that moment is refused before the router records anything, so it can simply be tried again after a new reading. A manifest change is not a re-enrollment: rebinding keeps accounts and passkeys.
Health probes, the heartbeat included, go through the app's public name: the route needs no sign-in but the caller allow-list and the host name check still apply.

## Tried and ruled out
Waiting for service start or a parent's Pause to enroll: startup does not, and on an empty router the app gives no token and refuses to add the already stored device.
Modelling an absent device with the refusal that leaves the router unconfirmed: that one belongs to changes involving already enrolled devices, and it made the app look stuck when a first enrollment is not.
Probing the app's own network address for health: rejected before the route is reached.

## Watch out
With automatic sending off, every app step and the apply need a router reading under 30 seconds old, so the approval has to line each prepared read up with its step. Reads prepared within the same second are one permit and run once. Nothing here has run on a real router; the health-probe requirements are from reading the code.

In the code:
- service/tests/integration-first-enrollment.test.ts
- tests/test-rpc.py test_first_enrollment_of_an_absent_device_is_refused_before_writes_and_retries
- router/lib/firewall.sh cf_preflight: incomplete_address_coverage; incomplete_transition_address_coverage records runtime/error
- service/src/integration-policy.ts OBSERVATION_FRESH_SECONDS; service/src/http.ts request handler order
