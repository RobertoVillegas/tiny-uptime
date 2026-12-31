import { runInDurableObject } from "cloudflare:test";
import { env as runtimeEnv, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PublicStatusPage, PublicView } from "@tiny-uptime/contracts";
import { MeteredSql, RowBudget } from "../src/adapters/sqlite/workspace/row-budget";
import type { Env } from "../src/runtime/env";
import worker from "../src/runtime/worker";
import type { Workspace } from "../src/runtime/workspace-object";

/** The free plan stops every check once 5,000,000 rows are read in a day, so reads are counted here. */
const env = runtimeEnv as unknown as Env;
const BASE = "https://tiny.test";
const HOUR = 3_600_000;
const DAYS = 60;
const MONITORS = 16;
const SHOWN = 7;
let failing = false;

beforeEach(() => {
  failing = false;
  vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("ok", { status: failing ? 500 : 200 }));
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function call(method: string, path: string, key: string, body?: unknown) {
  const res = await exports.default.fetch(
    new Request(`${BASE}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  return res.json<any>();
}

const stub = (id: string) => env.WORKSPACE.get(env.WORKSPACE.idFromName(id));

/**
 * Runs `work` on a new instance over the same database and adds up the rows its queries read. The real
 * object hibernates after about ten idle seconds, so nothing it kept in memory may be counted on.
 */
function rowsRead(id: string, work: (ws: Workspace) => unknown): Promise<number> {
  return runInDurableObject(stub(id), async (ws: Workspace, state) => {
    const { sql } = state.storage;
    const exec = sql.exec.bind(sql);
    const cursors: { rowsRead: number }[] = [];
    const spy = vi.spyOn(sql, "exec").mockImplementation(((query: string, ...params: SqlStorageValue[]) => {
      const cursor = exec(query, ...params);
      cursors.push(cursor);
      return cursor;
    }) as typeof sql.exec);
    await work(new (ws.constructor as new (ctx: DurableObjectState, env: Env) => Workspace)(state, env));
    spy.mockRestore();
    return cursors.reduce((n, c) => n + c.rowsRead, 0);
  });
}

const view = (ws: Workspace, pageId: string, v: PublicView = {}): PublicStatusPage => {
  const page = ws.publicPage(pageId, v);
  if (!page || page === "reserved") throw new Error(`no page: ${page}`);
  return page;
};

/** Runs the alarm with no check due, for the daily packing alone. */
const pack = (id: string) =>
  runInDurableObject(stub(id), async (ws: Workspace, state) => {
    state.storage.sql.exec("UPDATE monitor SET next_at = ?", Date.now() + HOUR);
    await ws.alarm();
  });

/** A workspace with two months of hourly history and a page showing some of its monitors. */
async function seeded() {
  const slug = `reads-${crypto.randomUUID().slice(0, 8)}`;
  const ws = await call("POST", "/api/admin/workspaces", "test-operator-token", { name: "Acme", slug: `ws-${slug}` });
  const ids: string[] = [];
  for (let i = 0; i < MONITORS; i++) {
    const m = await call("POST", "/api/v1/monitors", ws.apiKey, {
      type: "http",
      name: `M${i}`,
      url: `https://m${i}.test/`,
      failureThreshold: 1,
      paused: true,
    });
    ids.push(m.id);
  }
  const page = await call("POST", "/api/v1/status-pages", ws.apiKey, {
    title: "Reads",
    slug,
    historyDays: 1,
    components: ids.slice(0, SHOWN).map((monitorId) => ({ monitorId })),
  });
  await runInDurableObject(stub(ws.id), (_: Workspace, state) => {
    const now = Math.floor(Date.now() / HOUR) * HOUR;
    for (const id of ids) {
      state.storage.sql.exec(
        `WITH RECURSIVE h(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM h WHERE n < ${DAYS * 24 - 1})
         INSERT INTO rollup (monitor_id, hour, checks, ok, ms_sum, ms_count) SELECT ?, ? - n * ${HOUR}, 1, 1, 100, 1 FROM h`,
        id,
        now,
      );
    }
    state.storage.sql.exec("UPDATE monitor SET paused = 0, status = 'up', next_at = 1");
  });
  return { id: ws.id as string, key: ws.apiKey as string, pageId: page.id as string, slug, ids };
}

const get = (path: string) => exports.default.fetch(`${BASE}${path}`, { redirect: "manual" });
const checksOf = (p: PublicStatusPage) => p.groups[0]!.components[0]!.days.reduce((n, d) => n + d.checks, 0);
const barsOf = (p: PublicStatusPage) => p.groups[0]!.components.map((c) => c.days);

describe("rows read", () => {
  it("stays low for a crawler opening every bar, waking a hibernated object each time", async () => {
    const s = await seeded();
    await pack(s.id);
    const reads: number[] = [];
    for (let i = 0; i < 40; i++) {
      const bar = new Date(Date.now() - i * 24 * HOUR).toISOString().slice(0, 10);
      reads.push(await rowsRead(s.id, (ws) => expect(checksOf(view(ws, s.pageId, { days: 90, bar }))).toBe(DAYS * 24)));
    }
    // The hourly rows alone are 10,080; what is left is mostly the hours since midnight.
    expect(Math.max(...reads)).toBeLessThan(500);
  });

  it("draws the same bars once history is packed, day after day and across months", async () => {
    const s = await seeded();
    const views = [{ days: 90 }, { days: 7 }, { days: 45, utc: true }, { days: 1 }] as const;
    const all = () => runInDurableObject(stub(s.id), (ws: Workspace) => views.map((v) => barsOf(view(ws, s.pageId, v))));
    const start = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(start);
    const before = await all();
    await pack(s.id);
    expect(await all()).toEqual(before);

    for (let day = 1; day <= 35; day++) {
      const now = start + day * 24 * HOUR;
      clock.mockReturnValue(now);
      await runInDurableObject(stub(s.id), (_: Workspace, state) => {
        state.storage.sql.exec(
          "INSERT INTO rollup (monitor_id, hour, checks, ok, ms_sum, ms_count) VALUES (?, ?, 2, 1, 50, 1)",
          s.ids[0],
          Math.floor(now / HOUR) * HOUR - 3 * HOUR,
        );
      });
      await pack(s.id);
    }
    const packed = await all();
    await runInDurableObject(stub(s.id), (_: Workspace, state) => {
      const months = state.storage.sql
        .exec<{ n: number }>("SELECT count(*) AS n FROM rollup_packed WHERE monitor_id = ?", s.ids[0])
        .one().n;
      expect(months).toBeLessThanOrEqual(5);
      state.storage.sql.exec("DELETE FROM rollup_packed");
    });
    expect(packed).toEqual(await all());
  });

  it("keeps the rest of the day's rows for checks when they run low", async () => {
    const s = await seeded();
    const spend = (rows: number) =>
      runInDurableObject(stub(s.id), (_: Workspace, state) => {
        const today = Math.floor(Date.now() / (24 * HOUR));
        state.storage.sql.exec("INSERT OR REPLACE INTO meta (key, value) VALUES ('rows_read', ?)", `${today}:${rows}`);
      });
    const spent = () =>
      runInDurableObject(stub(s.id), (_: Workspace, state) =>
        Number(state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'rows_read'").one().value.split(":")[1]),
      );

    await spend(1000);
    expect((await get(`/s/${s.slug}?days=90`)).status).toBe(200);
    expect(await spent()).toBeGreaterThan(1000 + SHOWN * (DAYS - 1) * 24);

    await spend(4_000_000);
    const refused = await get(`/s/${s.slug}?days=90`);
    expect([refused.status, refused.headers.get("location")]).toEqual([302, `/s/${s.slug}`]);
    expect((await get(`/api/public/${s.slug}?days=90`)).status).toBe(503);
    expect((await get(`/s/${s.slug}`)).status).toBe(200);
    failing = true;
    await runInDurableObject(stub(s.id), (ws: Workspace) => ws.alarm());
    expect((await call("GET", "/api/v1/incidents", s.key)).length).toBe(MONITORS);

    // Another day starts from zero.
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 24 * HOUR);
    expect((await get(`/s/${s.slug}?days=90`)).status).toBe(200);
  });

  it("reuses a public page from Cloudflare's cache, whatever the query string looks like", async () => {
    const s = await seeded();
    const cached = async (query: string, seconds = "300") => {
      const res = await worker.fetch(new Request(`${BASE}/api/public/${s.slug}${query}`) as never, {
        ...env,
        PUBLIC_CACHE_SECONDS: seconds,
      });
      return res.json<PublicStatusPage>();
    };
    const first = await cached("?days=7");
    failing = true;
    await runInDurableObject(stub(s.id), (ws: Workspace) => ws.alarm());
    await vi.waitFor(async () => expect((await cached("?days=7")).updatedAt).toBe(first.updatedAt));
    expect((await cached("?x=1&days=7")).overall).toBe("operational");
    expect((await cached("?days=7&tz=utc")).overall).toBe("major_outage");
    expect((await cached("?days=7", "0")).overall).toBe("major_outage");
  });

  it("charts the monitors list without scanning the whole history", async () => {
    const s = await seeded();
    const read = await rowsRead(s.id, async (ws) => {
      const activity = await ws.monitorsActivity({ kind: "member", userId: "u", role: "owner" });
      if (activity.status !== "ok") throw new Error("refused");
      expect(Object.keys(activity.value.monitors)).toHaveLength(MONITORS);
      expect(activity.value.monitors[s.ids[0]!]).toHaveLength(24);
    });
    expect(read).toBeLessThan(MONITORS * 24 * 3);
  });

  it("keeps a round of checks cheap, daily cleanup included, and still drops expired history", async () => {
    const s = await seeded();
    const expired = Math.floor((Date.now() - 401 * 24 * HOUR) / HOUR) * HOUR;
    const count = () =>
      runInDurableObject(
        stub(s.id),
        (_: Workspace, state) => state.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM rollup WHERE hour <= ?", expired).one().n,
      );
    await runInDurableObject(stub(s.id), (_: Workspace, state) => {
      state.storage.sql.exec(
        "INSERT INTO rollup (monitor_id, hour, checks, ok, ms_sum, ms_count) VALUES (?, ?, 1, 1, 0, 0)",
        s.ids[0],
        expired,
      );
    });
    expect(await count()).toBe(1);
    const read = await rowsRead(s.id, (ws) => ws.alarm());
    // The first cleanup packs the whole history once; the next ones only the day that ended.
    expect(read).toBeGreaterThan(MONITORS * (DAYS - 2) * 24);
    const daily = await rowsRead(s.id, (ws) => {
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 25 * HOUR);
      return ws.alarm();
    });
    expect(daily).toBeLessThan(MONITORS * 100);
    expect(await count()).toBe(0);
  });
});

describe("the row counter", () => {
  it("adds up to the rows read while storing only a few of the counts", async () => {
    const s = await seeded();
    let seed = 7;
    vi.spyOn(Math, "random").mockImplementation(() => (seed = (seed * 16807) % 2147483647) / 2147483647);
    const calls = 3000;
    await runInDurableObject(stub(s.id), (_: Workspace, state) => {
      const meter = new MeteredSql(state.storage.sql);
      const budget = new RowBudget(meter.storage, meter, 5_000_000);
      const stored = () => {
        const row = state.storage.sql.exec<{ value: string }>("SELECT value FROM meta WHERE key = 'rows_read'").toArray()[0];
        return Number(row?.value.split(":")[1] ?? 0);
      };
      const before = stored();
      for (let i = 0; i < calls; i++) {
        meter.storage.exec("SELECT * FROM monitor").toArray();
        budget.save();
      }
      const counted = stored() - before;
      expect(counted / (calls * MONITORS)).toBeGreaterThan(0.75);
      expect(counted / (calls * MONITORS)).toBeLessThan(1.25);
      // Each stored count is 500 rows, so this is how many times it wrote.
      expect(counted / 500).toBeLessThan(calls / 10);
    });
  });
});

describe("a workspace that cannot read its database", () => {
  it("fails instead of passing for one that does not exist, so its alarm is retried", async () => {
    const s = await seeded();
    await runInDurableObject(stub(s.id), (ws: Workspace, state) => {
      vi.spyOn(state.storage.sql, "exec").mockImplementation(() => {
        throw new Error("Exceeded allowed rows read or written in Durable Objects free tier.");
      });
      const wakeUp = () => new (ws.constructor as new (ctx: DurableObjectState, env: Env) => Workspace)(state, env);
      expect(wakeUp).toThrow("Exceeded allowed rows");
      vi.restoreAllMocks();
      expect(wakeUp).not.toThrow();
    });
  });

  it("still answers nothing for a guessed id, without writing", async () => {
    const guessed = env.WORKSPACE.get(env.WORKSPACE.idFromName("aaaaaaaaaaaa"));
    await runInDurableObject(guessed, (ws: Workspace, state) => {
      expect(ws.publicPage(null)).toBeNull();
      expect(state.storage.sql.exec("SELECT name FROM sqlite_master WHERE name = 'meta'").toArray()).toEqual([]);
    });
  });
});

describe("incidents on a public page", () => {
  it("reads those in view, not the whole history", async () => {
    const s = await seeded();
    await pack(s.id);
    const day = 24 * HOUR;
    const today = Math.floor(Date.now() / day) * day;
    await runInDurableObject(stub(s.id), (_: Workspace, state) => {
      const insert = "INSERT INTO incident (id, monitor_id, started_at, resolved_at, cause) VALUES (?, ?, ?, ?, ?)";
      for (let i = 0; i < 150; i++)
        state.storage.sql.exec(insert, `old${i}`, s.ids[0], today - 50 * day + i, today - 50 * day + 1000 + i, "old");
      state.storage.sql.exec(insert, "long", s.ids[0], today - 40 * day, today - 10 * day, "long");
      state.storage.sql.exec(insert, "open", s.ids[1], today - 45 * day, null, "open");
    });
    const bare = await rowsRead(s.id, (ws) => {
      const page = view(ws, s.pageId);
      expect(page.activeIncidents.map((i) => i.id)).toEqual(["open"]);
      expect(page.pastIncidents.map((i) => i.id)).toEqual(["long"]);
    });
    expect(bare).toBeLessThan(300);
    // A bar in the middle of a long incident shows it, though it neither began nor ended that day.
    const bar = new Date(today - 20 * day).toISOString().slice(0, 10);
    await rowsRead(s.id, (ws) =>
      expect(view(ws, s.pageId, { days: 90, bar }).selected?.incidents.map((i) => i.id)).toEqual(["long", "open"]),
    );
  });
});

describe("an idle wake-up", () => {
  it("costs little, since it happens thousands of times a day", async () => {
    const s = await seeded();
    await pack(s.id);
    expect(await rowsRead(s.id, (ws) => ws.alarm())).toBeLessThan(MONITORS * 4);
  });
});

describe("after running out of a daily limit", () => {
  it("starts the checks again from the schedule, without calling lost pings an outage", async () => {
    const s = await seeded();
    const beat = await call("POST", "/api/v1/monitors", s.key, { type: "heartbeat", name: "Cron", intervalSec: 60 });
    await exports.default.fetch(beat.heartbeatUrl);
    const twoHoursAgo = Date.now() - 2 * HOUR;
    await runInDurableObject(stub(s.id), async (_: Workspace, state) => {
      state.storage.sql.exec("UPDATE monitor SET next_at = ?", twoHoursAgo);
      await state.storage.deleteAlarm();
    });

    await worker.scheduled({} as never, env);
    // The alarm fires for real here; running it by hand as well would race with it.
    await vi.waitFor(
      async () => {
        const next = await runInDurableObject(stub(s.id), (_: Workspace, state) => state.storage.getAlarm());
        expect(next).toBeGreaterThan(Date.now());
      },
      { timeout: 4000 },
    );
    const after = await call("GET", `/api/v1/monitors/${beat.id}`, s.key);
    expect(after.status).toBe("up");

    // Silence through a deadline it was awake for is still an outage.
    await runInDurableObject(stub(s.id), async (ws: Workspace, state) => {
      state.storage.sql.exec("UPDATE monitor SET next_at = ? WHERE id = ?", Date.now() - 1000, beat.id);
      await ws.alarm();
    });
    expect((await call("GET", `/api/v1/monitors/${beat.id}`, s.key)).status).toBe("down");
  });
});

/**
 * What production showed on 2026-12-28, once queries worked again: an alarm that had failed for hours
 * still read as set for the time it was due, which is also when the most overdue check was due.
 */
async function withOverdueAlarm(id: string, act: (ws: Workspace) => Promise<unknown>): Promise<number[]> {
  return runInDurableObject(stub(id), async (ws: Workspace, state) => {
    const due = Date.now() - 2 * HOUR;
    state.storage.sql.exec("UPDATE monitor SET next_at = ? WHERE type = 'http'", due);
    const set: number[] = [];
    vi.spyOn(state.storage, "getAlarm").mockResolvedValue(due);
    vi.spyOn(state.storage, "setAlarm").mockImplementation(async (at) => void set.push(Number(at)));
    await act(ws);
    vi.mocked(state.storage.getAlarm).mockRestore();
    vi.mocked(state.storage.setAlarm).mockRestore();
    return set;
  });
}

describe("an overdue alarm that kept failing", () => {
  it("is set again by the schedule", async () => {
    const s = await seeded();
    const before = Date.now();
    const set = await withOverdueAlarm(s.id, (ws) => ws.wake());
    expect(set).toHaveLength(1);
    expect(set[0]).toBeGreaterThanOrEqual(before);
  });

  it("is set again by the next heartbeat", async () => {
    const s = await seeded();
    const beat = await call("POST", "/api/v1/monitors", s.key, { type: "heartbeat", name: "Cron" });
    const token = new URL(beat.heartbeatUrl).pathname.split("/").at(-1)!;
    expect(await withOverdueAlarm(s.id, (ws) => ws.heartbeat(token))).toHaveLength(1);
  });

  it("leaves a working alarm alone", async () => {
    const s = await seeded();
    await runInDurableObject(stub(s.id), async (ws: Workspace, state) => {
      state.storage.sql.exec("UPDATE monitor SET next_at = ?", Date.now() + HOUR);
      await ws.alarm();
      const set = vi.spyOn(state.storage, "setAlarm");
      await ws.wake();
      expect(set).not.toHaveBeenCalled();
      set.mockRestore();
    });
  });
});

describe("crawlers", () => {
  it("are kept off the range, zone and bar links", async () => {
    const robots = await exports.default.fetch(`${BASE}/robots.txt`);
    expect(robots.status).toBe(200);
    expect(await robots.text()).toContain("User-agent: *\nDisallow: /*?\n");
    const s = await seeded();
    expect(await (await exports.default.fetch(`${BASE}/s/${s.slug}`)).text()).toContain('<meta name="robots" content="nofollow">');
  });
});
