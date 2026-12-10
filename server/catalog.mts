// Curated MCP connector & Bot template catalog client with 15-minute TTL, ETag conditional requests,
// strict schema/URL validation, and automatic offline fallback to the bundled snapshot.
import {
  assertSafeCatalogHttpsUrl,
  buildCatalogPrUrl,
  CATALOG_DEFAULT_URL,
  exportBotAsTemplate,
  getBundledCatalogFallback,
  parseCatalogIndex,
  type CatalogConnector,
  type CatalogIndex,
  type CatalogResponse,
  type CatalogTemplate,
  type ExportBotTemplateInput,
} from "../shared/catalog.mts";
import { redactArchiveText } from "./bot-archive.mts";

export const CATALOG_TTL_MS = 15 * 60 * 1000;
export const CATALOG_TIMEOUT_MS = 6_000;
export const CATALOG_MAX_BYTES = 2 * 1024 * 1024;

export type CatalogServiceOptions = {
  url?: string;
  ttlMs?: number;
  timeoutMs?: number;
  maxBytes?: number;
  fetchImpl?: typeof fetch;
  fallback?: unknown;
  now?: () => number;
};

export type CatalogConnectorFilter = {
  category?: string;
  trustTier?: string;
  query?: string;
  refresh?: boolean;
};

export type CatalogTemplateFilter = {
  category?: string;
  query?: string;
  refresh?: boolean;
};

export type CatalogExportResult = {
  filename: string;
  catalogPath: string;
  template: CatalogTemplate;
  json: string;
  prUrl: string;
  redacted: boolean;
};

type CacheState = {
  index: CatalogIndex;
  etag: string | null;
  fetchedAt: string;
  expiresAt: number;
};

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new Error(`Catalog payload exceeds ${maxBytes} bytes.`);
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) throw new Error(`Catalog payload exceeds ${maxBytes} bytes.`);
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Catalog payload exceeds ${maxBytes} bytes.`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString("utf8");
}

function matchesQuery(haystacks: readonly string[], rawQuery: string | undefined): boolean {
  const query = rawQuery?.trim().toLowerCase();
  if (!query) return true;
  return haystacks.some((text) => text.toLowerCase().includes(query));
}

function filterConnectors(connectors: readonly CatalogConnector[], filter: CatalogConnectorFilter): CatalogConnector[] {
  const category = filter.category?.trim();
  const trustTier = filter.trustTier?.trim();
  return connectors.filter((c) => {
    if (category && category !== "All" && c.category !== category) return false;
    if (trustTier && trustTier !== "all" && c.trustTier !== trustTier) return false;
    return matchesQuery([c.id, c.name, c.description, c.vendor, c.category, ...c.tags], filter.query);
  });
}

function filterTemplates(templates: readonly CatalogTemplate[], filter: CatalogTemplateFilter): CatalogTemplate[] {
  const category = filter.category?.trim();
  return templates.filter((t) => {
    if (category && category !== "All" && t.category !== category) return false;
    return matchesQuery(
      [t.id, t.name, t.tagline, t.category, t.author.name, ...(t.tags ?? []), ...t.recommendedConnectors, ...t.recommendedSkills],
      filter.query,
    );
  });
}

export function createCatalogService(options: CatalogServiceOptions = {}) {
  const url = assertSafeCatalogHttpsUrl(options.url ?? CATALOG_DEFAULT_URL, "catalog.url");
  const ttlMs = options.ttlMs ?? CATALOG_TTL_MS;
  const timeoutMs = options.timeoutMs ?? CATALOG_TIMEOUT_MS;
  const maxBytes = options.maxBytes ?? CATALOG_MAX_BYTES;
  const fetchImpl = options.fetchImpl ?? globalThis.fetch;
  const now = options.now ?? (() => Date.now());
  const bundledFallback = options.fallback !== undefined ? parseCatalogIndex(options.fallback) : getBundledCatalogFallback();

  let cache: CacheState | null = null;
  let inFlight: Promise<CatalogResponse> | null = null;

  function fallbackResponse(reason: string): CatalogResponse {
    if (cache) {
      return {
        index: cache.index,
        source: "cache",
        etag: cache.etag,
        fetchedAt: cache.fetchedAt,
        stale: true,
        fallbackReason: reason,
      };
    }
    return {
      index: bundledFallback,
      source: "fallback",
      etag: null,
      fetchedAt: null,
      stale: true,
      fallbackReason: reason,
    };
  }

  async function fetchRemote(): Promise<CatalogResponse> {
    if (typeof fetchImpl !== "function") {
      return fallbackResponse("Fetch API unavailable; serving bundled offline catalog.");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const headers: Record<string, string> = {
      accept: "application/json",
      "user-agent": "threebot-catalog-client",
    };
    if (cache?.etag) headers["if-none-match"] = cache.etag;

    try {
      const response = await fetchImpl(url, {
        method: "GET",
        headers,
        signal: controller.signal,
        redirect: "error",
      });

      if (response.status === 304 && cache) {
        const ts = now();
        cache = {
          ...cache,
          etag: response.headers.get("etag") ?? cache.etag,
          fetchedAt: new Date(ts).toISOString(),
          expiresAt: ts + ttlMs,
        };
        return {
          index: cache.index,
          source: "cache",
          etag: cache.etag,
          fetchedAt: cache.fetchedAt,
          stale: false,
        };
      }

      if (!response.ok) {
        return fallbackResponse(`Remote catalog returned HTTP ${response.status}.`);
      }

      const rawText = await readBoundedText(response, maxBytes);
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawText);
      } catch {
        return fallbackResponse("Remote catalog returned invalid JSON.");
      }

      let validated: CatalogIndex;
      try {
        validated = parseCatalogIndex(parsedJson);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return fallbackResponse(`Remote catalog failed schema validation: ${message}`);
      }

      const ts = now();
      const fetchedAt = new Date(ts).toISOString();
      const etag = response.headers.get("etag");
      cache = {
        index: validated,
        etag,
        fetchedAt,
        expiresAt: ts + ttlMs,
      };
      return {
        index: validated,
        source: "remote",
        etag,
        fetchedAt,
        stale: false,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return fallbackResponse(`Remote catalog unreachable: ${message}`);
    } finally {
      clearTimeout(timer);
    }
  }

  async function getCatalog(opts: { refresh?: boolean } = {}): Promise<CatalogResponse> {
    if (!opts.refresh && cache && now() < cache.expiresAt) {
      return {
        index: cache.index,
        source: "cache",
        etag: cache.etag,
        fetchedAt: cache.fetchedAt,
        stale: false,
      };
    }
    if (!inFlight) {
      inFlight = fetchRemote().finally(() => {
        inFlight = null;
      });
    }
    return inFlight;
  }

  async function getConnectors(filter: CatalogConnectorFilter = {}) {
    const result = await getCatalog({ refresh: filter.refresh });
    const connectors = filterConnectors(result.index.connectors, filter);
    return {
      connectors,
      categories: result.index.categories.connectors,
      counts: {
        total: connectors.length,
        official: connectors.filter((c) => c.trustTier === "official-http-oauth").length,
        community: connectors.filter((c) => c.trustTier === "community-stdio").length,
      },
      source: result.source,
      etag: result.etag,
      fetchedAt: result.fetchedAt,
      stale: result.stale,
      ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}),
    };
  }

  async function getTemplates(filter: CatalogTemplateFilter = {}) {
    const result = await getCatalog({ refresh: filter.refresh });
    const templates = filterTemplates(result.index.templates, filter);
    return {
      templates,
      categories: result.index.categories.templates,
      total: templates.length,
      source: result.source,
      etag: result.etag,
      fetchedAt: result.fetchedAt,
      stale: result.stale,
      ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}),
    };
  }

  function exportTemplate(input: ExportBotTemplateInput): CatalogExportResult {
    // Run server-side archive secret redaction in addition to shared redaction before validating & serializing.
    let extraRedacted = false;
    const scrub = (value?: string) => {
      if (typeof value !== "string") return value;
      const cleaned = redactArchiveText(value);
      if (cleaned.redacted) extraRedacted = true;
      return cleaned.text;
    };
    const scrubbedInput: ExportBotTemplateInput = {
      ...input,
      name: scrub(input.name) ?? "",
      tagline: scrub(input.tagline),
      label: scrub(input.label),
      does: scrub(input.does),
      doesNot: scrub(input.doesNot),
      style: scrub(input.style),
      instructions: scrub(input.instructions),
      starterPrompts: input.starterPrompts?.map((p) => scrub(p) ?? ""),
      routines: input.routines?.map((r) => ({
        ...r,
        title: scrub(r.title) ?? "",
        schedule: scrub(r.schedule) ?? "",
        prompt: scrub(r.prompt) ?? "",
        ...(r.gateScript !== undefined ? { gateScript: scrub(r.gateScript) } : {}),
      })),
    };
    const { template, redacted } = exportBotAsTemplate(scrubbedInput);
    const json = `${JSON.stringify(template, null, 2)}\n`;
    const prUrl = buildCatalogPrUrl(template);
    return {
      filename: `${template.id}.threebot.json`,
      catalogPath: `templates/${template.id}.json`,
      template,
      json,
      prUrl,
      redacted: redacted || extraRedacted,
    };
  }

  function resetCache() {
    cache = null;
  }

  return {
    getCatalog,
    getConnectors,
    getTemplates,
    exportTemplate,
    resetCache,
  };
}

export type CatalogService = ReturnType<typeof createCatalogService>;
