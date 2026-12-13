---
title: "Running the router fixtures on a stock Linux checkout fails with a misleading helper_missing, and an unpartitioned sharded suite ran zero tests"
author: Bearyjd
date: 2026-12-11
branch: main
cost: { minutes: 1, tokens: 1494 }
id: l-5bb01752
scope: repo
status: active
src: agent
touches:
  - tests/run.sh
  - tests/fixtures/partition.py
  - tests/test-platform-integration-partitions.py
  - tests/fixtures/pinned_helper.py
  - router/lib/platform-bootstrap.sh
---

## Decided
- Run the router fixtures with the hash-pinned x86_64 BusyBox 1.33.1 (CF_TEST_BUSYBOX). Since #228 the fixtures strip group/other write from their own copies of the tree, so a 775 checkout no longer matters through `tests/run.sh` (it sets umask 022); a direct `python3 tests/test-*.py` run still needs umask 022.
- `-k PATTERN` on a sharded suite filters over the whole module (the partition is ignored); `-k` is ignored for explicit test ids, so the runner loads the module instead of passing ids.
- An unpartitioned, untargeted run of a sharded suite now runs every test; it used to exit 5 with NO TESTS RAN, which stopped `sh tests/run.sh` at its first sharded suite. CI never noticed because it always sets a partition.

## Tried and ruled out
- Reading `platform helper_missing` as a missing or wrong BusyBox helper: the helper was fine. The platform bootstrap refuses any parent directory that is group-writable, and the fixtures copy the source tree's modes. A default Ubuntu umask of 002 makes a git checkout 775, so every fixture that installs the helper failed.
- Running the whole 57-test suite inside the partition regression test: it took over 300 s and timed out. A two-test stand-in suite proves the same thing in seconds.

## Watch out
- Pattern-based process kills (`pkill -f`, `pgrep -f`) matched the agent's own shell command line, because the command text contained the pattern. Kill by port or pid instead.
- `empty-witness.test.ts` ("actual marked fresh scoped install output") also needs the pinned BusyBox, so it fails on a machine without it even though the code is fine.

In the code: tests/fixtures/partition.py (main), tests/test-platform-integration-partitions.py, tests/fixtures/pinned_helper.py (helper_binary), router/lib/platform-bootstrap.sh (platform_helper_parents).
