---
title: "An uninstall can refuse because the router copies Couvre-feu's DNS chains into IPv6"
author: Bearyjd
date: 2026-12-16
branch: main
cost: { minutes: 20, tokens: 64826 }
id: l-1f248f52
scope: repo
status: active
src: agent
touches:
  - docs/service-contract.md
  - service/migrations/online-time.sql
  - service/src/db.ts
  - service/src/online-time.ts
  - service/tests/online-time.test.ts
  - docs/CODEMAPS/backend.md
  - docs/ROADMAP.md
  - service/src/activity-store.ts
  - service/src/http.ts
  - service/src/integration-config.ts
---

## Decided
On the GL.iNet firmware, /etc/firewall.nat6 runs on every firewall reload and copies the whole IPv4 nat table into the IPv6 nat table, dropping only DNAT and masquerade rules. That makes an inert IPv6 copy of Couvre-feu's cf_dns chain, its cf2_<slot>_d chain and the prerouting_rule jump. The uninstall's reference check treats them as foreign because it exempts that jump for IPv4 only, so it refuses with foreign_object_reference and changes nothing.

In the code: cf_reference_guard_v2 in router/lib/firewall.sh (the `t=="nat"&&f==4` exemption). Seen live on 2026-12-16; the uninstalls on 2026-12-14 worked because no firewall reload had happened since the install.

## Tried and ruled out
- Device address churn in the allow rules: the live address rules matched the snapshot exactly.
- Hand-deleting the IPv6 copy as a lasting fix: the next firewall reload recreates it, so it only unblocks one uninstall.

## Watch out
The worked-around refusal was cleared by saving the IPv6 nat table and deleting exactly those three objects, then rerunning the retained release's uninstall.sh. Check that the objects are only the inert copy before deleting anything.
