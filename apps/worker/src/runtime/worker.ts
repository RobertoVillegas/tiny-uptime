import { failWith } from "../adapters/http/respond";
import { Router } from "../adapters/http/router";
import { adminRoutes } from "../adapters/http/routes/admin";
import { apiKeyRoutes } from "../adapters/http/routes/api-keys";
import { accountRoutes } from "../adapters/http/routes/auth-account";
import { signInRoutes } from "../adapters/http/routes/auth-sign-in";
import { channelRoutes } from "../adapters/http/routes/channels";
import { incidentRoutes } from "../adapters/http/routes/incidents";
import { maintenanceRoutes } from "../adapters/http/routes/maintenance";
import { mcpRoutes } from "../adapters/http/routes/mcp";
import { monitorImportRoutes } from "../adapters/http/routes/monitor-import";
import { monitorRoutes } from "../adapters/http/routes/monitors";
import { oauthRoutes } from "../adapters/http/routes/oauth";
import { panelRoutes } from "../adapters/http/routes/panel";
import { publicRoutes } from "../adapters/http/routes/public";
import { statusPageRoutes } from "../adapters/http/routes/status-pages";
import type { Env } from "./env";

export { AuthStore } from "./auth-object";
export { Directory } from "./directory-object";
export { Probe } from "./probe-object";
export { Workspace } from "./workspace-object";

const router = new Router();
for (const register of [
  publicRoutes,
  panelRoutes,
  adminRoutes,
  monitorImportRoutes,
  monitorRoutes,
  incidentRoutes,
  maintenanceRoutes,
  statusPageRoutes,
  channelRoutes,
  apiKeyRoutes,
  mcpRoutes,
  oauthRoutes,
  signInRoutes,
  accountRoutes,
]) {
  register(router);
}

export default {
  async fetch(request, env): Promise<Response> {
    const url = new URL(request.url);
    const match = router.match(request, url);
    if ("status" in match) return failWith(match.status, "not_found", match.status === 405 ? "method not allowed" : "not found");
    return match.handler({ request, env, url, params: match.params });
  },
  /** Makes sure every workspace still has its alarm, in case it was lost. */
  async scheduled(_event, env): Promise<void> {
    const workspaces = await env.DIRECTORY.get(env.DIRECTORY.idFromName("directory")).list();
    const woken = await Promise.allSettled(workspaces.map((w) => env.WORKSPACE.get(env.WORKSPACE.idFromName(w.id)).wake()));
    for (const w of woken) if (w.status === "rejected") console.error("could not wake a workspace", w.reason);
  },
} satisfies ExportedHandler<Env>;
