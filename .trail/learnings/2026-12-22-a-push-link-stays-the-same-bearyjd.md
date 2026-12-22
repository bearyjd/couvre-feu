---
title: A push link stays the same for every alert so it says nothing about the alert
author: Bearyjd
date: 2026-12-22
branch: feat/push-deeplink-waiting-count
cost: { minutes: 33, tokens: 183286 }
id: l-bd7323ad
scope: repo
status: active
src: agent
touches:
  - service/src/push-sender.ts
  - web/public/time-requests.js
---

## Decided
Every alert push links to the same fixed route, #home/requests; the digest and test pushes link to /. The pending-requests card links to Alerts when nothing is pending, for pushes about other alerts.

## Tried and ruled out
A per-kind link (requests vs other alerts) was not built: the link would tell the ntfy server and relay what kind of alert it was, and docs/service-contract.md promises alert kinds are never read into a push. The "N waiting" count is derived from GET /time-requests, which is already 404 for anyone who may not decide, so it needs no service change.
