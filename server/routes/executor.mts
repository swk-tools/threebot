// Executor (Labs) API routes: /api/executor, /api/executor/catalog, /api/executor/install,
// /api/executor/resolve-link, /api/executor/apps/:id[/(accounts|connections)], /api/executor/connections/:id.
import type { IncomingMessage, ServerResponse } from "node:http";
import { createExecutorClient } from "../executor-client.mts";
import { publicExecutorConfiguration, type ExecutorConfiguration } from "../executor-config.mts";
import type { SendFn } from "./router.mts";

const EXECUTOR_LAB_OFF = { error: "Executor is a Labs feature. Turn it on in Settings → Labs." };

export function createExecutorRoutes({
  executorConfig,
  executorLabOn,
  send,
  readBody,
}: {
  executorConfig: ExecutorConfiguration;
  executorLabOn: () => Promise<boolean>;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
}) {
  function executorClient(backend: string = executorConfig.active) {
    if (backend !== executorConfig.active) {
      throw Object.assign(new Error("This connection belongs to another Executor backend"), { status: 409 });
    }
    return createExecutorClient(executorConfig.profile);
  }

  async function executorStatus() {
    const out: ReturnType<typeof publicExecutorConfiguration> & { connections: unknown[]; error?: string } = {
      ...publicExecutorConfiguration(executorConfig),
      connections: [],
    };
    if (!out.configured) return out;
    if (!out.hasToken) return { ...out, error: "Executor needs a server access token." };
    try {
      out.connections = await executorClient().apps();
    } catch (error) {
      out.error = (error as Error).message;
    }
    return out;
  }

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const p = url.pathname;
    if (p !== "/api/executor" && !p.startsWith("/api/executor/")) return false;

    if (!(await executorLabOn())) {
      // The app's status read gets an answer it already shows as "not set up"; every other route is gone.
      if (p === "/api/executor" && req.method === "GET") {
        send(res, 200, {
          backend: executorConfig.active,
          configured: false,
          url: null,
          organization: null,
          hasToken: false,
          backupAvailable: false,
          connections: [],
          lab: false,
        });
      } else {
        send(res, 404, EXECUTOR_LAB_OFF);
      }
      return true;
    }

    if (p === "/api/executor" && req.method === "GET") {
      send(res, 200, await executorStatus());
      return true;
    }
    if (p === "/api/executor/catalog" && req.method === "GET") {
      send(res, 200, await executorClient().catalog(url.searchParams.get("search") ?? ""));
      return true;
    }
    if (p === "/api/executor/install" && req.method === "POST") {
      send(res, 200, await executorClient().install(await readBody(req)));
      return true;
    }
    if (p === "/api/executor/resolve-link" && req.method === "POST") {
      send(res, 200, await executorClient().resolveLink((await readBody(req)).url));
      return true;
    }
    const executorAppRoute = p.match(/^\/api\/executor\/apps\/([^/]+)(?:\/(accounts|connections))?$/);
    if (executorAppRoute) {
      let id: string;
      try {
        id = decodeURIComponent(executorAppRoute[1]);
      } catch {
        send(res, 400, { error: "Invalid app identifier" });
        return true;
      }
      const client = executorClient();
      if (!executorAppRoute[2] && req.method === "GET") {
        send(res, 200, { app: await client.app(id) });
        return true;
      }
      if (executorAppRoute[2] === "accounts" && req.method === "POST") {
        send(res, 200, await client.link(id, await readBody(req)));
        return true;
      }
      if (executorAppRoute[2] === "connections" && req.method === "POST") {
        send(res, 200, await client.connect(id, await readBody(req)));
        return true;
      }
    }
    const executorConnectionRoute = p.match(/^\/api\/executor\/connections\/([^/]+)$/);
    if (executorConnectionRoute && req.method === "GET") {
      let id: string;
      try {
        id = decodeURIComponent(executorConnectionRoute[1]);
      } catch {
        send(res, 400, { error: "Invalid connection identifier" });
        return true;
      }
      send(res, 200, await executorClient(url.searchParams.get("backend") ?? executorConfig.active).connection(id));
      return true;
    }
    return false;
  }

  return { handle, executorStatus, executorClient };
}
