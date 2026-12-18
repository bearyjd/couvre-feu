---
title: A protected MAC that is already a router guest must neither refuse commands nor invalidate observations
author: Bearyjd
date: 2026-12-15
cost: { minutes: 30, tokens: 252823 }
id: l-c88c518c
scope: repo
status: active
src: agent
touches:
  - router/cfctl
  - router/install.sh
  - router/lib/firewall.sh
  - router/lib/platform-bootstrap.sh
  - router/release.sha256
  - router/uninstall.sh
  - tests/run-fixtures.py
  - tests/test-core.py
  - docs/ROADMAP.md
  - docs/RUNBOOK.md
---

## Decided
- Protection wins and recovery needs no file surgery. Router: cf_policy_safe takes 'stored' for the policy already on the router and then tolerates a protected GUEST (a protected person MAC still refuses); a policy about to be accepted (rpc-sync staged, cfctl sync) stays strict. cf_guest_macs leaves protected MACs out, so no guest rule is ever installed for one. Service: withoutProtectedGuests drops them from the observed accepted policy before validation and before building the next change, so the next change removes the guest.
- Rebind needs no guard for this: the observation stays valid, so there is no stuck state to guard against.

## Tried and ruled out
- Refusing everything while a guest is protected: it also refused the sync that removes the guest, so only hand-editing state or the protected file recovered.
