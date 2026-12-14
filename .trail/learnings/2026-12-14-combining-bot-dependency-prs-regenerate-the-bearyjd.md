---
title: "Combining bot dependency PRs: regenerate the lock and move the nested tiny-cbor too"
author: Bearyjd
date: 2026-12-14
branch: chore/renovate-combined-node-26.15
cost: { minutes: 1, tokens: 28248 }
id: l-240f6514
scope: repo
status: active
src: agent
touches:
  - package-lock.json
  - service/tests/authenticator.ts
  - service/src/auth.ts
---

## Decided
Combined the passkey library, browser test runner and Node bumps on one fresh branch, because the Node bot branch conflicted in README.md and each bot PR rewrites package-lock.json. After editing package.json and running npm install, also run `npm update @levischuck/tiny-cbor`: the passkey library's nested copy otherwise stays on the old version, unlike the bot's own lock for package-lock.json.
The 14.2 passkey library now refuses an enrollment framed by another site (clientDataJSON topOrigin), as login already did. service/src/auth.ts passes no expectedTopOrigin on purpose: the parent app is never embedded. Its algorithm list is explicit, so the library's new ES384 default does not apply.
## Watch out
To test with the exact pinned Node on a workstation that has an older one, unpack the official tarball (checksum verified) into a scratch directory and put its bin first on PATH; the engines pin then matches CI. The image build (deploy/docker/Dockerfile) is not in CI; `podman build` works directly on the host.
