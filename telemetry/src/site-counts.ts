// The threebot.dev visit counter at https://events.swk.tools (PRIVACY.md, "The threebot.dev website").
// POST /v1/count adds one to a daily {event, page, source} total, each a value from a fixed list. No identity,
// referrer, address or per-visit record is read or stored. web/public/welcome/img/count.js sends these.
import type { D1Database } from "./worker.ts";

export const COUNTS_HOST = "events.swk.tools";
const SITE = "https://threebot.dev";
const MAX_COUNT_BYTES = 160;

const ALLOWED: Record<string, ReadonlySet<unknown>> = {
  event: new Set(["view", "install_link", "install_copy", "download", "github"]),
  page: new Set(["home", "docs", "mobile", "phone", "routines", "digest", "hosting", "compare", "catalog", "roadmap", "other"]),
  source: new Set(["google", "bing", "other_search", "chatgpt", "perplexity", "claude", "gemini", "copilot", "other_ai", "github", "x", "reddit", "hn", "youtube", "linkedin", "other", "direct", "internal"]),
};

const reply = (status: number) => new Response(null, { status, headers: { "access-control-allow-origin": SITE, "cache-control": "no-store" } });

/** Answers every request to COUNTS_HOST. */
export async function countVisit(request: Request, db: D1Database | undefined): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === "/health" && request.method === "GET") return reply(204);
  if (url.pathname !== "/v1/count" || url.search || request.method !== "POST") return reply(404);
  const { headers } = request;
  if (headers.get("dnt") === "1" || headers.get("sec-gpc") === "1") return reply(204);
  if (headers.get("origin") !== SITE) return reply(403);
  if (headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "text/plain") return reply(415);
  if (!headers.has("content-length") || Number(headers.get("content-length")) > MAX_COUNT_BYTES) return reply(413);
  let body: Record<string, unknown> | null;
  try { body = await request.json() as Record<string, unknown> | null; } catch { return reply(400); }
  if (!body || Object.keys(body).length !== 3 || !Object.entries(ALLOWED).every(([key, values]) => values.has(body[key]))) return reply(400);
  if (!db) return reply(503);
  try {
    await db.prepare("INSERT INTO counts (day, event, page, source, n) VALUES (date('now'), ?, ?, ?, 1) ON CONFLICT (day, event, page, source) DO UPDATE SET n = n + 1")
      .bind(body.event, body.page, body.source).run();
    return reply(204);
  } catch { return reply(503); }
}
