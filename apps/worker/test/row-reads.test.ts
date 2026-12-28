import { runInDurableObject } from "cloudflare:test";
import { env as runtimeEnv, exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PublicStatusPage } from "@tiny-uptime/contracts";
import type { Env } from "../src/runtime/env";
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

/** Runs `work` inside the object and adds up the rows its queries read. */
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
    await work(ws);
    spy.mockRestore();
    return cursors.reduce((n, c) => n + c.rowsRead, 0);
  });
}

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

const checksOf = (p: PublicStatusPage | null) => p!.groups[0]!.components[0]!.days.reduce((n, d) => n + d.checks, 0);

describe("rows read", () => {
  it("reads finished hours once, however many bars a crawler opens", async () => {
    const s = await seeded();
    const first = await rowsRead(s.id, (ws) => ws.publicPage(s.pageId, { days: 90 }));
    expect(first).toBeGreaterThan(SHOWN * DAYS * 24 * 0.9);

    const crawl = await rowsRead(s.id, (ws) => {
      for (let i = 0; i < 40; i++) {
        const bar = new Date(Date.now() - i * 24 * HOUR).toISOString().slice(0, 10);
        expect(checksOf(ws.publicPage(s.pageId, { days: 90, bar }))).toBe(DAYS * 24);
      }
    });
    expect(crawl / 40).toBeLessThan(100);
  });

  it("reads one row per finished day after a restart, with the same bars as before packing", async () => {
    const s = await seeded();
    const views = [{ days: 90 }, { days: 7 }, { days: 45, utc: true }] as const;
    const bars = (ws: Workspace) => views.map((v) => ws.publicPage(s.pageId, v)!.groups[0]!.components.map((c) => c.days));
    const before = await runInDurableObject(stub(s.id), (ws: Workspace) => bars(ws));
    await runInDurableObject(stub(s.id), async (ws: Workspace, state) => {
      state.storage.sql.exec("UPDATE monitor SET next_at = ?", Date.now() + HOUR);
      await ws.alarm();
    });

    /** A new instance over the same database, as after a restart. */
    const restarted = await runInDurableObject(stub(s.id), (ws: Workspace, state) => {
      const fresh = new (ws.constructor as new (ctx: DurableObjectState, env: Env) => Workspace)(state, env);
      const exec = state.storage.sql.exec.bind(state.storage.sql);
      const cursors: { rowsRead: number }[] = [];
      const spy = vi.spyOn(state.storage.sql, "exec").mockImplementation(((query: string, ...params: SqlStorageValue[]) => {
        const cursor = exec(query, ...params);
        cursors.push(cursor);
        return cursor;
      }) as typeof state.storage.sql.exec);
      const after = bars(fresh);
      spy.mockRestore();
      return { after, read: cursors.reduce((n, c) => n + c.rowsRead, 0) };
    });
    expect(restarted.after).toEqual(before);
    // A tenth of the 10,080 hourly rows is generous: finished days, today's hours and the page itself.
    expect(restarted.read).toBeLessThan((SHOWN * DAYS * 24) / 10);
  });

  it("answers a repeated view from memory for five minutes", async () => {
    const s = await seeded();
    await rowsRead(s.id, (ws) => ws.publicPage(s.pageId, { days: 7 }));
    expect(await rowsRead(s.id, (ws) => ws.publicPage(s.pageId, { days: 7 }))).toBe(0);
    const later = Date.now() + 5 * 60_000 + 1;
    vi.spyOn(Date, "now").mockReturnValue(later);
    expect(await rowsRead(s.id, (ws) => ws.publicPage(s.pageId, { days: 7 }))).toBeGreaterThan(0);
  });

  it("shows an outage and an edit at once, despite the kept page", async () => {
    const s = await seeded();
    const read = async () => (await exports.default.fetch(`${BASE}/api/public/${s.slug}`)).json<PublicStatusPage>();
    expect((await read()).overall).toBe("operational");
    failing = true;
    await runInDurableObject(stub(s.id), (ws: Workspace) => ws.alarm());
    expect((await read()).overall).toBe("major_outage");
    await call("POST", "/api/v1/incidents", s.key, { title: "Declared by hand", message: "Looking." });
    expect((await read()).activeIncidents.map((i) => i.title)).toContain("Declared by hand");
  });

  it("widens the kept range, moves past the hour, and forgets deleted monitors", async () => {
    const s = await seeded();
    await runInDurableObject(stub(s.id), async (ws: Workspace, state) => {
      expect(checksOf(ws.publicPage(s.pageId, { days: 1 }))).toBe(24);
      expect(checksOf(ws.publicPage(s.pageId, { days: 7 }))).toBe(7 * 24);
      expect(checksOf(ws.publicPage(s.pageId, { days: 90 }))).toBe(DAYS * 24);

      const next = Date.now() + HOUR;
      state.storage.sql.exec("UPDATE rollup SET checks = 5 WHERE hour = ?", Math.floor((next - HOUR) / HOUR) * HOUR);
      vi.spyOn(Date, "now").mockReturnValue(next);
      expect(checksOf(ws.publicPage(s.pageId, { days: 90 }))).toBe(DAYS * 24 + 4);
    });
    vi.restoreAllMocks();
    await exports.default.fetch(
      new Request(`${BASE}/api/v1/monitors/${s.ids[0]}`, { method: "DELETE", headers: { authorization: `Bearer ${s.key}` } }),
    );
    const page = await (await exports.default.fetch(`${BASE}/api/public/${s.slug}?days=90`)).json<PublicStatusPage>();
    expect(page.groups[0]!.components).toHaveLength(SHOWN - 1);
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

describe("crawlers", () => {
  it("are kept off the range, zone and bar links", async () => {
    const robots = await exports.default.fetch(`${BASE}/robots.txt`);
    expect(robots.status).toBe(200);
    expect(await robots.text()).toContain("User-agent: *\nDisallow: /*?\n");
    const s = await seeded();
    expect(await (await exports.default.fetch(`${BASE}/s/${s.slug}`)).text()).toContain('<meta name="robots" content="nofollow">');
  });
});
