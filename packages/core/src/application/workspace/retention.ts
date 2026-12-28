import type { WorkspaceDeps } from "./deps";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
/** History and resolved incidents are kept this long. */
export const RETENTION_MS = 400 * DAY;

/** Once a day, an hour after midnight UTC, packs the days that ended and drops history older than the retention window. */
export function cleanup(d: WorkspaceDeps): void {
  const now = d.clock.now();
  if (dayOf(now) <= dayOf(d.info.lastCleanupAt())) return;
  const cutoff = now - RETENTION_MS;
  d.history.purgeBefore(cutoff);
  d.history.packFinishedDays(
    d.monitors.list().map((m) => m.id),
    now,
  );
  d.incidents.purgeResolvedBefore(cutoff);
  d.info.setLastCleanupAt(now);
}

/** Days change at 01:00 UTC here, when the day before has all its checks. */
function dayOf(ms: number): number {
  return Math.floor((ms - HOUR) / DAY);
}
