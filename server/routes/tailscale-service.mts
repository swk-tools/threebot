// The shared failover URL: /api/access/tailscale/service turns this machine into a host of the
// Tailscale Service (`svc:threebot` unless a name is given) and back. Both answer what GET /api/access does.
import type { IncomingMessage } from "node:http";
import { createRouter, type SendFn } from "./router.mts";

export function createTailscaleServiceRoutes({ access, status, send, readBody, blocked = () => null, hasCookieSession }: {
  access: {
    enableTailscaleService: (serviceName?: string) => Promise<unknown>;
    disableTailscaleService: (serviceName?: string) => Promise<unknown>;
  };
  /** The gateway's full access status, as GET /api/access sends it. */
  status: () => Promise<unknown>;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  /** Why this gateway may not change remote access (a secondary profile), or null. */
  blocked?: () => string | null;
  /** Exposure changes require a cookie session, never a paired-browser device credential. */
  hasCookieSession?: (req: IncomingMessage) => Promise<boolean>;
}) {
  const router = createRouter();
  const PATH = "/api/access/tailscale/service";
  const named = (value: unknown) => (typeof value === "string" && value.trim() ? value.trim() : undefined);

  router.post(PATH, async ({ req, res }) => {
    if (hasCookieSession && !(await hasCookieSession(req))) return send(res, 401, { error: "login required" }, { "cache-control": "no-store" });
    const reason = blocked();
    if (reason) return send(res, 403, { error: reason });
    const body = await readBody(req, 1024);
    await access.enableTailscaleService(named(body?.serviceName));
    return send(res, 200, await status(), { "cache-control": "no-store" });
  });
  router.delete(PATH, async ({ req, res, url }) => {
    if (hasCookieSession && !(await hasCookieSession(req))) return send(res, 401, { error: "login required" }, { "cache-control": "no-store" });
    const reason = blocked();
    if (reason) return send(res, 403, { error: reason });
    await access.disableTailscaleService(named(url.searchParams.get("serviceName")));
    return send(res, 200, await status(), { "cache-control": "no-store" });
  });

  return { handle: router.handle };
}
