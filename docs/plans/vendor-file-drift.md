# Design note: vendor rewrites of the shared files Couvre-feu edits

Status: **design note only. No code changes.** Nothing here touches a router. Written 2026-12-19 against `origin/main` after
the audit item "vendor-drift" (`router/lib/install-common.sh`, `journal_preflight` drift check, the `else` branch that
ends in `drift at /$rel; preserved current file and backup; resolve explicitly`).

## 1. Finding and what is and is not verified

The installer edits three files it does not own: `/etc/config/firewall`, `/etc/crontabs/root`, `/etc/sysupgrade.conf`.
`journal_preflight` (run by `preflight` at the start of uninstall, install resume and every firewall-prepare) accepts such a
file only if its signature (sha256, mode, owner, group) equals the journaled `before`, `after`, or, for the firewall,
one of the two `firewall.transaction` signatures. Anything else is `drift at /<path>` and the run refuses with the journal
preserved. Restoration is by renaming the journaled original back, so a later vendor edit is also *discarded* by a restore.

Unverified: whether the GL UI (or any vendor tool) rewrites these files after install. `docs/spike-001.md` and the
live-rehearsal runbook record the files' pre-install state only (`sysupgrade.conf` comments only, crontab absent, firewall
replaced by rename). The failure is therefore a latent risk, not an observed one. Reproduction needs a router and a GL UI
action, and AGENTS.md forbids live-router work without per-invocation approval. A fixture can show the refusal (it is
already asserted deliberately in `tests/test-install.py` at the four `drift at /etc/config/firewall` assertions), but a
fixture that edits a foreign line "fails before the fix" only because refusal is the designed behaviour today. It does not
prove that a vendor does this. So this PR does not claim a bug reproduced; it records options.

## 2. Why this is not a one-PR change

The whole-file signature is load-bearing in four places, not one:

1. **Journal validity** (`journal_preflight`): per-file `before`/`after`/`mtime`/`staged` records and the firewall
   `tx_old`/`tx_new` pair must all stay mutually consistent across SIGKILL at every phase (`CF_TEST_INSTALL_CRASH_AT`,
   `CF_TEST_UNINSTALL_CRASH_AT`). Every crash point is reasoned about as "path is exactly one of N known byte strings".
   Region comparison turns that finite set into an unbounded one.
2. **Restoration** (`restore_original`, `publish_temp`, `pt_rollback`, `cron_restore_barrier`): originals move into the
   journal and back by same-filesystem rename, and exact identity (content, metadata, nanosecond mtime) is proved after
   each rename. Preserving a foreign edit means the restored file is no longer the original, so the "exact original"
   proof, `exact_file`, the legacy hard-link/inode records and the retirement/legacy recovery tests
   (`test-install-recovery*.py`, `test-install-legacy-recovery.py`, `test-install-retirement-recovery.py`) all need a
   second definition of success. `docs/enforcement-contract.md` (installation section) states exact-original recovery as a
   guarantee.
3. **The firewall transaction** (`firewall.transaction`, `firewall.pending`): `cfctl` rewrites `/etc/config/firewall`
   itself, as a journaled old/new pair, whenever its schedule sections must change
   ([what starts it](../runbooks/shared-file-drift.md#what-starts-it)). Region logic must be shared by shell in `install-common.sh`
   and the runtime in `firewall.sh`, which already inventories `cf_sched_*` sections by `uci`.
4. **Cron quiescence**: cron restore is fenced by a barrier that captures the live table bytes and waits for the old crond
   instance to drain. Merging into the table changes what "quiescent bytes" means.

Also, the three files have different ownership shapes: the firewall has many `cf_sched_*` sections plus anything fw3
re-serialises (`uci commit` reorders and re-quotes options, so a "foreign" edit can legitimately change the bytes of an
owned section); the crontab and `sysupgrade.conf` have one line and one appended block respectively. One mechanism does not
fit all three.

## 3. Options

**A. Do nothing; document and keep refusal (status quo).** Fail-closed, fully tested, no restore ever destroys data silently
(it refuses). Cost: if a vendor rewrite happens, the parent needs manual repair. Mitigation to add cheaply: a runbook
section describing how to diff the preserved file against `$BACKUP/<key>.before`/`.staged` and resume.

**B. Region ownership with three-way merge on restore.** Record only the owned regions (cf_sched_* sections, one cron line,
the sysupgrade block with the release marker) at install; preflight validates the owned regions are byte-identical to the
journaled `after`/tx forms and that the rest of the file parses; restore removes exactly the owned regions from the live
file and publishes the result by temp+rename. Fails closed if an owned region is edited, duplicated, split, or the structure
is ambiguous (unterminated section, two marker blocks). Preserves foreign edits. Cost: new journal schema and version,
new restore proof ("original minus our edits plus theirs"), per-crash-point recovery for each file, mtime semantics, legacy
journal upgrade path, rewrite of the tests listed in section 2, and a way to tell a uci re-serialisation of an owned section
from tampering. Estimated as a multi-PR series with its own PRP, not one reviewable PR.

**C. Narrow scope: relax only `sysupgrade.conf` and the crontab, leave the firewall strict.** The one-line files are easy to
region-match (exact line present once; everything else foreign). But the firewall is the file the audit cites first and the
one most plausibly rewritten by the vendor UI, so C removes the cheap risk and keeps the likely one. It also still needs the
restore redefinition in section 2 item 2 and the cron barrier change. Not recommended alone.

**D. Detect-and-adopt.** On drift, preflight does not refuse but records the new signature as a *vendor revision* and keeps
refusing restore until a parent runs an explicit `adopt-vendor-edit` that re-baselines `before` to the new bytes (loses
exact original, keeps the foreign edit), only if the owned regions are intact. Smaller than B (no region merge in restore,
only a validated re-baseline) but it weakens the exact-original guarantee for those files and still needs the region
check to be safe.

## 4. Recommendation

Do **A now**, and gate B on evidence. Concretely:

1. Add a runbook section (`docs/runbooks/`) for "drift at /etc/config/firewall|crontabs|sysupgrade": preserve, diff, decide.
   **Done:** [shared-file-drift.md](../runbooks/shared-file-drift.md).
2. Obtain live evidence under an approved read-only invocation: after a normal GL UI settings change on a router with the
   release installed, does `signature` of the three files change? Capture only the verdict and whether any owned region
   changed, not file contents (household identities stay private).
3. If the vendor does rewrite them, write a PRP and build D first (smallest step that restores usability without redefining
   restore), then B only if parents need uninstall to preserve foreign edits. Either must add, in the same PR as the
   behaviour: a fixture where a foreign line is added to each file then uninstall/resume/schedule change succeed and the
   foreign line survives; fixtures where an owned region is edited, duplicated or truncated and the run still refuses;
   crash-at-every-phase recovery with a foreign edit present; and a concurrent writer racing the rename (the existing
   open-file-writer tests in `test-install.py`).

Until then the current refusal is the safe behaviour: it can strand a parent in manual repair, but it cannot destroy a
vendor edit or restore a half-merged file.

**Router releases before #288.** The refusal is not harmless when a `cfctl` run that must rewrite the schedule sections meets it:
the transition guard is already attached, so every managed child stays cut off and Pause and Resume fail until the file is restored
([runbook](../runbooks/shared-file-drift.md#when-the-children-are-cut-off); fixture only, unverified on a router). That run
need not be a parent change. If the third party edited a `cf_sched_*` section, or extra time runs out for a child with a
schedule, the minute `cfctl expire` is enough. Otherwise schedule, focus, extra-time, device and child changes start it
([full list](../runbooks/shared-file-drift.md#what-starts-it)).

**Router releases with #288** (merged 2026-12-23; merging installs nothing). `cfctl` checks the shared files before it saves the
policy or attaches the guard. A change that needs a rewrite is refused with `shared_file_drift` and nothing changes. When extra time
ends during drift, the child is blocked again without cutting others off. The full cut-off remains for a few cases, such as an edit
to Couvre-feu's own sections ([list](../runbooks/shared-file-drift.md#releases-with-288); fixture only). This is still option A: the
refusal stays, and B, C and D are not built. How to tell the releases apart:
[which release is installed](../runbooks/shared-file-drift.md#which-release-is-installed).

## 5. Not done

No fixture was added: the only reproducible behaviour today is the designed refusal. Not run: the BusyBox helper suite and
the repo's full test run. This PR changes only docs, so the router release id is unchanged.
