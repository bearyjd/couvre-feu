-- Per-child daily online-time totals (ROADMAP item 8), kept 8 weeks. Additive, no user_version change: the previous binary ignores it.
-- Created lazily by the first rollup (quota.enabled), never at open, so flag off leaves main's exact tables.
-- One row per child and UTC day; minutes only. No address, device, hostname, domain or hour-level detail.
CREATE TABLE IF NOT EXISTS online_time_days (
    person_id TEXT NOT NULL,
    day TEXT NOT NULL,
    expected_minutes INTEGER NOT NULL,
    covered_minutes INTEGER NOT NULL,
    online_minutes INTEGER NOT NULL,
    undercounted INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY(person_id, day)
) STRICT;
