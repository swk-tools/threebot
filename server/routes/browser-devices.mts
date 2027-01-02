// Paired-browser device routes (My Browser Phase 2a, behind Settings -> Labs):
// approve/list/revoke paired extension browsers, plus the device-authenticated /self lookup
// the embedded app uses for its activation check. All routes fail closed (404) while Labs is off.
// Creating, listing, or revoking a device requires a cookie session, never a device credential.
import type { IncomingMessage } from "node:http";
import { DEVICE_HEADER, type BrowserDevices } from "../browser-devices.mts";
import { createRouter, type SendFn } from "./router.mts";

const EXTENSION_ORIGIN_RE = /^chrome-extension:\/\/[a-p]{32}$/;
const NO_STORE = { "cache-control": "no-store" };

export function createBrowserDeviceRoutes({
  devices,
  labOn,
  hasCookieSession,
  send,
  readBody,
  requireJson,
}: {
  devices: BrowserDevices;
  labOn: () => Promise<boolean>;
  hasCookieSession: (req: IncomingMessage) => Promise<boolean>;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
}) {
  const router = createRouter();

  router.post("/api/browser-devices", async ({ req, res }) => {
    if (!(await hasCookieSession(req))) {
      return send(res, 401, { error: "login required" }, NO_STORE);
    }
    requireJson(req);
    const body = await readBody(req, 4096);
    const extensionOrigin = typeof body?.extensionOrigin === "string" ? body.extensionOrigin : "";
    if (!EXTENSION_ORIGIN_RE.test(extensionOrigin)) {
      return send(res, 400, { error: "extensionOrigin must be a chrome-extension:// origin" }, NO_STORE);
    }
    const label = typeof body?.label === "string" && body.label.trim() ? body.label.trim().slice(0, 80) : "Threebot Browser";
    const { device, credential } = await devices.issue({ label, extensionOrigin });
    return send(res, 200, { deviceId: device.id, label: device.label, extensionOrigin: device.extensionOrigin, credential }, NO_STORE);
  });

  router.get("/api/browser-devices", async ({ req, res }) => {
    if (!(await hasCookieSession(req))) {
      return send(res, 401, { error: "login required" }, NO_STORE);
    }
    return send(res, 200, { devices: devices.list() }, NO_STORE);
  });

  router.get("/api/browser-devices/self", async ({ req, res }) => {
    const { status, device } = devices.verifyHeader(req.headers[DEVICE_HEADER]);
    if (status !== "valid" || !device) {
      return send(res, 401, { error: "device authentication required" }, NO_STORE);
    }
    return send(res, 200, { deviceId: device.id, label: device.label, extensionOrigin: device.extensionOrigin }, NO_STORE);
  });

  router.delete(/^\/api\/browser-devices\/([0-9a-f]{16})$/, async ({ req, res, match }) => {
    if (!(await hasCookieSession(req))) {
      return send(res, 401, { error: "login required" }, NO_STORE);
    }
    const revoked = await devices.revoke(match![1]!);
    if (!revoked) return send(res, 404, { error: "device not found" }, NO_STORE);
    return send(res, 200, { ok: true }, NO_STORE);
  });

  return {
    async handle(req: IncomingMessage, res: import("node:http").ServerResponse, url: URL): Promise<boolean> {
      const p = url.pathname;
      if (p !== "/api/browser-devices" && !p.startsWith("/api/browser-devices/")) return false;
      if (!(await labOn())) {
        send(res, 404, { error: "not found" }, NO_STORE);
        return true;
      }
      return router.handle(req, res, url);
    },
  };
}
