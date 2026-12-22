# Online-minutes estimate: offline comparison (item 8, step 1)

**This is synthetic. It is not a measurement of the real router.** The traffic is invented, and so is the router that counts it. The figures show how the estimation rules behave on traffic whose online minutes are known in advance. They do not show how accurate the estimate is in a house, so the product keeps its `accuracy: 'unmeasured'` label. The thresholds and the estimator are unchanged.

The live half has not been run. Its plan is the [live runbook](runbooks/live-online-minutes-spike.md).

## Method

`service/tests/activity-spike.ts` describes each case as a list of flows (start, duration, bytes per second, IPv4 or IPv6) and the times a child was using the device. For each case it:

1. turns the flows into cumulative counters and writes `cfctl activity --json` replies, one per read;
2. feeds the replies through the real parser (`parseRouterActivity`), the real store (`ActivityStore.ingest`) and the real daily estimator (`dailyEstimates`), with no copy of their rules;
3. compares the estimator's verdict on each minute with the known use.

A minute is "known online" when any use falls in it. The error is estimated minus known. It is also `counted without use - missed - unknown while in use`, so errors that cancel out stay visible. Reads land 7 s after the minute, because real reads would not line up with minutes. A second, always busy child is in every reply and must not affect the figures.

Invented parts, each an assumption to check live:

- The counters see IPv4 both ways and IPv6 outbound only, as [activity-counters.md](activity-counters.md#what-is-counted) describes the rules.
- With offload on, the counters see only the first second of each connection.
- The traffic rates are round numbers, not recordings of real apps.

## Results

<!-- results:begin (generated: node service/tests/activity-spike.ts --write) -->
Rules in force: a minute is online above 30000 bytes, covered from 30 s of valid intervals, and reads more than 90 s apart are a gap. Window: 120 minutes, one read every 30 s. All figures are minutes.

| Synthetic case | Known online | Estimated | Error | Missed | Counted without use | Unknown (of these, in use) | Shown to the parent as |
|---|---|---|---|---|---|---|---|
| Steady use: one hour of video | 60 | 62 | +2 (+3%) | 0 | 2 | 0 (0) | no warning |
| Steady light use: one hour of text chat, 24 kB per minute | 60 | 0 | -60 (-100%) | 60 | 0 | 0 (0) | no warning |
| Short bursts: 10 s of use every 5 minutes | 28 | 34 | +6 (+21%) | 0 | 6 | 0 (0) | no warning |
| Background only: idle phone chatter and small syncs | 0 | 0 | 0 | 0 | 0 | 0 (0) | no warning |
| Background only: chatter and a 10-minute app update | 0 | 12 | +12 | 0 | 12 | 0 (0) | no warning |
| Idle: no traffic | 0 | 0 | 0 | 0 | 0 | 0 (0) | no warning |
| Counter reset: once during an hour of video | 60 | 62 | +2 (+3%) | 0 | 2 | 0 (0) | no warning |
| Counter reset: before every read for 10 minutes of the hour | 60 | 52 | -8 (-13%) | 0 | 2 | 10 (10) | "at least" |
| Missed reads: every second read for 10 minutes of the hour | 60 | 62 | +2 (+3%) | 0 | 2 | 0 (0) | no warning |
| Missed reads: none for 10 minutes of the hour | 60 | 52 | -8 (-13%) | 0 | 2 | 10 (10) | "at least" |
| IPv4 light browsing, 96 kB per minute (control for the next case) | 60 | 60 | 0 (0%) | 0 | 0 | 0 (0) | no warning |
| IPv6 only: the same light browsing | 60 | 0 | -60 (-100%) | 60 | 0 | 0 (0) | no warning |
| IPv6 only: one hour of video | 60 | 60 | 0 (0%) | 0 | 0 | 0 (0) | no warning |
| Offload on: one hour of video in one connection | 60 | 1 | -59 (-98%) | 60 | 1 | 0 (0) | "possibly undercounted" |
| Offload on: the same video in a new connection every 10 s | 60 | 61 | +1 (+2%) | 0 | 1 | 0 (0) | "possibly undercounted" |
| Offload active but reported off: one hour of video in one connection | 60 | 1 | -59 (-98%) | 60 | 1 | 0 (0) | no warning |

Error in minutes by time between reads:

| Synthetic case | 15 s | 30 s | 60 s | 90 s |
|---|---|---|---|---|
| Steady use: one hour of video | +2 | +2 | +2 | +3 |
| Short bursts: 10 s of use every 5 minutes | +2 | +6 | -2 | +22 |
| Background only: idle phone chatter and small syncs | 0 | 0 | 0 | 0 |
| Background only: chatter and a 10-minute app update | +12 | +12 | +12 | +13 |
<!-- results:end -->

## What the cases show

- **Edges:** heavy use gains about a minute at each end. Bytes are spread evenly over the time between two reads, so some land in the minute before or after the use. Short bursts gain the most for their length, and the error changes with the time between reads.
- **Light use is missed:** use that stays under the byte threshold counts as offline, in a fully covered window and with no warning.
- **Downloads nobody watches count as online.** Small background traffic does not, at the rates used here.
- **Resets and missed reads:** one reset, or single missed reads at this spacing, lose nothing. A long outage or repeated resets become unknown minutes, and the figure is shown as "at least". Unknown minutes are not treated as offline.
- **IPv6:** inbound IPv6 is not counted. Video still counts through its outbound traffic; light browsing is missed with no warning.
- **Offload:** one long connection almost disappears, while many short ones still count. The parent sees "possibly undercounted" only if the router reports offload as `on` or `unknown`. Acceleration that the router does not report gives a wrong figure with no warning.

## What this does not cover

- Real packets, real apps, real reply times, or whether flow offload behaves as modelled.
- A child with several devices, where one unread device makes the minute unknown.
- The stored daily total (`rollupOnlineTime`) and the page, which have their own tests.
- Continuous reading in production. The automatic dispatcher refuses `activity` reads, so each one needs its own operator permit ([collection paths](activity-service.md#collection-paths)). Reads more than 90 s apart cover no minutes, so today the live service would mostly show unknown.

## Reproduce

```sh
node service/tests/activity-spike.ts           # print the tables
node service/tests/activity-spike.ts --write   # refresh this page
node --test service/tests/activity-spike.test.ts
```

The test fails if the tables above differ from what the current code produces, so a change to a threshold or rule has to update this page.
