---
title: "A refused change reaches the page as operation.error, except schedule edits and request-card grants"
author: Bearyjd
date: 2026-12-24
branch: fix/refusal-messages
id: l-4ed14d86
scope: repo
status: active
src: agent
touches:
  - service/src/integration-schedule-settle.ts
  - service/src/time-requests.ts
---

Why the parent saw no reason for shared_file_drift: the code was already in operation.error for Pause, Resume, Block all, grants and rewards, and only the page ignored it. Two paths lost it in the service. refusedBeforeWrite in service/src/integration-schedule-settle.ts stored router_refused_before_write for every code, and the request card only gets decision_code grant_not_applied. So S3 now keeps shared_file_drift, and parentDTO passes the operation's code on as refusal.

Decided: one text module, web/public/router-refusals.js. routerRefusal answers only for state failed, because only that state proves that the router wrote nothing; unknown must stay unknown whatever code it carries.

Watch out: AppError uses the code as its message when none is given, so showing error.message prints a raw code. Use plainReason. A 5xx may have been saved, so its neutral line must not say that the request was refused.

Watch out: the demo reports incomplete_address_coverage without proving that nothing was written, so operationText uses routerRefusal only when isReal().

Watch out: the router fixtures refuse with unsafe_control_directory under umask 002; run them with umask 022 and TMPDIR=/tmp.
