# Live half of the online-minutes spike (item 8, step 1)

Status: **plan, not run.** Nothing here has been executed on a router. This is a plan to approve, not an approval: AGENTS.md requires the owner's approval for each exact live-router invocation, reads included. Approving one row approves only that row, with its stated number of reads.

Goal: compare the estimate with known use on one test device, with flow offload off and then on. The [offline comparison](../online-minutes-spike.md) used invented traffic; this one uses real counters and the same parser, store and estimator. Thresholds and the "accuracy: unmeasured" label do not change during the run, whatever it shows.

## Before any invocation

1. The current release is installed, uninstall/restoration has been tested, and [live scope acceptance](live-scope-service-verbs.md) has passed.
2. One authorized test device is enrolled with a fixed MAC. It is not a protected adult or management device. It is the **only** enrolled device: a raw reply lists every enrolled device, so another child's traffic would otherwise be captured.
3. No pause, schedule or allowance change is due during a run. Those can change counters or block the traffic being measured.
4. The owner has set the limits in the [pass/fail table](#passfail-table) **before** seeing any result.
5. The operator uses the admin key through the [SSH agent](operator-ssh-agent.md) and has a private directory outside the repository, not under `/tmp`.

Set these locally. Real values stay private and never go in this file, a PR or an issue.

```sh
umask 077
CF_ROUTER='<ADMIN>@<ROUTER>'            # private
CF_DIR='<PRIVATE_EVIDENCE_DIR>'         # private, mode 0700
CF_MAC_FILE="$CF_DIR/test-mac"          # one line: the test device's MAC
cf_ssh() { timeout 20 ssh -n -o BatchMode=yes -o StrictHostKeyChecking=yes -o ForwardAgent=no -o ConnectTimeout=5 "$CF_ROUTER" "$1"; }
```

## Step 1: read-only checks

Run one row at a time. Stop at the first surprise and do not retry.

| # | Exact command | Expected | Changes the router? |
|---|---|---|---|
| 1 | `cf_ssh '/usr/sbin/cfctl status --json'` | ok, no drift, no errors | no |
| 2 | `time cf_ssh '/usr/sbin/cfctl activity --json'` | one JSON line, `errors` empty, one device, under 15 s | no |
| 3 | `cf_ssh 'uci -q changes firewall'` | no output | no |
| 4 | `cf_ssh 'uci -q show firewall.@defaults[0]'` | the defaults section; record whether `flow_offloading` and `flow_offloading_hw` are absent, `0` or `1` | no |
| 5 | `cf_ssh 'iptables -w 5 -t filter -S FORWARD'` | record privately whether a `FLOWOFFLOAD` rule appears. **Its absence does not prove acceleration is off** | no |
| 6 | `cf_ssh 'ip -6 route show dev br-lan'` | shows whether the LAN has global IPv6; if not, case L5 is not applicable | no |

Do not continue if row 2 lists `accounting_hook_missing`, `accounting_unavailable` or any other error. The store drops such replies.

## Step 2: one capture

Each case is one approved invocation of this loop: **at most 85 reads, one every 30 s, about 42 minutes**. It stops by itself after three failed reads in a row. It changes nothing on the router.

```sh
cf_capture() {
    cf_out="$CF_DIR/$1.capture"; [ ! -e "$cf_out" ] || { echo 'capture exists' >&2; return 1; }
    cf_reads=0; cf_failed=0
    while [ "$cf_reads" -lt 85 ] && [ "$cf_failed" -lt 3 ]; do
        cf_next=$(($(date +%s) + 30))
        if cf_reply=$(cf_ssh '/usr/sbin/cfctl activity --json'); then cf_failed=0; else cf_reply=; cf_failed=$((cf_failed + 1)); fi
        printf '%s %s\n' "$(date +%s)" "$cf_reply" >> "$cf_out"
        cf_reads=$((cf_reads + 1)); cf_now=$(date +%s)
        [ "$cf_now" -ge "$cf_next" ] || sleep "$((cf_next - cf_now))"
    done
    echo "$cf_reads reads, last $cf_failed failed"
}
cf_capture off-L1      # <offload state>-<case>
```

Start each case at least 45 minutes before 00:00 UTC, because the estimate is per UTC day. Use the capture computer's clock for all times: run `date +%s` when use starts and when it stops, and write both down.

| Case | What the tester does in the 40-minute window |
|---|---|
| L1 idle | Leaves the device connected, screen locked, for the whole window |
| L2 video | 10 minutes idle, 20 minutes of streamed video, 10 minutes idle |
| L3 light use | 10 minutes idle, 20 minutes of text chat or reading, 10 minutes idle |
| L4 short bursts | Loads one new page, then locks the device, every 5 minutes |
| L5 IPv6 only | As L2, on a site reached only over IPv6; only if row 6 showed global IPv6 |

Missed reads need no router call: delete some lines from a **copy** of a capture and replay it. Counter resets stay offline-only, because causing one means changing router state.

## Step 3: compare

This is local and contacts nothing. The window and the use times are Unix seconds. The window must start and end on a whole minute, begin after the first read and end before the last.

```sh
node service/tests/activity-spike.ts --replay "$CF_DIR/off-L2.capture" "$CF_MAC_FILE" <WINDOW_START> <WINDOW_END> <USE_START> <USE_END>
```

Add one `<USE_START> <USE_END>` pair per burst for L4, and none for L1. The output holds only minutes, counts and flags: no MAC, address or name. A run counts only if `readsWithErrors` is 0 and `unknown` is at most 2; otherwise mark it "not valid", not "pass" or "fail".

## Step 4: the other offload state

Run L1 to L5 first in the state found in row 4. Then make **one** change, run them again, and restore.

This is a change to the household router and needs its own approval, separate from every read above:

- **Uninstall refuses from row 10 until row 13 has put the file back.** The installer journals `/etc/config/firewall` by its exact bytes, mode and owner. Any other content stops the uninstaller with `drift at /etc/config/firewall`, before it removes anything. So during this phase uninstall is not a way out: the way out is row 13, then row 14, and only then uninstall.
- **Schedule changes refuse too.** They rewrite the same file behind the same check. What happens then depends on the installed router release, so find out first ([which release is installed](shared-file-drift.md#which-release-is-installed)):
  - **Before #288:** the apply stops partway with an error (`native_journal_failed`) and, in the fixture, leaves **every managed child cut off** with Pause and Resume failing. More than schedule edits does this: device, focus and extra-time changes do, and so does extra time running out by itself ([what starts it](shared-file-drift.md#what-starts-it)).
  - **With #288:** the change is refused with `shared_file_drift`, nothing is saved and nobody is cut off. If extra time runs out, that child is blocked again, but other changes are then refused, and a restart or the clock set back can still cut every managed child off ([details](shared-file-drift.md#releases-with-288)).
- **For every release:** before row 10 no child may have extra time running. Agree with every parent beforehand: until row 14 passes, no change at all except a plain Pause or Resume of a child without extra time. `cfctl status` does not check the whole file, so "ok, no drift" does not mean that uninstall would work.
- Setting the option back with `uci` is not a restore. `uci commit` rewrites the whole file and can reorder or re-quote it, so the values can match while the bytes do not. Row 13 therefore puts back a byte-for-byte copy, and row 14 compares it with the installer's own record.
- Do not save anything in the router's own admin pages and do not upgrade the firmware during this phase. Row 13 would discard a setting saved there, and an upgrade could remove the copy.
- It affects every device in the house, not only the test device.
- With offload on, connections already open can escape a pause or schedule until the router's next minute job ([enforcement contract](../enforcement-contract.md)); how this behaves live is unproven. Do not rely on enforcement during this phase.
- It reloads the firewall. On this firmware a reload also copies Couvre-feu's DNS chains into the IPv6 table ([details](router-admission-facts.md#ipv6-copy-of-the-dns-chains-glinet-profile)). An installed release without the fix described there can then refuse to uninstall, so check which release is installed first.
- That the counters survive a reload is itself unverified ([pending check](../activity-counters.md#live-verification-pending)).
- The vendor's own acceleration may not follow these settings. If so, both phases measure the same state; say so in the result.
- If row 4 showed offload **on**, this step turns acceleration off for the house. Get approval for that by name.

Commands A to D, used by the table below:

```sh
# A: the installer's record of the file, then the file as it is now (read-only)
cf_ssh 'cat /etc/couvrefeu/backup/etc_config_firewall.after && echo "$(sha256sum /etc/config/firewall | cut -d " " -f 1):$(stat -c %a:%u:%g /etc/config/firewall)"'
# B: keep an exact private copy on the router; refuses if one is already there
cf_ssh 'mkdir -m 700 /root/cf-spike && cp -p /etc/config/firewall /root/cf-spike/firewall && cmp /root/cf-spike/firewall /etc/config/firewall'
# C: the change; refuses if the file no longer matches the copy
cf_ssh 'cmp /root/cf-spike/firewall /etc/config/firewall && uci set firewall.@defaults[0].flow_offloading=<0 or 1> && uci commit firewall && /etc/init.d/firewall reload'
# D: the restore; the copy stays until row 16
cf_ssh 'cp -p /root/cf-spike/firewall /root/cf-spike/restore && cmp /root/cf-spike/firewall /root/cf-spike/restore && mv -f /root/cf-spike/restore /etc/config/firewall && /etc/init.d/firewall reload'
```

| # | Exact command | Expected | Changes the router? |
|---|---|---|---|
| 7 | A | two **identical** lines; keep them privately. If they differ, or the record is missing, uninstall may already refuse: stop, do not go on to row 9 | no |
| 8 | repeat row 3 | no output | no |
| 9 | B | exit 0, no output | writes only the private copy |
| 10 | C | exit 0 | **yes** |
| 11 | wait two minutes, then repeat rows 1 and 2, one approval each | ok, no drift, `errors` empty, `offload` shows the new state | no |
| 12 | reconnect the test device to Wi-Fi, then repeat step 2 for each case (`cf_capture on-L1`, and so on) | as step 2 | no |
| 13 | D | exit 0 | **yes** |
| 14 | A | the same two identical lines as in row 7 | no |
| 15 | repeat rows 1, 2, 3 and 4, one approval each | row 4 is identical to the first time | no |
| 16 | only after rows 14 and 15 pass: `cf_ssh 'rm /root/cf-spike/firewall && rmdir /root/cf-spike'` | exit 0 | removes only the private copy |

Approve rows 10, 13 and 14 together, so a restore never waits for approval. If row 11 shows drift or errors, go straight to rows 13 and 14, then stop. If `flow_offloading_hw` was `1`, leave it alone and record it: `cfctl` reports `on` while either option is on, so the "off" phase is then not available without a separate decision.

**The phase is finished only when row 14 passes.** Matching captures and matching `uci` values are not enough. If row 14 differs from row 7, uninstall and schedule changes still refuse, and [a change can still cut every child off](shared-file-drift.md#leaving-the-drift-in-place): keep `/root/cf-spike`, do not edit the installer's journal, do not try to uninstall, and work out a repair that gets its own approval.

If row 10 or 13 is cut off or times out, its outcome is unknown. Run A and rows 1, 3 and 4 before anything else. Do not send row 10 again. Row 13 puts back the same bytes each time, so it may be repeated, with a new approval.

The refusals are how the current code behaves (`preflight` in `router/lib/install-common.sh`). That commands A to D work on this firmware has not been checked on a router.

## Pass/fail table

The limits are **proposals**. The owner confirms or replaces them before the first capture. "Record" means the case has no limit: the offline comparison already expects a large error, and the point is to learn its size.

| Case | Proposed limit | Owner's limit | Offload | Known | Estimated | Error | Missed | Counted without use | Unknown | `possiblyUndercounted` | Result |
|---|---|---|---|---|---|---|---|---|---|---|---|
| L1 idle | estimated at most 2 | | off | | | | | | | | |
| L2 video | error between -2 and +2 | | off | | | | | | | | |
| L3 light use | record | | off | | | | | | | | |
| L4 short bursts | record | | off | | | | | | | | |
| L5 IPv6 only | record | | off | | | | | | | | |
| L1 idle | estimated at most 2 | | on | | | | | | | | |
| L2 video | record; `possiblyUndercounted` must be true | | on | | | | | | | | |
| L3 light use | record; `possiblyUndercounted` must be true | | on | | | | | | | | |
| L4 short bursts | record; `possiblyUndercounted` must be true | | on | | | | | | | | |
| L5 IPv6 only | record; `possiblyUndercounted` must be true | | on | | | | | | | | |

Also record: release id, firmware version, the median time between reads, whether the offload state really changed, whether the counters survived the reload in row 10, and whether row 14 passed.

One run per case is a first look, not a distribution. Repeat a case before drawing a conclusion from it. A failed limit is a finding: it does not by itself justify a new threshold, and changing one is a separate reviewed PR.

## Afterwards

- If step 4 was started, check that row 14 passed and row 16 removed the copy from the router. The copy holds household device addresses.
- Publish only the table: minutes, counts and flags. No MAC, address, hostname, child's name or time of day.
- Captures hold the test device's MAC, address and byte counts over time. Delete them when the table is agreed: `rm -- "${CF_DIR:?}"/*.capture "${CF_MAC_FILE:?}"`.
- This run reads the router by hand every 30 s. The service has no such continuous reading today ([collection paths](../activity-service.md#collection-paths)), so a pass says the estimate can work, not that the live page has data.
