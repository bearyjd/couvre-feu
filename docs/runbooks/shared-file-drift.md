# Drift at a shared file: preserve, compare, decide

For the refusal `couvre-feu: drift at /etc/config/firewall`, `/etc/sysupgrade.conf` or `/etc/crontabs/root`
(`...; preserved current file and backup; resolve explicitly`). Background and options:
[vendor-file-drift.md](../plans/vendor-file-drift.md).

Status: **written from the code, never run on a router.** That a vendor tool rewrites these files after install has not been
observed.

**Every command run on the router needs the owner's approval of that exact invocation, reads included**
([AGENTS.md](../../AGENTS.md), Security & Configuration). This page is not an approval. Stop at the first surprise.

**If a `cfctl` change hit the refusal, act now: managed children may be cut off from the internet, and Pause and Resume no
longer work.** See [When a `cfctl` change hit it](#when-a-cfctl-change-hit-it).

Never delete, edit, rename or add anything in the journal. Never delete a lock. Never force past the refusal. The journal
holds the only exact copy of what the file was before install.

## What the refusal means

`journal_preflight` and `preflight` in `router/lib/install-common.sh` accept each of the three files only if its signature
(sha256, mode, owner, group) equals the recorded `before` or `after`, or, for the firewall during a pending schedule write,
one of the two lines in `firewall.transaction`. Anything else refuses before the step changes a shared file. That does not mean
nothing changed: a `cfctl` change has already altered the running firewall by then (below).

By code reading, these run that check:

- `uninstall.sh`;
- `install.sh` resuming an existing install;
- a `cfctl` change that has to rewrite the firewall schedule sections (the reply carries `native_journal_failed`). This
  happens even when the drifted file is the crontab or `sysupgrade.conf`.

The check stops at the first file that differs, in the order firewall, `sysupgrade.conf`, crontab. Compare all three.

## When a `cfctl` change hit it

The policy is saved and the temporary transition guard is attached before the shared file is checked, and the refusal
leaves both in place. Reproduced in the isolated router fixture (real installer and `cfctl`, mocked kernel), with a foreign
line in the firewall file and then in the crontab, on a sync that added a schedule. The effect on real packets is unverified.

- The guard drops forwarded traffic to and from the devices of **every** managed child, not only the child whose rules were
  changing and not only paused ones. Protected devices are excluded.
- `cfctl pause` and `cfctl resume` fail with `firewall_transition_incomplete`. Resume does not give the internet back.
- The minute `cfctl expire` keeps failing with `native_journal_failed`.
- `cfctl status --json` shows `drift` true and `desiredRevision` ahead of `confirmedRevision`. Its `observed.paused` can be
  empty while the children are cut off.

The drift alone does not start this: in the fixture Pause and Resume kept working after the file was changed. It starts at
the first `cfctl` change that has to rewrite the schedule sections: a schedule edit, or extra time starting or ending. By
code reading, pausing a child who has extra time ends that extra time and so is such a change.

Restoring the file (section 3) ended it in the fixture: the next `cfctl expire` confirmed the pending revision and removed
the guard, and Pause, Resume and uninstall then worked.

## Where things are

The journal is `/etc/couvrefeu/backup`, or `/etc/.couvrefeu-recovery` once an uninstall has moved it. `<key>` is
`etc_config_firewall`, `etc_sysupgrade.conf` or `etc_crontabs_root`.

| Journal file | Holds |
|---|---|
| `<key>.before`, `<key>.after` | Signature before install, and of what Couvre-feu last wrote (`absent` if there was no file) |
| `<key>.staged` | The bytes Couvre-feu last wrote |
| `<key>.original` | The pre-install file itself, renamed in by install |
| `<key>.copy` | A plain byte copy of the pre-install file, for manual comparison only |
| `firewall.transaction`, `firewall.pending` | Present only while a firewall write is unfinished |

## 1. Preserve

Make sure no install, uninstall or parent change is running, and that nobody is using the router's web interface. (The
minute `cfctl expire` keeps running; leave it.) Then, each
as its own approved invocation:

1. `cfctl status --json`, and keep the reply.
2. `sha256sum <file>` and `stat -c '%a %u %g %s %y' <file>` for each of the three files that exists.
3. `mkdir -m 700 /root/cf-drift-<date>`, then `cp -p <file> /root/cf-drift-<date>/` for each. Keep this directory outside
   the journal.
4. `ls -l <journal>`.

Copy the current files and the `.staged` and `.copy` files to private storage for comparison. They can contain household
identifiers: never put them in the repository, an issue or a pull request.

## 2. Compare

Off the router, for each file:

- current against `<key>.staged`: what changed since Couvre-feu wrote it;
- `<key>.copy` against `<key>.staged`: which part is Couvre-feu's (the `cf_sched_*` sections and the include in the
  firewall file, its one cron line, its block in `sysupgrade.conf`);
- current signature against `<key>.after` and `<key>.before`: identical bytes with a different mode or owner is also drift.

A `corrupt original backup` or `corrupt staged backup` message is not this case: the journal itself differs. Stop and keep
everything.

## 3. Decide

| Finding | Action |
|---|---|
| Couvre-feu's part is changed, missing or duplicated; a `firewall.transaction` exists; or you cannot tell | Stop. Keep the files and the journal. Get the difference reviewed before changing anything. If a `cfctl` change hit the refusal, the children stay cut off meanwhile: treat the review as urgent |
| Only mode or owner differ | With approval, set exactly the recorded mode and owner (`chmod`, `chown`), then continue below |
| Only other content changed, the owner is not ready to lose it, and `cfctl status --json` shows no unfinished change (`desiredRevision` equals `confirmedRevision`, no `apply_incomplete` or `rule_drift`) | Leave it, knowingly. Uninstall does not work, and the next schedule or extra-time change will cut off every managed child and break Pause and Resume as [above](#when-a-cfctl-change-hit-it). Make no such change while the drift stays. Extra time that is already running ends by itself and counts as such a change |
| Only other content changed, but a change is unfinished | Do not leave it: the children stay cut off and Pause and Resume stay broken. The only way out covered here is the next row. The preserved copy keeps the other content |
| Only other content changed, and the owner accepts setting it aside | With approval, `cp -p <journal>/<key>.staged <file>` (copy from the journal, never move). This discards the change now; the preserved copy is the record of it |

After putting a file back:

1. Repeat step 2: the signature must equal `<key>.after`.
2. Run the step that refused, once, under its own approval. If it was a `cfctl` change, run `cfctl expire` instead (the
   minute job may already have done it), then `cfctl status --json`: `ok` must be true and `desiredRevision` must equal
   `confirmedRevision`. If it refuses with a lock or ownership message, follow the
   stale install lock recovery in [vendor platform admission](vendor-platform-admission.md); do not improvise.
3. For the crontab, whether the running cron daemon re-reads the table by itself is unverified on this router. A reload
   (`/etc/init.d/cron reload`) is its own approved invocation.
4. If the goal was uninstall, make the vendor setting again only after it has finished. Making it again while installed
   brings the drift back.

Record the verdict (which file, whether Couvre-feu's part changed, what triggered it if known), not the file contents. It
is the evidence [vendor-file-drift.md](../plans/vendor-file-drift.md) asks for before any code change.
