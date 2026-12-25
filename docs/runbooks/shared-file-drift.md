# Drift at a shared file: preserve, compare, decide

For the refusal `couvre-feu: drift at /etc/config/firewall`, `/etc/sysupgrade.conf` or `/etc/crontabs/root`
(`...; preserved current file and backup; resolve explicitly`). Background and options:
[vendor-file-drift.md](../plans/vendor-file-drift.md).

Status: **written from the code and the router fixtures, never run on a router.** That a vendor tool rewrites these files after
install has not been observed.

**The behaviour depends on the installed router release.** PR #288 changed it. Merging #288 installed nothing. Find out which
release you have in [Which release is installed](#which-release-is-installed). Until you know, use the text for releases before
#288.

**Every command run on the router needs the owner's approval of that exact invocation, reads included**
([AGENTS.md](../../AGENTS.md), Security & Configuration). This page is not an approval. Stop at the first surprise.

**Check first whether the children are cut off.** The refusal can leave every managed child without internet, with Pause and
Resume failing, and this can start without any parent change. #288 makes this rarer but does not rule it out. See
[When the children are cut off](#when-the-children-are-cut-off).

Never delete, edit, rename or add anything in the journal. Never delete a lock. Never force past the refusal. The journal
holds the only exact copy of what the file was before install.

## Which release is installed

"Before #288" and "with #288" on this page mean the code on the router, not `main`. The release built from `main` at `21fc738`
([ROADMAP](../ROADMAP.md#live-proof)) is before #288.

This read-only command tells them apart. It needs its own approval:

```sh
grep -c cf_shared_drift_gate /usr/lib/couvrefeu/firewall.sh
```

| Output | Installed release | Read |
|---|---|---|
| `0` (`grep` also exits with 1) | Before #288 | Everything except [Releases with #288](#releases-with-288) and other text marked "with #288" |
| `1` or more | With #288 | [Releases with #288](#releases-with-288) first, then everything not marked "before #288" |
| An error, or no file | Unknown | Treat it as before #288, and get it reviewed |

The code `shared_file_drift` in a reply or in `cfctl status --json` also proves a release with #288. `native_journal_failed`
proves nothing: both kinds of release can report it.

## Releases with #288

`cfctl` now compares the three files before it saves a change or attaches the guard. It still never repairs, merges or accepts a
drifted file. "Fixture" below means `tests/test-shared-file-drift.py` (mocked kernel, no packets). "Code reading" means not tested.

**What happens while a file has drifted:**

| Situation | Result | Evidence |
|---|---|---|
| A change that must rewrite the `cf_sched_*` sections: schedule, device or child change, extra time starting or ending early | Refused with `shared_file_drift`. Nothing is saved, no guard, the installed rules stay in force | Fixture |
| Plain Pause or Resume that needs no rewrite | Works | Fixture |
| Pause of a child who has a schedule **and** running extra time, also as an emergency | **Refused. That child stays online until the extra time ends**, or until the file is restored and the Pause is sent again | Fixture (`cfctl pause`); that the parent app is refused the same way is code reading |
| Block all, when one of the children has a schedule and running extra time | Refused as a whole, so no child is paused. Until that extra time ends, pause the other children one at a time | Reproduced in the fixture (`BlockAllTests` in `tests/test-shared-file-drift.py`) |
| Extra time runs out for a child who has a schedule | That child is blocked again and nobody else is cut off. `cfctl expire` and `cfctl status --json` report `shared_file_drift`. This page calls it a **held expiry** | Fixture |

A refused change leaves no trace in `cfctl status --json`: `ok` can stay true. In the parent app the change shows as failed. Since #292
it says that a settings file on the router was changed outside Couvre-feu and refers to this page; older app versions show only the
general text "was not delivered".

**During a held expiry** the firewall file lacks the sections of the child whose extra time ended. Until the file is restored:

- The parent app refuses every new change, because the router status is not healthy (`router_runtime_unconfirmed`; code reading).
  The next points are about `cfctl` on the router.
- A change that still needs the missing sections is refused. That includes pausing **another** child (fixture).
- A timed pause that ends is not lifted, for any child (code reading).
- A change whose wanted sections equal the installed ones is applied, **even when it unblocks**: new extra time for the child whose
  time ended, if no other child's sections are missing, or removing all windows (fixture).

**The full cut-off can still happen.** The guard is attached, the run ends with `native_journal_failed`, and
[When the children are cut off](#when-the-children-are-cut-off) applies. The cases, all seen in the fixture:

- Couvre-feu's own `cf_sched_*` sections were edited. A parent change is refused without a guard, even a plain Pause, but the next
  minute job attaches it.
- The router restarts, so the kernel rules are gone, during a held expiry. A restart with nothing to rewrite rebuilds normally.
- The router's clock goes back to before the end of the extra time, during a held expiry.
- A file changes after the early check but before the write.
- A change was already accepted and then interrupted.

By code reading there are two more: extra time that ends while another change is running, and a missing or unreadable
`runtime/firewall.snapshot`.

**Recovery with #288:**

1. Preserve, compare and decide (sections 1 to 3), then put the file back.
2. Run `cfctl expire` under its own approval. It writes the missing sections and clears the error. Check it as in
   [After putting a file back](#after-putting-a-file-back).
3. Send the refused change again. It was never saved, so nothing finishes it for you. A change that the router had accepted before
   a cut-off is different: `cfctl expire` finishes that one.

## What the refusal means

`journal_preflight` and `preflight` in `router/lib/install-common.sh` accept each of the three files only if its signature
(sha256, mode, owner, group) equals the recorded `before` or `after`, or, for the firewall during a pending schedule write,
one of the two lines in `firewall.transaction`. Anything else refuses before the step changes a shared file. When this check
refuses a `cfctl` run, that does not mean nothing changed: the run has already altered the running firewall by then (below).
With #288 an earlier check usually refuses first, with `shared_file_drift`, and then nothing has changed.

By code reading, these run that check (all releases; with #288 a `cfctl` run reaches it only in the cases listed
[above](#releases-with-288)):

- `uninstall.sh`;
- `install.sh` resuming an existing install;
- any `cfctl` run that has to rewrite the firewall schedule sections (`cf_sched_*`), the minute `cfctl expire` included. The
  reply carries `native_journal_failed`. This happens even when the drifted file is the crontab or `sysupgrade.conf`. The
  minute job discards its output, so nobody sees a refusal it hits.

The check stops at the first file that differs, in the order firewall, `sysupgrade.conf`, crontab. Compare all three. It also
covers Couvre-feu's own installed files: a message that names any other path is not this case. Stop and get it reviewed.

## When the children are cut off

How it comes about depends on the release:

- **Before #288:** a `cfctl` run attaches the temporary transition guard before the shared files are checked (and a parent change
  is saved before that). The refusal leaves the guard in place.
- **With #288:** only the cases under "The full cut-off can still happen" in [Releases with #288](#releases-with-288). If
  `cfctl status --json` shows `shared_file_drift` and there is no jump to `cf2_a_g` or `cf2_b_g` (below), it is a held expiry, not
  a cut-off.

Once the guard is attached, all releases behave the same:

- The guard drops forwarded traffic to and from the devices of **every** managed child, not only the child whose rules were
  changing and not only paused ones. Protected devices are excluded.
- `cfctl pause`, `cfctl resume` and every other policy change fail with `firewall_transition_incomplete`. Resume does not give
  the internet back. Uninstall refuses because of the drift.
- The minute `cfctl expire` keeps failing with `native_journal_failed`.

How to recognise it:

- `cfctl status --json` shows `ok` false and `drift` true. The code in `errors` varies (`dispatcher_drift`, `rule_drift` and
  `set_drift` were seen in the fixture). `observed.paused` can be empty while the children are cut off.
- `native_metadata_drift` there means a `cf_sched_*` section was changed and the cut-off normally follows within a minute.
- `desiredRevision` is ahead of `confirmedRevision` only if a parent change started it. **If the minute job started it, the two
  are equal.** Equal revisions prove nothing.
- `iptables -S cf_fwd` or `ip6tables -S cf_fwd` still shows a jump to `cf2_a_g` or `cf2_b_g` a few minutes later. (During an
  ordinary change it is there briefly.)

### What starts it

**This list is for releases before #288.** With #288 the same events need a rewrite, but most are refused or held without a
cut-off: see [Releases with #288](#releases-with-288).

The refusal needs two things together: any of the three files differs, and a `cfctl` run finds that the `cf_sched_*` sections
must be written. They must be written when the file no longer holds the expected sections, or when the expected sections
change. There is one numbered section per schedule window **per device** of a child, and none for a child while that child's
extra time is active.

**Without any parent change** (the minute `cfctl expire` is enough, and so is the `cfctl apply-fw` of a firewall reload or a
restart):

- Something other than Couvre-feu changed, added, removed or renamed a `cf_sched_*` section or one of its options. The next
  minute job normally starts the cut-off; every Pause, Resume or other change does too.
- Extra time ends for a child who has a schedule, by itself or because the router's clock jumped past its end.
- Couvre-feu's own record of the last confirmed sections (`runtime/firewall.snapshot`) is missing or unreadable, a schedule
  exists, and the rules have to be rebuilt (for example after a restart).

**With a parent change**, also one made by another parent or by an approved request:

- a schedule window added, changed or removed, recurring focus windows included;
- a device added, removed, replaced or moved, when a child it leaves or joins has a schedule;
- a child with a schedule added, removed or given another id;
- extra time starting for a child who has a schedule: an approved request, a grant, Reward Time;
- extra time ending early for such a child. Pause, Block all and one-shot focus end extra time, so they count.

What does not start it by itself, by code reading: a change to other content of the file (until one of the above happens); a
schedule window opening or closing at its normal time; a scope change (`scope-add`, `scope-remove`: it writes only the scope
list, but the device assignment that follows is on the list above); Pause or Resume of a child without extra time, as long as
the sections are intact.

The list comes from `cf_schedule_specs`, `cf_native_config_verify` and `cf_native_apply` in `router/lib/firewall.sh` and may be
incomplete. **Before #288, treat anything not covered by the safe case in section 3 as something that cuts every child off.**
Other failures can leave the same guard attached with another error code; this page covers only the shared-file refusal.

Two cases look different. If a section lost its `couvrefeu_owner` marker, `cfctl` refuses earlier with
`foreign_schedule_collision`: Pause and Resume fail too, but no guard is attached. If a child who should be blocked has no known
address, the minute job can refuse earlier with `incomplete_transition_address_coverage`; the cut-off can then start later, when
the device returns.

Reproduced before #288 in the isolated router fixture (real installer and `cfctl`, mocked kernel, host BusyBox): a changed, removed or
extended `cf_sched_*` section followed only by `cfctl expire`; and, with a foreign line in the firewall file, extra time running
out, a pause during extra time, extra time starting, devices added, replaced and moved, and a child with a schedule added and
removed. A review run did the same for a removed device. A device change with a foreign line only in the crontab or only in
`sysupgrade.conf` did it as well. The effect on real packets is unverified.

### What to do now

All releases, once the guard is attached.

Each command below needs its own approval, as everywhere on this page. Until this is over, make no parent change: it fails and
does not help. Do not uninstall, reboot or reinstall to clear it.

1. Ask the owner for approval now, and say that every managed child is offline until it is resolved.
2. Do sections 1 and 2 (preserve, compare).
3. Go to the matching row of section 3. The only way out covered here is putting back the exact bytes Couvre-feu last wrote. In
   the fixture the next `cfctl expire` then finished the pending change and removed the guard, and Pause and Resume worked again.
4. If that does not end it, stop, keep everything and get it reviewed. Do not try something else.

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
minute `cfctl expire` keeps running; leave it.) Then, each as its own approved invocation:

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

Take the first row that matches. The rows apply to all releases. With #288, "cut off" in a row also covers a held expiry
(`shared_file_drift` in `cfctl status --json`): fewer children are affected, but the way out is the same.

| Finding | Action |
|---|---|
| A `firewall.transaction` exists, the signature of `<key>.staged` differs from `<key>.after`, or you cannot tell what changed | Stop. Keep the files and the journal. **Urgent:** get it reviewed now; the children are cut off or can be at any minute |
| Couvre-feu's part is changed, missing or duplicated | Stop. Keep the files and the journal. **Always urgent**, whether or not anyone made a change: a changed `cf_sched_*` section normally cuts every managed child off within about a minute. If its include is gone, blocks lost in a firewall reload wait for the next minute job; if its cron line is gone, the minute job no longer runs. Get the difference reviewed now. What to put to the reviewer is in [Couvre-feu's part changed](#couvre-feus-part-changed) |
| Only mode or owner differ | With approval, set exactly the recorded mode and owner (`chmod`, `chown`), then continue with [After putting a file back](#after-putting-a-file-back) |
| Only other content changed, and the children are cut off or `cfctl status --json` shows anything but `ok` true | Do not leave it: the children stay cut off and Pause and Resume stay broken. The only way out covered here is the next row. The preserved copy keeps the other content |
| Only other content changed, and the owner accepts setting it aside | With approval, `cp -p <journal>/<key>.staged <file>` (copy from the journal, never move). This discards the change now; the preserved copy is the record of it. Then continue with [After putting a file back](#after-putting-a-file-back) |
| Only other content changed, and the owner is not ready to lose it | Leave it only under every condition in [Leaving the drift in place](#leaving-the-drift-in-place). Otherwise use the row above |

### Leaving the drift in place

Uninstall does not work while the drift stays. Leave it only if **all** of these hold:

- the `cf_sched_*` sections are exactly as in `<key>.staged`;
- `cfctl status --json` shows `ok` true, `drift` false, no `errors`, `effectiveAllowances` empty, and no
  `until` in `desiredAllowances` that is still in the future. Running extra time ends by itself and can cut every child off;
- every parent has agreed to the rule below, and nobody uses the router's web interface: a vendor tool may write the file again.

**The rule: until the file is put back, the only change allowed is a plain Pause or Resume of one child who has no extra time.
Everything else is unsafe**, whether or not this page names it: schedules, focus, Reward Time, extra time, approving a request,
Block all, any device or child change, and anything you are unsure about. If one is needed, put the file back first.

- **Before #288** an unsafe change can cut off every managed child and break Pause and Resume.
- **With #288** it is normally refused with nothing changed. Keep the same rule and conditions: a held expiry blocks other changes,
  and a restart or the clock set back during it cuts every managed child off.

This is a short wait, not a stable state. `ok` true does not mean the drift is gone, because status does not compare the whole
file. If `ok` turns false, go to [When the children are cut off](#when-the-children-are-cut-off).

### Couvre-feu's part changed

For the reviewer, not a step to take alone. In the fixture, putting back `<key>.staged` as in the table and then running
`cfctl expire` ended the cut-off when only the file had changed. When the changed sections had also been loaded by a firewall
reload (a router settings page may do that), `cfctl expire` still failed, with `native_kernel_pending`, and the guard stayed.
There, one more firewall reload with the restored file, then `cfctl expire`, ended it. On the router that reload
(`/etc/init.d/firewall reload`) affects the whole household, was not tried, and needs its own approval.

### After putting a file back

1. Repeat step 2: the signature must equal `<key>.after`.
2. Run the step that refused, once, under its own approval. If it was a `cfctl` change or the minute job, run `cfctl expire`
   instead (the minute job may already have done it), then `cfctl status --json`: `ok` must be true, `errors` empty and
   `desiredRevision` equal to `confirmedRevision`. A change refused with `shared_file_drift` (with #288) was not saved: send it
   again after this. Before #288 the change was already saved and `cfctl expire` finishes it: do not send it again. If the check
   fails, stop: the children may still be cut off, so get it reviewed now. If
   it refuses with a lock or ownership message, follow the stale install lock recovery in
   [vendor platform admission](vendor-platform-admission.md); do not improvise.
3. For the crontab, whether the running cron daemon re-reads the table by itself is unverified on this router. A reload
   (`/etc/init.d/cron reload`) is its own approved invocation.
4. If the goal was uninstall, make the vendor setting again only after it has finished. Making it again while installed
   brings the drift back.

Record the verdict (which file, whether Couvre-feu's part changed, what triggered it if known), not the file contents. It
is the evidence [vendor-file-drift.md](../plans/vendor-file-drift.md) asks for before any code change.
