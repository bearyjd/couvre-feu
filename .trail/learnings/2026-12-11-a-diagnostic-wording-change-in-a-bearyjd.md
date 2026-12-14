---
title: "A diagnostic wording change in a router script is not free: the script is part of the hash-pinned release"
author: Bearyjd
date: 2026-12-11
branch: test/fixtures-ignore-checkout-umask
cost: { minutes: 20, tokens: 212806 }
id: l-dee3b9ba
scope: repo
status: active
src: agent
touches:
  - tests/fixtures/pinned_helper.py
  - tests/run.sh
  - tests/test-pinned-helper-security.py
  - router/lib/platform-bootstrap.sh
  - router/release.sha256
  - tools/freeze-router-release.py
---

## Decided
- To make the group-writable-checkout failure clearer, change the test harness (normalize modes in the disposable fixture copy, set umask 022 in tests/run.sh) and leave router/lib/platform-bootstrap.sh alone.

## Tried and ruled out
- Rewording `platform helper_missing` in the bootstrap: that file is listed in router/release.sha256, so any edit changes the release identity that the uninstaller checks and that earlier live reviews and approvals were tied to, and 14 tests assert the exact code. The only people helped are those running fixtures locally, so the cost is far larger than the gain.

## Watch out
- Any edit under router/ needs the release re-frozen (tools/freeze-router-release.py) and a fresh review; do not treat a message-only change as harmless.

In the code: router/lib/platform-bootstrap.sh (platform_helper_parents), router/release.sha256, tests/fixtures/pinned_helper.py (drop_group_other_write), tests/run.sh.
