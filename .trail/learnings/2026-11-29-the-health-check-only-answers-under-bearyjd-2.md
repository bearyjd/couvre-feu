---
title: "The health check only answers under the app's public name, and the deploy guide now says so"
author: Bearyjd
date: 2026-11-29
branch: docs/update-docs-20261129
id: l-b14f0bca
scope: repo
status: active
replaces: l-08b916b2
src: agent
touches:
  - service/src/http.ts
  - docs/runbooks/deploy.md
  - service/src/integration-policy.ts
  - service/src/admin-children.ts
  - service/tests/integration-worker.test.ts
---

## Decided
The health route needs no sign-in but is still subject to the caller allow-list and the host name check, so every probe, the heartbeat included, goes through the public name. The deploy guide no longer offers the network-address alternative.
Plan the first enrollment as unproven and write an offline test for it before scheduling a router trial. A manifest change itself is not a re-enrollment: rebinding keeps accounts and passkeys.

## Tried and ruled out
Describing it simply as unauthenticated, or probing the app's own address: the request handler rejects an untrusted source or a different host name before it reaches the route.
Expecting service start or a parent's Pause to do it: startup does not enroll, and on an empty router the app hides the revision token and refuses to add the already stored first device. The one-device pilot enrolls inside its own script and then removes everything.

## Watch out
This comes from reading the code. What the public-name probe needs from the app host (name resolution, firewall and any address restriction) has not been run on a live system.

In the code:
- service/src/http.ts request handler: untrusted source check, then Host check, then the /health branch
- docs/runbooks/deploy.md "Monitoring (heartbeat)"
The code appears to allow removing the stored device locally and adding it again, which queues an enrollment. No test covers that chain, and with automatic sending off the observation must be under 30 seconds old at each step, which separately approved commands are unlikely to meet.

- service/src/integration-policy.ts: enrolled(), queue(), OBSERVATION_FRESH_SECONDS
- service/src/admin-children.ts: device_remove local delete, device_add
- service/tests/integration-worker.test.ts "an empty installed policy can be observed..."
