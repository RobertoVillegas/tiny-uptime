import type { HistoryRepository, HourlyPoint } from "@tiny-uptime/core";

const HOUR = 3_600_000;
type Row = {
  monitor_id: string;
  hour: number;
  checks: number;
  ok: number;
  ms_sum: number;
  ms_count: number;
  ms_min: number | null;
  ms_max: number | null;
};

const DAY = 24 * HOUR;

type HourlySum = ReturnType<HistoryRepository["hourlyFor"]>[number];

/**
 * Recent hours of every monitor. The rollup's key starts with the monitor, so filtering by hour alone
 * would scan the whole table; CROSS JOIN makes SQLite seek each monitor's recent hours instead.
 */
const PER_MONITOR = "FROM monitor m CROSS JOIN rollup r ON r.monitor_id = m.id AND r.hour >= ?";

/**
 * One row per monitor and hour, plus one per monitor and day for status pages' daily bars:
 * a check costs two upserts, and a page reads 90 rows per monitor instead of 2,160.
 */
export class SqliteHistory implements HistoryRepository {
  /** Each monitor's finished hours in [from, to), oldest first. */
  private readonly closed = new Map<string, { from: number; to: number; points: HourlySum[] }>();

  constructor(private readonly sql: SqlStorage) {}

  record(monitorId: string, at: number, sample: { ok: boolean; latencyMs: number | null }): void {
    // A slow round of checks can record into the hour that just ended.
    if (at < (this.closed.get(monitorId)?.to ?? 0)) this.closed.delete(monitorId);
    this.sql.exec(
      `INSERT INTO rollup (monitor_id, hour, checks, ok, ms_sum, ms_count, ms_min, ms_max) VALUES (?, ?, 1, ?, ?, ?, ?, ?)
       ON CONFLICT (monitor_id, hour) DO UPDATE SET checks = checks + 1, ok = ok + excluded.ok,
         ms_sum = ms_sum + excluded.ms_sum, ms_count = ms_count + excluded.ms_count,
         ms_min = min(coalesce(ms_min, excluded.ms_min), coalesce(excluded.ms_min, ms_min)),
         ms_max = max(coalesce(ms_max, excluded.ms_max), coalesce(excluded.ms_max, ms_max))`,
      monitorId,
      Math.floor(at / HOUR) * HOUR,
      sample.ok ? 1 : 0,
      sample.latencyMs ?? 0,
      sample.latencyMs === null ? 0 : 1,
      sample.latencyMs,
      sample.latencyMs,
    );
    this.sql.exec(
      `INSERT INTO rollup_daily (monitor_id, day, checks, ok) VALUES (?, ?, 1, ?)
       ON CONFLICT (monitor_id, day) DO UPDATE SET checks = checks + 1, ok = ok + excluded.ok`,
      monitorId,
      Math.floor(at / DAY) * DAY,
      sample.ok ? 1 : 0,
    );
  }

  daily(monitorIds: string[], since: number): { monitorId: string; day: number; checks: number; ok: number }[] {
    if (monitorIds.length === 0) return [];
    return this.sql
      .exec<{ monitor_id: string; day: number; checks: number; ok: number }>(
        `SELECT * FROM rollup_daily WHERE day >= ? AND monitor_id IN (${monitorIds.map(() => "?").join(", ")})`,
        since,
        ...monitorIds,
      )
      .toArray()
      .map((r) => ({ monitorId: r.monitor_id, day: r.day, checks: r.checks, ok: r.ok }));
  }

  /**
   * Hours that ended no longer change, so each is read once and kept in memory; later calls read
   * only the current hour. Without this, every view of a 90-day page would read 2,160 rows per monitor.
   */
  hourlyFor(monitorIds: string[], since: number): HourlySum[] {
    const open = Math.floor(Date.now() / HOUR) * HOUR;
    return monitorIds.flatMap((id) => [
      ...this.closedHours(id, since, open).filter((p) => p.hour >= since),
      ...this.readHours(id, Math.max(since, open), Number.MAX_SAFE_INTEGER),
    ]);
  }

  /** The hours in [since, open), reading only the ones not kept yet. */
  private closedHours(monitorId: string, since: number, open: number): HourlySum[] {
    if (since >= open) return [];
    const kept = this.closed.get(monitorId) ?? { from: since, to: since, points: [] };
    if (since < kept.from) {
      kept.points = [...this.readHours(monitorId, since, kept.from), ...kept.points];
      kept.from = since;
    }
    if (kept.to < open) {
      kept.points = [...kept.points, ...this.readHours(monitorId, kept.to, open)];
      kept.to = open;
    }
    this.closed.set(monitorId, kept);
    return kept.points;
  }

  private readHours(monitorId: string, from: number, to: number): HourlySum[] {
    return this.sql
      .exec<Pick<Row, "hour" | "checks" | "ok" | "ms_sum" | "ms_count">>(
        "SELECT hour, checks, ok, ms_sum, ms_count FROM rollup WHERE monitor_id = ? AND hour >= ? AND hour < ? ORDER BY hour",
        monitorId,
        from,
        to,
      )
      .toArray()
      .map((r) => ({ monitorId, hour: r.hour, checks: r.checks, ok: r.ok, latencySum: r.ms_sum, latencyCount: r.ms_count }));
  }

  hourly(monitorId: string, since: number): HourlyPoint[] {
    return this.sql
      .exec<Row>("SELECT * FROM rollup WHERE monitor_id = ? AND hour >= ? ORDER BY hour", monitorId, since)
      .toArray()
      .map(toPoint);
  }

  publicHourly(since: number): (HourlyPoint & { monitorId: string })[] {
    return this.sql
      .exec<Row>(`SELECT r.* ${PER_MONITOR} WHERE m.public = 1 ORDER BY r.hour`, since)
      .toArray()
      .map((row) => ({ ...toPoint(row), monitorId: row.monitor_id }));
  }

  allHourly(since: number): (HourlyPoint & { monitorId: string })[] {
    return this.sql
      .exec<Row>(`SELECT r.* ${PER_MONITOR} ORDER BY r.hour`, since)
      .toArray()
      .map((row) => ({ ...toPoint(row), monitorId: row.monitor_id }));
  }

  deleteForMonitor(monitorId: string): void {
    this.closed.delete(monitorId);
    this.sql.exec("DELETE FROM rollup WHERE monitor_id = ?", monitorId);
    this.sql.exec("DELETE FROM rollup_daily WHERE monitor_id = ?", monitorId);
  }

  /** Names the monitors so each table is searched by its key instead of scanned. */
  purgeBefore(cutoff: number): void {
    this.closed.clear();
    this.sql.exec("DELETE FROM rollup WHERE monitor_id IN (SELECT id FROM monitor) AND hour < ?", cutoff);
    this.sql.exec("DELETE FROM rollup_daily WHERE monitor_id IN (SELECT id FROM monitor) AND day < ?", cutoff);
  }
}

function toPoint(row: Row): HourlyPoint {
  return {
    hour: row.hour,
    checks: row.checks,
    ok: row.ok,
    latencySum: row.ms_sum,
    latencyCount: row.ms_count,
    latencyMin: row.ms_min,
    latencyMax: row.ms_max,
  };
}
