---
title: "Why a protected device's IPv6 rotation still counts as drift (no safe narrowing)"
author: Bearyjd
date: 2026-12-15
cost: { minutes: 29, tokens: 259107 }
id: l-3d39915f
scope: repo
status: active
src: agent
touches:
  - docs/enforcement-contract.md
  - router/cfctl
  - router/install.sh
  - router/lib/firewall.sh
  - router/lib/platform-bootstrap.sh
  - router/release.sha256
  - router/uninstall.sh
  - tests/test-core.py
  - demo-router/src/activity.ts
  - docs/ROADMAP.md
---

Analysed after PR 245. Protected addresses reach the plan only through PROTECTED markers, which become -d RETURN exclusions ahead of the curfew rejects. A rotation adds a new address and removes an old one; a stale exclusion for an address a child's device later takes over would let that child reach the address unblocked, so the rebuild is required and no narrowing of the marker is safe. Plain protected rows only feed the digest; dropping them would stop IPv4 state flips and unrelated claims of a protected IP counting as drift, but existing tests (unrelated_claims_protected_ip) pin that on purpose and the rules do not change, so it is a policy call for the owner, not done here. Marker-only tests: status cannot isolate the PROTECTED marker (the changed plan is drift by itself), so the journal comparison in cf_transition_fresh is the test. UNCERTAIN cannot exist at sync (coverage refuses), so only a new unusable child neighbour after sync isolates it.
