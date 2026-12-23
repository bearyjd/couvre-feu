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

Why 'leave the drift in place' is not a safe answer: cf_apply attaches the transition guard (drops every managed child, union = cf_kids) and cf_main writes the policy before cf_native_apply reaches the journal preflight in router/lib/install-common.sh. So a cfctl schedule or extra-time change that meets a drifted firewall, crontab or sysupgrade.conf keeps the guard attached; pause and resume then fail with firewall_transition_incomplete, and status observed.paused is empty although the children are blocked. Restoring the file from <key>.staged and running cfctl expire recovers. Seen only in the router fixture, not on a router. A code fix (check the shared files before attaching the guard) changes router release bytes, so it needs an owner decision.
