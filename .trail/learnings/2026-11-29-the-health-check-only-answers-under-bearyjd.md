---
title: "The health check only answers under the app's public name, so a probe aimed at its network address fails"
author: Bearyjd
date: 2026-11-29
branch: docs/update-docs-20261129
id: l-08b916b2
scope: repo
status: active
src: agent
touches:
  - docs/CONTRIBUTING.md
  - docs/RUNBOOK.md
  - service/src/http.ts
  - docs/runbooks/deploy.md
---

## Decided
Document the health route as needing no sign-in but still subject to the caller allow-list and the host name check, and tell operators to probe it through the public name.

## Tried and ruled out
Describing it simply as unauthenticated: that reads as if any address and any host name will get an answer, and the request handler rejects both before it reaches the route.

## Watch out
The deploy guide still offers a plain network-address health address as an alternative for the heartbeat. From reading the code it should be refused whenever the public name differs from that address. This was not run against a live service, and the guide text is still unchanged.

In the code:
- service/src/http.ts request handler: untrusted source check, then Host check, then the /health branch
- docs/runbooks/deploy.md "Monitoring (heartbeat)": HEARTBEAT_HEALTH_URL=http://<APP_IP>:4273/health suggestion
