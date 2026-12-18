---
title: "A router rule cannot give a guest device 'no LAN' on br-lan, and new address rules can be eaten by stale-selector repair"
author: Bearyjd
date: 2026-12-14
branch: feat/router-guest-profile
cost: { minutes: 90, tokens: 0 }
id: l-cfe7e083
scope: repo
status: active
src: agent
touches:
  - "router/lib/firewall.sh#cf_guest_plan"
  - "router/lib/firewall.sh#cf_stale_plan"
  - router/lib/json.awk
  - "service/src/integration-children.ts#withGuests"
---

## Decided
- The guest profile matches source MACs only and names them explicitly in the desired JSON (`guests`), instead of a catch-all "everything unassigned" rule: a catch-all would be default-restrict (off by owner decision) and would catch an adult whose private address rotated.
- Guests are not limited to the RPC scope, because unassigned devices are by definition outside it. That widens what the service key can do and needs the owner's scope acceptance.
- Rules are per MAC with a cap of 16 rather than an ipset: a new set suffix would touch the k|p|d4|d6|u patterns across snapshot, ownership, cleanup and recovery.

## Watch out
- iptables on br-lan never sees frames switched between two devices on the same segment, so the roadmap's "cannot reach the LAN" cannot be met by firewall rules; it needs a separate guest network or layer-2 isolation.
- cf_stale_plan and cf_transition_repair_evidence treat any blocking rule with both `-o br-lan` and `-d <ip>` as a child's reverse address rule and remove it when the address is not a child's. Keep other rules to one of the two selectors.
