---
title: "Router rule bodies must reach awk on stdin, not in -v: a large policy hits the exec argument limit and blocks pause and expire"
author: Bearyjd
date: 2026-12-14
cost: { minutes: 30, tokens: 0 }
id: l-5ec5288a
scope: repo
status: active
src: agent
touches:
  - "router/lib/firewall.sh#cf_reference_guard_v2"
  - "router/lib/firewall.sh#cf_transition_inventory_check"
  - "router/lib/firewall.sh#cf_durable_record"
  - tests/test-core.py
---

## Decided
- Anything that grows with the rule count (recorded bodies, snapshots, one chain's -S output) is fed to awk on stdin, lists separated by a lone "=" line; `printf` is a shell builtin, so it has no size limit. Linux caps one exec argument at 131072 bytes, and `awk -v name="$rules"` failed with "Argument list too long", surfacing only as foreign_object_reference. A lower guest cap was rejected: schedules alone grow the same strings.

## Watch out
- The next ceiling is the 524288-byte cap on firewall.intent (cf_durable_record, transition_too_large): the journal holds about four copies of the rules. By estimate, around 80 native windows fit with 16 guests, fewer with many addresses per child.
- The full-size regression test takes minutes, because the fixture backend is one Python process per iptables call; its weight in tests/run-fixtures.py keeps the shard balanced.
