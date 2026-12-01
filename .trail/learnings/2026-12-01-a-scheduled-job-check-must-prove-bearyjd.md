---
title: "A scheduled job check must prove the timer ran it, because a hand-started run also reports success"
author: Bearyjd
date: 2026-12-01
branch: docs/learning-schedule-recovery-redesign
cost: { minutes: 1, tokens: 2968 }
id: l-669831f5
scope: repo
status: active
src: agent
touches:
  - deploy/systemd/couvrefeu-backup.timer
  - deploy/backup.mjs
---

## Decided
A check that a scheduled job ran requires the timer's own trigger time at or after the due time, a last run that began within moments of that trigger, a finished (not in-progress) unit, and an output file written after the trigger. The install had started the backup by hand, so the unit already reported success before the timer ever fired.
In the code: deploy/systemd/couvrefeu-backup.timer and deploy/systemd/couvrefeu-backup.service, output of deploy/backup.mjs. Read LastTriggerUSec on the timer; ExecMainStartTimestamp, ActiveState and Result on the service. Package outside the repo in ~/.cache/cf-overnight/ct107-backup-check-20261130/ (verify.sh).
## Tried and ruled out
Trusting Result and exit status alone: the rehearsal showed OK with no timer run. Trusting the trigger time alone: a hand rerun after a failed timer run, and a run still in progress, both showed OK.
## Watch out
deploy/backup.mjs reuses an existing verified copy for the same day, so a fresh pre-change backup needs its own --dest. Opening a SQLite file in write-ahead-log mode read-only leaves side files behind; check header bytes 18 and 19 equal 1 first. On later days timer and service values describe the latest run, so only a same-day check proves the first run.
