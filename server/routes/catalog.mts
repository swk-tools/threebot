// Curated Catalog HTTP routes:
// - GET  /api/catalog
// - GET  /api/catalog/connectors
// - GET  /api/catalog/templates
// - POST /api/catalog/export-template
// Ready for wiring into server/gateway.mts without touching gateway.mts here.
import type { IncomingMessage } from "node:http";
import type { ExportBotTemplateInput } from "../../shared/catalog.mts";
import type { CatalogService } from "../catalog.mts";
import { createRouter, type RouteContext, type SendFn } from "./router.mts";

const MAX_EXPORT_BODY_BYTES = 64 * 1024;

function isTruthyParam(value: string | null): boolean {
  return value === "1" || value === "true" || value === "yes";
}

export function createCatalogRoutes({ catalog, send, readBody, requireJson }: {
  catalog: CatalogService;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<unknown>;
  requireJson: (req: IncomingMessage) => void;
}) {
  const router = createRouter();

  const safe = (handler: (ctx: RouteContext) => Promise<unknown> | unknown) => async (ctx: RouteContext) => {
    try {
      return send(ctx.res, 200, await handler(ctx), { "cache-control": "no-store" });
    } catch (error) {
      const status = Number((error as { status?: number }).status) || 500;
      const message = status >= 500 ? "Catalog request failed." : String((error as Error).message || "Invalid catalog request.");
      return send(ctx.res, status, { error: message }, { "cache-control": "no-store" });
    }
  };

  router.get("/api/catalog", safe(({ url }) =>
    catalog.getCatalog({ refresh: isTruthyParam(url.searchParams.get("refresh")) })));

  router.get("/api/catalog/connectors", safe(({ url }) =>
    catalog.getConnectors({
      category: url.searchParams.get("category") ?? undefined,
      trustTier: url.searchParams.get("trustTier") ?? undefined,
      query: url.searchParams.get("q") ?? undefined,
      refresh: isTruthyParam(url.searchParams.get("refresh")),
    })));

  router.get("/api/catalog/templates", safe(({ url }) =>
    catalog.getTemplates({
      category: url.searchParams.get("category") ?? undefined,
      query: url.searchParams.get("q") ?? undefined,
      refresh: isTruthyParam(url.searchParams.get("refresh")),
    })));

  router.post("/api/catalog/export-template", safe(async ({ req }) => {
    requireJson(req);
    const body = await readBody(req, MAX_EXPORT_BODY_BYTES);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      throw Object.assign(new Error("Send the Bot template fields as a JSON object."), { status: 400 });
    }
    const payload = body as Partial<ExportBotTemplateInput>;
    if (typeof payload.name !== "string" || !payload.name.trim()) {
      throw Object.assign(new Error("A Bot name is required to export a template."), { status: 400 });
    }
    try {
      return catalog.exportTemplate(payload as ExportBotTemplateInput);
    } catch (error) {
      throw Object.assign(new Error(error instanceof Error ? error.message : "Invalid template payload."), { status: 400 });
    }
  }));

  return { handle: router.handle };
}
