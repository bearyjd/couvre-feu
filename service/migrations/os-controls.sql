-- Owner-maintained OS-control record per child device (ROADMAP item 13, PRP-006 5.5). Additive, no user_version change.
-- Created lazily by the first write (osControls.enabled), never at open, so flag off leaves main's exact tables.
-- Enums, flags and a time only: no address, label, hostname or domain. One row per device.
CREATE TABLE IF NOT EXISTS device_os_controls (
    device_id TEXT PRIMARY KEY,
    platform TEXT NOT NULL,
    os_control TEXT NOT NULL,
    install_approval INTEGER NOT NULL,
    dns_locked INTEGER NOT NULL,
    checked_at INTEGER NOT NULL
) STRICT;
