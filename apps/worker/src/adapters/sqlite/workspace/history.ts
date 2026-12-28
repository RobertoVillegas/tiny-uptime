import type { HistoryRepository, HourlyPoint } from "@tiny-uptime/core";
import { first } from "../rows";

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

/** Hour of the month (UTC), checks, passes, latency sum and latency count. */
type PackedHour = [number, number, number, number, number];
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
  constructor(private readonly sql: SqlStorage) {}

  record(monitorId: string, at: number, sample: { ok: boolean; latencyMs: number | null }): void {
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
   * Long ranges come from the packed months, plus the rollup for the hours after them. Reading only
   * the rollup would cost 2,160 rows per monitor for 90 days. Nothing is kept in memory: the object
   * hibernates after about ten idle seconds, and memory goes with it.
   */
  hourlyFor(monitorIds: string[], since: number): HourlySum[] {
    return monitorIds.flatMap((id) => {
      const months = this.sql
        .exec<{ month: number; packed_to: number; hours: string }>(
          "SELECT month, packed_to, hours FROM rollup_packed WHERE monitor_id = ? AND month >= ? ORDER BY month",
          id,
          monthOf(since),
        )
        .toArray();
      const packed = months
        .flatMap(({ month, hours }) =>
          (JSON.parse(hours) as PackedHour[]).map(([hour, checks, ok, latencySum, latencyCount]) => ({
            monitorId: id,
            hour: month + hour * HOUR,
            checks,
            ok,
            latencySum,
            latencyCount,
          })),
        )
        .filter((p) => p.hour >= since);
      return [...packed, ...this.readRollup(id, Math.max(since, months.at(-1)?.packed_to ?? 0), Number.MAX_SAFE_INTEGER)];
    });
  }

  private readRollup(monitorId: string, from: number, to: number): HourlySum[] {
    if (from >= to) return [];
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

  /**
   * Adds each monitor's finished days to its months, picking up where the last packing ended. A day
   * waits an hour after its end, since a slow round of checks can still record into it.
   */
  packFinishedDays(monitorIds: string[], now: number): void {
    const today = Math.floor((now - HOUR) / DAY) * DAY;
    for (const id of monitorIds) {
      const last = first(
        this.sql.exec<{ month: number; packed_to: number; hours: string }>(
          "SELECT month, packed_to, hours FROM rollup_packed WHERE monitor_id = ? ORDER BY month DESC LIMIT 1",
          id,
        ),
      );
      const months = new Map<number, PackedHour[]>();
      for (const p of this.readRollup(id, last?.packed_to ?? 0, today)) {
        const month = monthOf(p.hour);
        const hours = months.get(month) ?? (month === last?.month ? (JSON.parse(last.hours) as PackedHour[]) : []);
        hours.push([(p.hour - month) / HOUR, p.checks, p.ok, p.latencySum, p.latencyCount]);
        months.set(month, hours);
      }
      for (const [month, hours] of months) {
        this.sql.exec(
          "INSERT OR REPLACE INTO rollup_packed (monitor_id, month, packed_to, hours) VALUES (?, ?, ?, ?)",
          id,
          month,
          Math.min(nextMonth(month), today),
          JSON.stringify(hours),
        );
      }
    }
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
    this.sql.exec("DELETE FROM rollup WHERE monitor_id = ?", monitorId);
    this.sql.exec("DELETE FROM rollup_daily WHERE monitor_id = ?", monitorId);
    this.sql.exec("DELETE FROM rollup_packed WHERE monitor_id = ?", monitorId);
  }

  /** Names the monitors so each table is searched by its key instead of scanned. */
  purgeBefore(cutoff: number): void {
    this.sql.exec("DELETE FROM rollup WHERE monitor_id IN (SELECT id FROM monitor) AND hour < ?", cutoff);
    this.sql.exec("DELETE FROM rollup_daily WHERE monitor_id IN (SELECT id FROM monitor) AND day < ?", cutoff);
    this.sql.exec("DELETE FROM rollup_packed WHERE monitor_id IN (SELECT id FROM monitor) AND packed_to <= ?", cutoff);
  }
}

/** The first instant of the UTC month containing `ms`. */
function monthOf(ms: number): number {
  const d = new Date(ms);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth());
}

function nextMonth(month: number): number {
  return monthOf(month + 31 * DAY);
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
