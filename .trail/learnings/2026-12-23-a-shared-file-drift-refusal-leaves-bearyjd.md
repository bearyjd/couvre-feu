---
title: A shared-file drift refusal leaves every managed child cut off
author: Bearyjd
date: 2026-12-23
cost: { minutes: 169, tokens: 529180 }
id: l-8a147d5b
scope: repo
status: active
src: agent
touches:
  - "router/lib/firewall.sh#cf_apply"
  - docs/runbooks/shared-file-drift.md
---

Why 'leave the drift in place' is not a safe answer: cf_apply attaches the transition guard (drops every managed child, union = cf_kids) before cf_native_apply reaches the journal preflight in router/lib/install-common.sh, so any cfctl run that must rewrite the cf_sched_* sections while the firewall file, crontab or sysupgrade.conf has drifted keeps the guard attached. Pause and resume then fail with firewall_transition_incomplete, and status observed.paused can be empty although the children are blocked.

It is not only 'a schedule or extra-time change'; two review rounds found missed triggers. The sections are one per window per device MAC and are left out during active extra time, so these also rewrite them: adding, removing, replacing or moving a device of a child with a schedule, and extra time starting or ending (pause, block all and one-shot focus end it). No parent change is needed when extra time runs out, or when a third party edited a cf_sched_* section (cf_native_config_verify fails): the minute expire does it, and desiredRevision then equals confirmedRevision, so use status ok, not the revisions. Write the operator rule as one allowed action (plain pause or resume of a child without extra time), never as a list of dangerous ones.

Restoring the file from <key>.staged and running cfctl expire recovers, unless a firewall reload already loaded the edited sections: expire then fails with native_kernel_pending until another firewall reload. Seen only in the router fixture, not on a router. A code fix (check the shared files before attaching the guard) changes router release bytes, so it needs an owner decision.
