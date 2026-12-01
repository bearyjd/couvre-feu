---
title: "A bot Node version update needs a second hand-made commit for the pins it misses, and merging it implies a server upgrade"
author: Bearyjd
date: 2026-12-01
id: l-75faa64f
scope: repo
status: active
src: agent
touches:
  - package.json
  - package-lock.json
  - tests/test-deploy-units.py
  - docs/runbooks/deploy.md
  - service/tests/batch-guard-mutations.ts
---

## Decided
When the dependency bot opens a Node update, add one alignment commit on its branch: the deploy-unit test, the docs and runbook, and the manual mutation runner still name the old version. The bot changes only package.json, package-lock.json, the CI workflow and the Dockerfile. Merge stays a deliberate choice, because the runbook then asks for a Node version the offline server does not run yet.
In the code: tests/test-deploy-units.py pins the Dockerfile version with an escaped regex; docs/runbooks/deploy.md (V=, version comments, bundled npm note); service/tests/batch-guard-mutations.ts; find the rest with `git grep -nE '26\.[0-9]+\.[0-9]+|26\\\.'` excluding .trail.
## Tried and ruled out
Reading the two red checks as two faults: the `fixtures` check only summarizes the suites job, so there was one cause and the router fixture shards never ran.
## Watch out
Check the new release on nodejs.org/dist/index.json for its bundled npm before editing the runbook's npm sentence; it changes between releases. Leave older learnings that mention past versions unchanged.
