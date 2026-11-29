---
title: "Codemaps point at code by name, not line number, and their size and count claims get re-measured on each refresh"
author: Bearyjd
date: 2026-11-29
branch: docs/codemaps-20261129
id: l-ac70d365
scope: repo
status: active
src: agent
touches:
  - docs/CODEMAPS/dependencies.md
  - package.json
---

## Decided
Refresh the codemaps against the current remote main in a separate worktree, and refer to code by file and function name. Re-count file, test and asset totals and re-measure each map's size from the source instead of carrying the old figures forward, because carried figures had drifted.

## Tried and ruled out
Keeping line-number anchors: several had moved within days of the previous refresh, so a reader would be sent to the wrong code.
Trimming the oversized maps during an accuracy pass: it rewrites too much of a file to pass without the owner seeing the diff first, so it is a separate change.

## Watch out
Earlier size estimates in the headers were far too low, so a map can be well over its size target while claiming to be under it. A dependency bump from the update bot does not touch these files.

In the code:
- docs/CODEMAPS/*.md header: Generated date, files scanned, commit, token estimate (bytes of the body / 4)
- docs/CODEMAPS/dependencies.md repeats package versions from package.json
- Skip threshold for owner approval: more than 30% of lines changed
