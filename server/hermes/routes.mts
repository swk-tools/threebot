// /api/hermes/*: the browser's view of connected Hermes gateways. Mounted behind the gateway's login
// and same-origin checks like every other /api route. Tokens go in, never come back out.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { HermesAnswer } from "../../shared/hermes.mts";
import { createRouter, type SendFn } from "../routes/router.mts";
import { HermesInputError } from "./connections.mts";
import type { HermesManager } from "./manager.mts";

type Deps = {
  manager: HermesManager;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
};

const ID = "([A-Za-z0-9_.:-]{1,200})";

export function createHermesRoutes({ manager, send, readBody, requireJson }: Deps) {
  const router = createRouter();
  const body = async (req: IncomingMessage) => {
    requireJson(req);
    const value = await readBody(req, 256 * 1024);
    return value && typeof value === "object" ? value : {};
  };
  const input = async <T,>(res: ServerResponse, run: () => Promise<T>) => {
    try { return await run(); } catch (error) {
      if (error instanceof HermesInputError) { send(res, error.status, { error: error.message, code: error.code }); return undefined; }
      throw error;
    }
  };

  router.get("/api/hermes", ({ res }) => send(res, 200, manager.state()));
  router.get("/api/hermes/stream", ({ req, res }) => manager.handleStream(req, res));

  router.get("/api/hermes/connections", async ({ res }) => send(res, 200, { connections: await manager.list() }));
  router.post("/api/hermes/connections/test", async ({ req, res }) => {
    const result = await input(res, async () => manager.probeTarget(await body(req)));
    if (result) send(res, 200, result);
  });
  router.post("/api/hermes/connections", async ({ req, res }) => {
    const connection = await input(res, async () => manager.createConnection({ ...(await body(req)), source: "manual" }));
    if (connection) send(res, 201, { connection });
  });
  router.patch(new RegExp(`^/api/hermes/connections/${ID}$`), async ({ req, res, match }) => {
    const { source: _source, ...rest } = await body(req);
    const connection = await input(res, () => manager.updateConnection(match![1], rest));
    if (connection) send(res, 200, { connection });
  });
  router.delete(new RegExp(`^/api/hermes/connections/${ID}$`), async ({ res, match }) => {
    const removed = await manager.removeConnection(match![1]);
    send(res, removed ? 200 : 404, removed ? { ok: true } : { error: "No such Hermes connection." });
  });

  router.get("/api/hermes/discover", async ({ res }) => send(res, 200, { found: await manager.discover() }));
  router.post("/api/hermes/discover/add", async ({ req, res }) => {
    const { key } = await body(req);
    const connection = await input(res, () => manager.addDiscovered(key));
    if (connection) send(res, 201, { connection });
  });

  const bot = `^/api/hermes/bots/${ID}`;
  router.get(new RegExp(`${bot}/sessions$`), async ({ res, match }) => send(res, 200, { sessions: await manager.sessions(match![1]) }));
  router.get(new RegExp(`${bot}/sessions/${ID}$`), async ({ res, match }) => send(res, 200, { items: await manager.transcript(match![1], match![2]) }));
  router.post(new RegExp(`${bot}/sessions/${ID}/messages$`), async ({ req, res, match }) => {
    const { text } = await body(req);
    send(res, 200, await manager.send(match![1], match![2] === "new" ? null : match![2], text));
  });
  router.post(new RegExp(`${bot}/sessions/${ID}/interrupt$`), async ({ req, res, match }) => {
    await body(req);
    await manager.interrupt(match![1], match![2]);
    send(res, 200, { ok: true });
  });
  router.post(new RegExp(`${bot}/sessions/${ID}/requests/${ID}$`), async ({ req, res, match }) => {
    await manager.answer(match![1], match![2], match![3], (await body(req)) as HermesAnswer);
    send(res, 200, { ok: true });
  });
  router.post(new RegExp(`${bot}/sessions/${ID}/command$`), async ({ req, res, match }) => {
    const { command } = await body(req);
    send(res, 200, { ok: true, ...(await manager.command(match![1], match![2], command)) });
  });
  router.post(new RegExp(`${bot}/model$`), async ({ req, res, match }) => {
    const { model, sessionId } = await body(req);
    await manager.setModel(match![1], typeof sessionId === "string" && sessionId ? sessionId : null, model);
    send(res, 200, { ok: true });
  });

  return { handle: router.handle };
}
