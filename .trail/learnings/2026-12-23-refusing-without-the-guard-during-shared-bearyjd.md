---
title: "Refusing without the guard during shared-file drift must be proven, not assumed"
author: Bearyjd
date: 2026-12-23
branch: fix/refuse-shared-file-drift-before-guard
cost: { minutes: 56, tokens: 414794 }
id: l-676ba881
scope: repo
status: active
src: agent
touches:
  - "router/lib/firewall.sh#cf_shared_drift_gate"
  - "router/lib/firewall.sh#cf_installed_blocks_hold"
---

cf_shared_drift_gate now refuses a change that must rewrite cf_sched_* before the save and the guard (shared_file_drift). Why expire needs more than that: when extra time ends, simply refusing is only safe because cf_gated_plan installed the blocks behind an xt_time gate that the kernel opens by itself. cf_installed_blocks_hold therefore demands the same confirmed policy digest, a kernel equal to firewall.snapshot, unedited own sections, and a wall clock at or past until. The last one matters because the expiry high-water is latched but the kernel gate is not: after a backward clock jump the child would be online again, so that case keeps the old guard and cuts everyone off.

Ruled out: running the installer's whole preflight early. It hashes every installed file before the first protected write, and the os-trust profile allows only 13 s from entry to that write; three signatures are enough for this defect.

Watch out: while expiry is held even a plain pause of another child needs the missing sections and is refused. In the router fixture, an fw3 reload with reload_include on waits for the backend lock and loses its effect, so a restart test must switch it off and assert that the chains are gone. Ubuntu's BusyBox ash runs its own stat applet, which has no %m, and install.sh then reports 'not on one filesystem'; use dash as CF_TEST_SHELL there.
