---
title: Unrelated LAN devices caused false drift and a stuck transition journal
author: Bearyjd
date: 2026-12-15
branch: worktree-agent-a4a776eb90bde9895
cost: { minutes: 46, tokens: 256117 }
id: l-40208e48
scope: repo
status: active
src: agent
touches:
  - "router/lib/firewall.sh#cf_owned_bindings"
  - "router/lib/firewall.sh#cf_effective_digest"
  - "router/lib/firewall.sh#cf_transition_fresh"
  - tests/test-core.py
---

cf_addresses in router/lib/core.sh lists every br-lan binding, so comparing its whole output over time (cf_effective_digest, cf_transition_fresh in router/lib/firewall.sh) let any phone joining the LAN report drift, or retain firewall.intent with transition_address_changed. Compare through cf_owned_bindings: child and protected MAC rows plus PROTECTED/UNCERTAIN markers. Plain protected rows stay in on purpose: when an unrelated device claims a protected IP the PROTECTED row does not change, only the plain row vanishes, so CF_UNION rows plus markers alone would miss it. Filter at comparison time, not when writing the journal, so intents already retained on a router recover. Still tripping by design: a child's or protected device's own IPv6 rotation or lease-less state change.
