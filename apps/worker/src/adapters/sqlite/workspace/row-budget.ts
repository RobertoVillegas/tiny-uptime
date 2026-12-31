import { first } from "../rows";

const DAY = 24 * 3_600_000;
/** Past this share of the day's rows, only checks and the plain status page may read. */
const RESERVE_FROM = 0.8;
/** Smaller counts are stored one time in so many, as this many rows. */
const STEP = 500;

/** The object's SQL, adding up the rows every query reads. */
export class MeteredSql {
  private pending = 0;
  private last: { rowsRead: number } | null = null;

  constructor(private readonly sql: SqlStorage) {}

  /** What the repositories use; `exec` is all they need. */
  get storage(): SqlStorage {
    const exec = <T extends Record<string, SqlStorageValue>>(query: string, ...params: SqlStorageValue[]) => {
      this.settle();
      const cursor = this.sql.exec<T>(query, ...params);
      this.last = cursor;
      return cursor;
    };
    return { exec } as SqlStorage;
  }

  /** Rows read since the last call. */
  take(): number {
    this.settle();
    const rows = this.pending;
    this.pending = 0;
    return rows;
  }

  /** A cursor's count is final once it was consumed, which is before the next query runs. */
  private settle(): void {
    this.pending += this.last?.rowsRead ?? 0;
    this.last = null;
  }
}

/**
 * Rows this workspace read today (UTC, as Cloudflare counts them). Past the free plan's limit every
 * query fails, checks included, so public pages give way before that.
 */
export class RowBudget {
  constructor(
    private readonly sql: SqlStorage,
    private readonly meter: MeteredSql,
    /** Rows a day; 0 for no limit. */
    private readonly limit: number,
  ) {}

  /**
   * Called after each call, since the object forgets its memory between them. An alarm reads a few
   * dozen rows, and storing that every time would spend thousands of the day's writes. So a small
   * count is stored as `STEP` rows with a chance of rows / STEP, which adds up to the same total.
   */
  save(): void {
    const read = this.meter.take();
    const rows = read >= STEP ? read : Math.random() * STEP < read ? STEP : 0;
    if (this.limit === 0 || rows === 0) return;
    const today = this.today();
    this.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('rows_read', ?)", `${today}:${this.used(today) + rows}`);
  }

  reserved(): boolean {
    return this.limit > 0 && this.used(this.today()) >= this.limit * RESERVE_FROM;
  }

  private used(today: number): number {
    const stored = first(this.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'rows_read'"))?.value ?? "";
    const [day, rows] = stored.split(":");
    return Number(day) === today ? Number(rows) : 0;
  }

  private today(): number {
    return Math.floor(Date.now() / DAY);
  }
}
