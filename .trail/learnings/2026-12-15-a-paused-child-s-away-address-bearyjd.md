---
title: "A paused child's away address is released in place, not by rebuilding"
author: Bearyjd
date: 2026-12-15
branch: fix/reassigned-child-address
cost: { minutes: 112, tokens: 496113 }
id: l-f9b28cc3
scope: repo
status: active
src: agent
touches:
  - "router/lib/firewall.sh#cf_release_reassigned"
  - "router/lib/firewall.sh#cf_transition_prepare"
---

cf_release_reassigned (router/lib/firewall.sh) deletes single inbound rejects instead of running a normal transition. A rebuild without the away child cannot confirm: cf_verify ends on incomplete_address_coverage after the dispatchers have switched, leaving the guard and firewall.intent, and cf_transition_fresh then refuses the child return with transition_address_changed while anyone is blocked. So do not fix this by relaxing cf_transition_identity coverage. It also has to rewrite firewall.snapshot: cf_remove_fw compares it exactly, so a kernel-only delete would fence uninstall (cleanup_drift).
