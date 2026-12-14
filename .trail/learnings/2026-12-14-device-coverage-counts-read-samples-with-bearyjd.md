---
title: "Device coverage counts read samples with SELECT, never ActivityStore.report"
author: Bearyjd
date: 2026-12-14
branch: feat/device-coverage
cost: { minutes: 26, tokens: 0 }
id: l-e5522596
scope: repo
status: active
src: agent
touches:
  - web/tests/tabs.spec.ts
---

GET /coverage (service/src/device-coverage.ts) reads activity_samples with its own SELECT because ActivityStore.report() calls purgeUnenrolled(), which deletes rows, so a read route built on it would write to the database. A new section under More also has to be added to the exact order pinned in web/tests/tabs.spec.ts; the focused panel spec stays green without it.
