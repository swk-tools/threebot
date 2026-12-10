// Curated MCP Connector Store: Official Verified HTTP OAuth connectors vs Community Command (stdio) connectors.
// Security invariant: clicking a stdio connector ALWAYS opens an explicit Command / Args / Env Security Review Modal
// before saving — it never auto-runs or saves blindly.
import { useCallback, useEffect, useMemo, useState } from "react";
import clsx from "clsx";
import {
  Check,
  ExternalLink,
  Globe,
  Lock,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldCheck,
  SquareTerminal,
  WifiOff,
} from "lucide-react";
import { McpServerIcon } from "./McpServerIcon";
import { Modal, Pill, Spinner } from "./ui";
import { mcpApi, type McpServerInput, type McpValueInput } from "../lib/mcp";
import {
  connectorToMcpInput,
  fetchCatalog,
  isSafeStdioArg,
  offlineCatalogResponse,
  type CatalogConnector,
  type CatalogResponse,
  type CatalogStdioConnector,
  type CatalogTrustTier,
} from "../lib/catalog";
import { toast } from "../store";

const errorText = (error: unknown, fallback: string) =>
  error instanceof Error && error.message ? error.message : fallback;
const EMPTY_NAMES: readonly string[] = [];

export type CatalogStoreProps = {
  /** Preloaded catalog snapshot (optional; skips initial fetch when provided). */
  initialCatalog?: CatalogResponse;
  /** Already-installed MCP server names so cards show an Installed state. */
  installedServerNames?: readonly string[];
  /** Optional T3 environmentId for paired machines. */
  environmentId?: string;
  /** Optional Bot projectId when installing for a single Bot instead of globally. */
  projectId?: string;
  /** Custom install callback (defaults to mcpApi.save / mcpApi.saveForBot). */
  onInstallConnector?: (connector: CatalogConnector, input: McpServerInput) => Promise<void> | void;
  /** Compact layout without top page title when embedded inside Settings. */
  compact?: boolean;
};

type TrustFilter = "all" | CatalogTrustTier;

export function CatalogStore({
  initialCatalog,
  installedServerNames = EMPTY_NAMES,
  environmentId,
  projectId,
  onInstallConnector,
  compact = false,
}: CatalogStoreProps) {
  const [catalog, setCatalog] = useState<CatalogResponse>(() => initialCatalog ?? offlineCatalogResponse());
  const [loading, setLoading] = useState(!initialCatalog);
  const [refreshing, setRefreshing] = useState(false);
  const [search, setSearch] = useState("");
  const [category, setCategory] = useState("All");
  const [trustFilter, setTrustFilter] = useState<TrustFilter>("all");
  const [addedIds, setAddedIds] = useState<Set<string>>(() => new Set());
  const [busyId, setBusyId] = useState<string | null>(null);
  const [reviewing, setReviewing] = useState<CatalogStdioConnector | null>(null);

  const installed = useMemo(
    () => new Set([...installedServerNames, ...addedIds]),
    [installedServerNames, addedIds],
  );

  const load = useCallback(async (refresh = false, signal?: AbortSignal) => {
    if (refresh) setRefreshing(true);
    else setLoading(true);
    try {
      const next = await fetchCatalog({ refresh, signal });
      setCatalog(next);
    } catch (error) {
      if (!(error instanceof DOMException && error.name === "AbortError")) {
        setCatalog(offlineCatalogResponse());
      }
    } finally {
      setLoading(false);
      setRefreshing(false);
    }
  }, []);

  useEffect(() => {
    if (initialCatalog) return;
    const controller = new AbortController();
    void load(false, controller.signal);
    return () => controller.abort();
  }, [initialCatalog, load]);

  const categories = useMemo(
    () => ["All", ...catalog.index.categories.connectors],
    [catalog.index.categories.connectors],
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return catalog.index.connectors.filter((connector) => {
      if (category !== "All" && connector.category !== category) return false;
      if (trustFilter !== "all" && connector.trustTier !== trustFilter) return false;
      if (!q) return true;
      return [
        connector.id,
        connector.name,
        connector.description,
        connector.vendor,
        connector.category,
        ...connector.tags,
      ].some((text) => text.toLowerCase().includes(q));
    });
  }, [catalog.index.connectors, category, trustFilter, search]);

  const performInstall = useCallback(
    async (connector: CatalogConnector, input: McpServerInput) => {
      setBusyId(connector.id);
      try {
        if (onInstallConnector) {
          await onInstallConnector(connector, input);
        } else if (projectId) {
          await mcpApi.saveForBot(projectId, connector.id, input, environmentId);
        } else {
          await mcpApi.save(connector.id, input, environmentId);
        }
        setAddedIds((prev) => new Set([...prev, connector.id]));
        toast(`Added ${connector.name} MCP connector`);
      } catch (error) {
        toast(errorText(error, `Couldn't add ${connector.name}`));
        throw error;
      } finally {
        setBusyId(null);
      }
    },
    [environmentId, onInstallConnector, projectId],
  );

  const handleCardAction = (connector: CatalogConnector) => {
    // Security invariant: stdio / requiresReview connectors NEVER install or run without explicit user review.
    if (connector.transport === "stdio" || connector.requiresReview) {
      setReviewing(connector as CatalogStdioConnector);
      return;
    }
    void performInstall(connector, connectorToMcpInput(connector)).catch(() => {});
  };

  return (
    <section className="catalog-store flex flex-col gap-4" aria-label="Curated MCP Connector Store">
      {!compact && (
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 className="text-[16px] font-semibold text-fg">MCP Connector Catalog</h2>
            <p className="mt-0.5 text-[13px] text-muted">
              Verified first-party OAuth endpoints and community local stdio connectors.
            </p>
          </div>
          <div className="flex items-center gap-2">
            {(catalog.source === "fallback" || catalog.stale) && (
              <span
                data-catalog-offline="true"
                className="inline-flex items-center gap-1.5 rounded-full bg-pill-soft px-2.5 py-1 text-[11.5px] text-muted"
                title={catalog.fallbackReason ?? "Using bundled offline snapshot"}
              >
                <WifiOff size={12} aria-hidden="true" /> Offline snapshot
              </span>
            )}
            <Pill
              variant="soft"
              disabled={refreshing}
              onClick={() => void load(true)}
              aria-label="Refresh catalog"
            >
              <RefreshCw size={13} className={refreshing ? "animate-spin" : undefined} aria-hidden="true" />
              {refreshing ? "Refreshing…" : "Refresh"}
            </Pill>
          </div>
        </div>
      )}

      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-center">
        <label className="relative flex-1">
          <Search
            size={14}
            aria-hidden="true"
            className="pointer-events-none absolute top-1/2 left-3 -translate-y-1/2 text-muted"
          />
          <input
            type="search"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            aria-label="Search MCP connectors"
            placeholder="Search GitHub, Notion, Tuyo, Stripe, Postgres…"
            className="h-9 w-full rounded-xl border border-line bg-card pr-3 pl-9 text-[13px] text-fg outline-none placeholder:text-faint focus:border-line-strong"
          />
        </label>
        <div
          role="radiogroup"
          aria-label="Connector trust tier"
          className="flex shrink-0 gap-1 rounded-full bg-card p-1 text-[12px]"
        >
          {(
            [
              ["all", `All (${catalog.index.counts.connectors})`],
              ["official-http-oauth", `Official OAuth (${catalog.index.counts.officialConnectors})`],
              ["community-stdio", `Community stdio (${catalog.index.counts.communityConnectors})`],
            ] as const
          ).map(([value, label]) => (
            <button
              key={value}
              type="button"
              role="radio"
              aria-checked={trustFilter === value}
              onClick={() => setTrustFilter(value)}
              className={clsx(
                "h-7 rounded-full px-2.5 transition-colors",
                trustFilter === value ? "bg-elevated font-medium text-fg shadow-sm" : "text-muted hover:text-fg",
              )}
            >
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Connector categories">
        {categories.map((cat) => (
          <button
            key={cat}
            type="button"
            aria-pressed={category === cat}
            onClick={() => setCategory(cat)}
            className={clsx(
              "rounded-full border px-3 py-1 text-[12px] transition-colors",
              category === cat
                ? "border-line-strong bg-pill text-pill-fg font-medium"
                : "border-line bg-card text-muted hover:bg-hover hover:text-fg",
            )}
          >
            {cat}
          </button>
        ))}
      </div>

      {loading ? (
        <div role="status" className="grid h-36 place-items-center">
          <Spinner size={18} />
        </div>
      ) : filtered.length === 0 ? (
        <div className="rounded-2xl border border-line bg-card px-5 py-8 text-center text-[13px] text-muted">
          No connectors match your filter. Try clearing the search or switching trust tiers.
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
          {filtered.map((connector) => {
            const isStdio = connector.transport === "stdio";
            const isInstalled = installed.has(connector.id);
            const isBusy = busyId === connector.id;
            return (
              <article
                key={connector.id}
                data-connector-id={connector.id}
                data-trust-tier={connector.trustTier}
                className="flex flex-col gap-3 rounded-2xl border border-line bg-card p-4 transition-colors hover:border-line-strong"
              >
                <div className="flex items-start gap-3">
                  <McpServerIcon command={isStdio} size={34} />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <h3 className="text-[14px] font-semibold text-fg">{connector.name}</h3>
                      {isStdio ? (
                        <span
                          data-badge="community-stdio"
                          className="inline-flex items-center gap-1 rounded-full bg-pill-soft px-2 py-0.5 text-[11px] font-medium text-attention"
                        >
                          <ShieldAlert size={11} aria-hidden="true" />
                          Community stdio · Review required
                        </span>
                      ) : (
                        <span
                          data-badge="official-http-oauth"
                          className="inline-flex items-center gap-1 rounded-full bg-pill-soft px-2 py-0.5 text-[11px] font-medium text-success"
                        >
                          <ShieldCheck size={11} aria-hidden="true" />
                          Official Verified · OAuth
                        </span>
                      )}
                    </div>
                    <div className="mt-0.5 text-[11.5px] text-muted">
                      {connector.vendor} · {connector.category}
                    </div>
                  </div>
                </div>

                <p className="text-[12.5px] leading-5 text-muted">{connector.description}</p>

                <div className="flex items-center gap-1.5 rounded-xl bg-elevated/70 px-2.5 py-1.5 font-mono text-[11.5px] text-muted">
                  {isStdio ? (
                    <>
                      <SquareTerminal size={12} className="shrink-0 text-attention" aria-hidden="true" />
                      <span className="truncate">{[connector.command, ...connector.args].join(" ")}</span>
                    </>
                  ) : (
                    <>
                      <Globe size={12} className="shrink-0 text-success" aria-hidden="true" />
                      <span className="truncate">{connector.url}</span>
                    </>
                  )}
                </div>

                <div className="mt-auto flex flex-wrap items-center gap-2 pt-1">
                  <a
                    href={connector.docsUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-[12px] text-muted hover:text-fg hover:underline"
                  >
                    Docs <ExternalLink size={11} aria-hidden="true" />
                  </a>
                  <div className="ml-auto flex items-center gap-2">
                    {isInstalled ? (
                      <span className="inline-flex items-center gap-1 rounded-full bg-pill-soft px-2.5 py-1 text-[12px] font-medium text-success">
                        <Check size={13} aria-hidden="true" /> Installed
                      </span>
                    ) : (
                      <Pill
                        variant={isStdio ? "soft" : "primary"}
                        disabled={isBusy}
                        onClick={() => handleCardAction(connector)}
                        aria-label={isStdio ? `Review and install ${connector.name}` : `Connect ${connector.name}`}
                      >
                        {isBusy && <Spinner size={12} />}
                        {isStdio ? "Review & Install" : "Connect"}
                      </Pill>
                    )}
                  </div>
                </div>
              </article>
            );
          })}
        </div>
      )}

      {reviewing && (
        <StdioSecurityReviewModal
          connector={reviewing}
          busy={busyId === reviewing.id}
          onClose={() => {
            if (busyId !== reviewing.id) setReviewing(null);
          }}
          onConfirm={async (input) => {
            await performInstall(reviewing, input);
            setReviewing(null);
          }}
        />
      )}
    </section>
  );
}

/**
 * Explicit security review gate shown BEFORE saving any `community-stdio` connector.
 * Shows exact command, editable/validated args, env vars (with secret handling), and requires explicit confirmation.
 */
export function StdioSecurityReviewModal({
  connector,
  busy = false,
  onClose,
  onConfirm,
}: {
  connector: CatalogStdioConnector;
  busy?: boolean;
  onClose: () => void;
  onConfirm: (input: McpServerInput) => Promise<void> | void;
}) {
  const [argsText, setArgsText] = useState(() => connector.args.join("\n"));
  const [envValues, setEnvValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(connector.env.map((v) => [v.name, ""])),
  );
  const [acknowledged, setAcknowledged] = useState(false);
  const [error, setError] = useState("");

  const parsedArgs = useMemo(
    () =>
      argsText
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
    [argsText],
  );

  const invalidArg = useMemo(() => parsedArgs.find((arg) => !isSafeStdioArg(arg)), [parsedArgs]);

  const missingRequiredEnv = useMemo(
    () => connector.env.filter((decl) => decl.required && !(envValues[decl.name] ?? "").trim()),
    [connector.env, envValues],
  );

  const canConfirm = acknowledged && !invalidArg && missingRequiredEnv.length === 0 && !busy;

  const submit = async () => {
    setError("");
    if (!acknowledged) {
      setError("Confirm that you have reviewed the command, arguments, and environment variables.");
      return;
    }
    if (invalidArg) {
      setError(`Unsafe argument rejected: "${invalidArg}". Remove shell metacharacters.`);
      return;
    }
    if (missingRequiredEnv.length > 0) {
      setError(`Enter required environment variable: ${missingRequiredEnv.map((v) => v.name).join(", ")}.`);
      return;
    }
    const envPayload: Record<string, McpValueInput> = {};
    for (const decl of connector.env) {
      const value = (envValues[decl.name] ?? "").trim();
      if (!value) continue;
      envPayload[decl.name] = decl.secret ? { secret: value } : value;
    }
    try {
      await onConfirm(
        connectorToMcpInput(connector, {
          args: parsedArgs,
          env: envPayload,
        }),
      );
    } catch (err) {
      setError(errorText(err, `Couldn't install ${connector.name}`));
    }
  };

  return (
    <Modal
      onClose={() => {
        if (!busy) onClose();
      }}
      title={`Security Review · ${connector.name}`}
      className="stdio-review-modal w-[min(560px,94vw)]"
    >
      <div className="dialog-body flex flex-col gap-4 p-4 sm:p-5">
        <div
          role="note"
          className="flex items-start gap-2.5 rounded-2xl border border-line bg-card p-3.5 text-[12.5px] leading-5"
        >
          <ShieldAlert size={18} className="mt-0.5 shrink-0 text-attention" aria-hidden="true" />
          <div className="min-w-0 flex-1">
            <div className="font-semibold text-fg">Local command execution — review before installing</div>
            <p className="mt-1 text-muted">{connector.securityNotes}</p>
          </div>
        </div>

        <div className="flex flex-col gap-1.5">
          <div className="text-[12.5px] font-medium text-fg">Command</div>
          <div
            data-review-command={connector.command}
            className="rounded-xl border border-line bg-card px-3 py-2 font-mono text-[13px] text-fg"
          >
            {connector.command}
          </div>
        </div>

        <label className="flex flex-col gap-1.5 text-[12.5px] font-medium text-fg">
          Arguments (one per line — inspect paths before saving)
          <textarea
            aria-label="Command arguments"
            rows={Math.max(3, Math.min(6, parsedArgs.length + 1))}
            value={argsText}
            disabled={busy}
            spellCheck={false}
            onChange={(e) => setArgsText(e.target.value)}
            className="rounded-xl border border-line bg-transparent px-3 py-2 font-mono text-[12.5px] text-fg outline-none focus:border-line-strong"
          />
          {invalidArg && (
            <span role="alert" className="text-[12px] font-normal text-danger">
              Argument contains forbidden shell metacharacters: {invalidArg}
            </span>
          )}
        </label>

        <div className="flex flex-col gap-2.5">
          <div className="text-[12.5px] font-medium text-fg">
            Environment variables ({connector.env.length})
          </div>
          {connector.env.length === 0 ? (
            <p className="rounded-xl border border-line bg-card px-3 py-2 text-[12.5px] text-muted">
              No environment variables declared for this command.
            </p>
          ) : (
            connector.env.map((decl) => (
              <label key={decl.name} className="flex flex-col gap-1 rounded-xl border border-line bg-card p-3">
                <div className="flex flex-wrap items-center gap-1.5 text-[12.5px]">
                  <span className="font-mono font-semibold text-fg">{decl.name}</span>
                  {decl.required && (
                    <span className="rounded-full bg-pill-soft px-2 py-px text-[10.5px] text-attention">Required</span>
                  )}
                  {decl.secret && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-pill-soft px-2 py-px text-[10.5px] text-muted">
                      <Lock size={10} aria-hidden="true" /> Secret
                    </span>
                  )}
                </div>
                <span className="text-[12px] text-muted">{decl.description}</span>
                <input
                  type={decl.secret ? "password" : "text"}
                  aria-label={decl.name}
                  value={envValues[decl.name] ?? ""}
                  disabled={busy}
                  placeholder={decl.placeholder ?? ""}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(e) => setEnvValues((prev) => ({ ...prev, [decl.name]: e.target.value }))}
                  className="mt-1 h-9 rounded-lg border border-line bg-elevated px-2.5 font-mono text-[12.5px] text-fg outline-none placeholder:text-faint focus:border-line-strong"
                />
              </label>
            ))
          )}
        </div>

        <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-line bg-card p-3 text-[12.5px] leading-5 text-fg">
          <input
            type="checkbox"
            checked={acknowledged}
            disabled={busy}
            onChange={(e) => setAcknowledged(e.target.checked)}
            aria-label="I have reviewed the command, arguments, and environment variables"
            className="mt-1 shrink-0"
          />
          <span>
            I have reviewed the command (<code className="font-mono">{connector.command}</code>), its arguments, and
            environment variables, and trust running this local MCP process.
          </span>
        </label>

        {error && (
          <p role="alert" className="rounded-xl border border-line px-3 py-2 text-[12.5px] text-danger">
            {error}
          </p>
        )}

        <div className="flex items-center justify-end gap-2 border-t border-line pt-3">
          <Pill variant="soft" disabled={busy} onClick={onClose}>
            Cancel
          </Pill>
          <Pill
            disabled={!canConfirm}
            onClick={() => void submit()}
            aria-label={`Approve and install ${connector.name}`}
          >
            {busy && <Spinner size={12} />}
            Approve &amp; Install
          </Pill>
        </div>
      </div>
    </Modal>
  );
}
