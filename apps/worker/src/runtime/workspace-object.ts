import { DurableObject } from "cloudflare:workers";
import { Result } from "better-result";
import type {
  AlertPolicy,
  ChannelInput,
  ChannelPatch,
  DeclareIncident,
  IncidentUpdateInput,
  MaintenanceInput,
  MonitorBulk,
  MonitorInput,
  MonitorPatch,
  ResolveIncident,
  StatusPageInput,
  PublicStatusPage,
  PublicView,
} from "@tiny-uptime/contracts";
import { toErrorData, workspace as ws, type Action, type AppError, type Principal } from "@tiny-uptime/core";
import { checker } from "../adapters/checks/checker";
import { DurableRegions } from "../adapters/checks/regions";
import { createNotifier } from "../adapters/notify/notifier";
import { SqliteChannels, SqliteDeliveries } from "../adapters/sqlite/workspace/channels";
import { SqliteHistory } from "../adapters/sqlite/workspace/history";
import { SqliteIncidents } from "../adapters/sqlite/workspace/incidents";
import { SqliteMaintenance } from "../adapters/sqlite/workspace/maintenance";
import { SqliteMonitors } from "../adapters/sqlite/workspace/monitors";
import { SqliteIncidentUpdates, SqliteStatusPages } from "../adapters/sqlite/workspace/status-pages";
import { MeteredSql, RowBudget } from "../adapters/sqlite/workspace/row-budget";
import { AlarmScheduler } from "../adapters/sqlite/workspace/scheduler";
import { SqliteApiKeys, SqliteWorkspaceInfo } from "../adapters/sqlite/workspace/workspace-info";
import { cryptoIds, systemClock } from "../adapters/system";
import type { Env } from "./env";
import { toWire, type Wire } from "./wire";

/** A working alarm fires within seconds; one retried after a failure, within about two minutes. */
const OVERDUE_MS = 3 * 60_000;

/**
 * One workspace: its own SQLite database and alarm. Every API method checks the caller first,
 * then runs one use case; the Worker turns the result into HTTP.
 */
export class Workspace extends DurableObject<Env> {
  private readonly d: ws.WorkspaceDeps;
  private readonly budget: RowBudget;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    const meter = new MeteredSql(ctx.storage.sql);
    const sql = meter.storage;
    this.budget = new RowBudget(sql, meter, Number(env.DAILY_ROWS_READ ?? 5_000_000));
    this.d = {
      clock: systemClock,
      ids: cryptoIds,
      info: new SqliteWorkspaceInfo(sql),
      monitors: new SqliteMonitors(sql),
      incidents: new SqliteIncidents(sql),
      incidentUpdates: new SqliteIncidentUpdates(sql),
      statusPages: new SqliteStatusPages(sql),
      maintenance: new SqliteMaintenance(sql),
      history: new SqliteHistory(sql),
      channels: new SqliteChannels(sql),
      deliveries: new SqliteDeliveries(sql),
      apiKeys: new SqliteApiKeys(sql),
      checker,
      regions: new DurableRegions(env.PROBE),
      notifier: createNotifier(env),
      scheduler: new AlarmScheduler(sql, ctx.storage),
    };
  }

  // ---- operator and public entry points ----

  init(id: string, name: string): void {
    ws.initWorkspace(this.d, id, name);
  }

  async issueApiKey(name: string): Promise<string> {
    return (await ws.createApiKey(this.d, name)).key;
  }

  async heartbeat(token: string): Promise<boolean> {
    const known = await ws.recordHeartbeat(this.d, token);
    if (known) this.budget.save();
    return known;
  }

  publicStatus() {
    return ws.publicStatus(this.d);
  }

  /**
   * A status page by id, or the workspace's legacy page of public monitors when id is null. Other
   * ranges and opened bars are refused once the day's reads run low, to keep the rest for checks.
   */
  publicPage(pageId: string | null, view: PublicView = {}): PublicStatusPage | null | "reserved" {
    if (!this.d.info.get()) return null;
    if (Object.keys(view).length > 0 && this.budget.reserved()) return "reserved";
    const page = pageId ? ws.publicStatusPage(this.d, pageId, view) : ws.legacyPublicPage(this.d, view);
    this.budget.save();
    return page;
  }

  publicBadge(pageId: string | null) {
    const badge = ws.publicBadge(this.d, pageId);
    if (badge) this.budget.save();
    return badge;
  }

  override async alarm(): Promise<void> {
    await ws.onAlarm(this.d);
    if (this.d.info.get()) this.budget.save();
  }

  /**
   * Called on a schedule, to start the checks again when their alarm is missing or long overdue. After
   * several failures in a row, as when a daily limit runs out, Cloudflare may take minutes to try an
   * alarm again, and its documentation does not promise that it will.
   */
  async wake(): Promise<void> {
    if (!this.d.info.get()) return;
    const alarm = await this.ctx.storage.getAlarm();
    if (alarm === null || alarm < Date.now() - OVERDUE_MS) await this.d.scheduler.sync();
  }

  // ---- API ----

  info(p: Principal) {
    return this.run(p, "read", () => Result.ok(this.d.info.get()!));
  }

  listMonitors(p: Principal, filter: { tag?: string } = {}) {
    return this.run(p, "read", () => Result.ok(ws.listMonitors(this.d, filter)));
  }

  getMonitor(p: Principal, id: string) {
    return this.run(p, "read", () => ws.getMonitor(this.d, id));
  }

  importMonitors(p: Principal, candidates: ws.ImportCandidate[], dryRun: boolean) {
    return this.run(p, "write", async () => {
      const rows = await ws.importMonitors(this.d, candidates, dryRun);
      const count = (status: string) => rows.filter((r) => r.status === status).length;
      return Result.ok({ dryRun, rows, created: count("created"), duplicates: count("duplicate"), invalid: count("invalid") });
    });
  }

  createMonitor(p: Principal, input: MonitorInput) {
    return this.run(p, "write", () => ws.createMonitor(this.d, input));
  }

  updateMonitor(p: Principal, id: string, patch: MonitorPatch) {
    return this.run(p, "write", () => ws.updateMonitor(this.d, id, patch));
  }

  deleteMonitor(p: Principal, id: string) {
    return this.run(p, "write", () => ws.deleteMonitor(this.d, id));
  }

  monitorsActivity(p: Principal) {
    return this.run(p, "read", () => Result.ok(ws.monitorsActivity(this.d)));
  }

  bulkMonitors(p: Principal, bulk: MonitorBulk) {
    return this.run(p, "write", async () => Result.ok(await ws.bulkMonitors(this.d, bulk)));
  }

  checkNow(p: Principal, id: string) {
    return this.run(p, "write", () => ws.checkNow(this.d, id));
  }

  monitorStats(p: Principal, id: string, hours: number) {
    return this.run(p, "read", () => ws.monitorStats(this.d, id, hours));
  }

  listIncidents(p: Principal, query: { limit?: number; monitorId?: string }) {
    return this.run(p, "read", () => Result.ok(ws.listIncidents(this.d, query)));
  }

  listIncidentUpdates(p: Principal, incidentId: string) {
    return this.run(p, "read", () => ws.listIncidentUpdates(this.d, incidentId));
  }

  postIncidentUpdate(p: Principal, incidentId: string, input: IncidentUpdateInput) {
    return this.run(p, "write", () => ws.postIncidentUpdate(this.d, incidentId, input, p));
  }

  listStatusPages(p: Principal) {
    return this.run(p, "read", () => Result.ok(ws.listStatusPages(this.d)));
  }

  getStatusPage(p: Principal, id: string) {
    return this.run(p, "read", () => ws.getStatusPage(this.d, id));
  }

  saveStatusPage(p: Principal, id: string, mode: "create" | "update", input: StatusPageInput) {
    return this.run(p, "write", () => ws.saveStatusPage(this.d, id, mode, input));
  }

  resetStatusPageHistory(p: Principal, id: string, reset: boolean) {
    return this.run(p, "write", () => ws.resetStatusPageHistory(this.d, id, reset));
  }

  deleteStatusPage(p: Principal, id: string) {
    return this.run(p, "write", () => ws.deleteStatusPage(this.d, id));
  }

  /** Whether the caller may change status pages, checked before claiming addresses in the directory. */
  canWrite(p: Principal) {
    return this.run(p, "write", () => Result.ok(true));
  }

  declareIncident(p: Principal, input: DeclareIncident) {
    return this.run(p, "write", () => ws.declareIncident(this.d, input, p));
  }

  resolveIncident(p: Principal, id: string, input: ResolveIncident) {
    return this.run(p, "write", () => ws.resolveIncident(this.d, id, input, p));
  }

  acknowledgeIncident(p: Principal, id: string) {
    return this.run(p, "write", () => ws.acknowledgeIncident(this.d, id, p));
  }

  listMaintenance(p: Principal) {
    return this.run(p, "read", () => Result.ok(ws.listMaintenance(this.d)));
  }

  createMaintenance(p: Principal, input: MaintenanceInput) {
    return this.run(p, "write", () => ws.createMaintenance(this.d, input));
  }

  updateMaintenance(p: Principal, id: string, input: MaintenanceInput) {
    return this.run(p, "write", () => ws.updateMaintenance(this.d, id, input));
  }

  deleteMaintenance(p: Principal, id: string) {
    return this.run(p, "write", () => ws.deleteMaintenance(this.d, id));
  }

  alertPolicy(p: Principal) {
    return this.run(p, "read", () => Result.ok(ws.getAlertPolicy(this.d)));
  }

  setAlertPolicy(p: Principal, policy: AlertPolicy) {
    return this.run(p, "write", () => ws.setAlertPolicy(this.d, policy));
  }

  listChannels(p: Principal) {
    return this.run(p, "read", () => Result.ok(ws.listChannels(this.d)));
  }

  createChannel(p: Principal, input: ChannelInput) {
    return this.run(p, "write", () => Result.ok(ws.createChannel(this.d, input)));
  }

  updateChannel(p: Principal, id: string, patch: ChannelPatch) {
    return this.run(p, "write", () => ws.updateChannel(this.d, id, patch));
  }

  deleteChannel(p: Principal, id: string) {
    return this.run(p, "write", () => ws.deleteChannel(this.d, id));
  }

  testChannel(p: Principal, id: string) {
    return this.run(p, "write", () => ws.testChannel(this.d, id));
  }

  listApiKeys(p: Principal) {
    return this.run(p, "manage-api-keys", () => Result.ok(ws.listApiKeys(this.d)));
  }

  createApiKey(p: Principal, name: string) {
    return this.run(p, "manage-api-keys", async () => Result.ok(await ws.createApiKey(this.d, name)));
  }

  deleteApiKey(p: Principal, id: string) {
    return this.run(p, "manage-api-keys", () => ws.deleteApiKey(this.d, id));
  }

  private async run<T>(
    principal: Principal,
    action: Action,
    useCase: () => Result<T, AppError> | Promise<Result<T, AppError>>,
  ): Promise<Wire<T>> {
    const allowed = ws.authorize(this.d, principal, action);
    if (allowed.isErr()) return { status: "error", error: toErrorData(allowed.error) };
    const wire = toWire(await useCase());
    this.budget.save();
    return wire;
  }
}
