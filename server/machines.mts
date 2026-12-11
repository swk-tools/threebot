// Settings → Machines: every machine T3 links or Tailscale finds, how the gateway reaches each one,
// and zero-code direct pairing via T3's `peerLinks.pairClient` (T3 0.1.15+, `linkClientPairing`).
// Routes:
// - "local": this gateway's own T3 Code.
// - "direct": a bearer session on that machine (auto-paired via T3's link, manually paired, or from
//   T3_ENVIRONMENTS_FILE). Carries live threads, files, MCP management, handoffs, and Bot hosting.
// - "linked": through the local T3, which streams threads (`linkThreadStream`) or forwards MCP calls.
// - "none": link expired, or discovered on Tailscale without a link/direct session yet.
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { T3PairClientResult } from "./t3-adapter.mts";
import type { TailscalePeer } from "./remote-access.mts";

export type MachineStatus = "online" | "asleep" | "unreachable" | "expired";
export type MachineRoute = "local" | "direct" | "linked" | "none";
export type Machine = {
  environmentId: string; label: string; local: boolean; status: MachineStatus; lastSeenAt: string | null;
  t3Version: string | null; threebotVersion: string | null; laptop: boolean; route: MachineRoute; paired: boolean;
  lastError: string | null;
  /** Measured by T3 Code: false marks a machine that sleeps often (e.g. laptop). */
  alwaysOn?: boolean;
  /** Peer link access level ("full-access", "auto", …) when known from T3. */
  access?: string | null;
  /** True when Threebot can auto-upgrade this peer to a direct route via T3's `peerLinks.pairClient`. */
  canAutoPair?: boolean;
  /** True when local T3 can stream linked threads live via `peerLinks.subscribeThread`. */
  canStreamLinked?: boolean;
  /** True when the remote T3 accepts native `threadHandoff` imports (`capabilities.threadImport`). */
  canHandoff?: boolean;
  /** True when this T3 advertises scheduled-task gate scripts (`capabilities.scheduledTaskGateScripts`). */
  scheduledTaskGateScripts?: boolean;
  /** Reachable Threebot gateway URL on that machine (HTTPS on Tailnet or HTTP :3780). */
  threebotUrl?: string | null;
  /** Tailscale MagicDNS hostname when this machine is on the same tailnet. */
  tailscaleHost?: string | null;
};
/** One of T3's peer links, as peerLinks.list reports it; only the fields used here. */
export type PeerLink = {
  environmentId: string; label: string; urls: string[];
  status: "reachable" | "unreachable" | "expired";
  access?: string;
  lastReachedAt: string | null; lastError: string | null;
};
export type Descriptor = {
  environmentId?: string; label?: string; serverVersion?: string; alwaysOn?: boolean;
  platform?: { machine?: string }; capabilities?: Record<string, unknown>;
};
type Cached = {
  label?: string; t3Version?: string | null; threebotVersion?: string | null; threebotUrl?: string | null;
  laptop?: boolean; alwaysOn?: boolean; canHandoff?: boolean; scheduledTaskGateScripts?: boolean; tailscaleHost?: string | null;
  lastSeenAt?: string | null; probedAt?: number;
};
type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const ID = /^[a-zA-Z0-9_-]{1,128}$/;
const PROBE_EVERY = 10 * 60_000;
const THREEBOT_PORT = 3780;
const THREEBOT_HTTPS_PORTS = [8443, 443, 8444];
const failure = (message: string, status = 400) => Object.assign(new Error(message), { status });

/** A machine's address the gateway may send a credential to: HTTPS, or HTTP on this machine. */
export function safeOrigin(raw: string): string | null {
  let url: URL;
  try { url = new URL(raw); } catch { return null; }
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) return null;
  return url.origin;
}

/** T3 only says reachable or not. A laptop or `alwaysOn: false` machine that stops answering is asleep. */
export function machineStatus(link: Pick<PeerLink, "status">, laptop: boolean, alwaysOn?: boolean): MachineStatus {
  return link.status === "reachable" ? "online" : link.status === "expired" ? "expired" : (laptop || alwaysOn === false) ? "asleep" : "unreachable";
}

/** The routes file paired machines are written to; T3_ENVIRONMENTS_FILE's entries win over it. */
export function pairedRoutesFile(appDir: string) { return path.join(appDir, "machines", "environments.json"); }

export function createMachines({ appDir, t3Url, version, localDescriptor, listLinks, pairClient, routeFiles, tailscalePeers, onRoutesChanged, fetcher = fetch, now = Date.now }: {
  appDir: string; t3Url: string; version: string;
  localDescriptor: () => Promise<Descriptor | null>;
  /** null: this T3 has no links (older than 0.1.9, or the token can't read them). */
  listLinks: () => Promise<PeerLink[] | null>;
  /** Ask local T3 to mint a short-lived one-time pairing credential for a full-access peer link. */
  pairClient?: (environmentId: string) => Promise<T3PairClientResult>;
  /** The direct routes, by environment, from every routes file. */
  routeFiles: () => Promise<Record<string, { baseUrl: string }>>;
  /** Optional Tailscale peer list from `tailscale status --json` for zero-config mesh discovery. */
  tailscalePeers?: () => Promise<TailscalePeer[]>;
  /** Invoked after pairing or unpairing so callers can invalidate cached sockets. */
  onRoutesChanged?: (environmentId: string) => void;
  fetcher?: Fetch; now?: () => number;
}) {
  const cacheFile = path.join(appDir, "machines", "cache.json");
  const routesFile = pairedRoutesFile(appDir);
  let cache: Record<string, Cached> | null = null;
  let last: { at: number; value: Promise<{ machines: Machine[]; linksSupported: boolean; links: PeerLink[] }> } | null = null;

  const loadCache = async (): Promise<Record<string, Cached>> => cache ??= await readFile(cacheFile, "utf8").then((text) => JSON.parse(text) as Record<string, Cached>).catch((): Record<string, Cached> => ({}));
  const saveCache = async () => { await mkdir(path.dirname(cacheFile), { recursive: true }); await writeFile(cacheFile, JSON.stringify(cache) + "\n", { mode: 0o600 }); };
  const get = async (url: string, ms: number) => {
    const response = await fetcher(url, { redirect: "error", signal: AbortSignal.timeout(ms) }).catch(() => null);
    return response?.ok ? response.json().catch(() => null) : null;
  };

  /** Probe Threebot's /api/health on a host (prefers HTTPS on Tailscale Serve ports, falls back to HTTP :3780). */
  async function probeThreebot(host: string): Promise<{ version: string; url: string } | null> {
    if (host.endsWith(".t3coderelay.com") || ["127.0.0.1", "localhost", "[::1]"].includes(host)) return null;
    const formatted = host.includes(":") ? `[${host}]` : host;
    const candidates = [
      `http://${formatted}:${THREEBOT_PORT}`,
      ...(host.endsWith(".ts.net") ? THREEBOT_HTTPS_PORTS.map((port) => `https://${formatted}${port === 443 ? "" : `:${port}`}`) : []),
    ];
    for (const origin of candidates) {
      const health = await get(`${origin}/api/health`, 2000);
      if (typeof health?.version === "string") return { version: health.version, url: origin };
    }
    return null;
  }

  /** What a machine says about itself without a credential, and whether a Threebot answers next to it. */
  async function probe(environmentId: string, urls: string[]) {
    const entry = (await loadCache())[environmentId] ??= {};
    if (entry.probedAt && now() - entry.probedAt < PROBE_EVERY) return;
    entry.probedAt = now();
    for (const url of urls) {
      const origin = safeOrigin(url) ?? (() => { try { return new URL(url).origin; } catch { return null; } })();
      if (!origin) continue;
      const descriptor: Descriptor | null = await get(origin + "/.well-known/t3/environment", 5000);
      if (descriptor?.environmentId !== environmentId) continue;
      entry.t3Version = descriptor.serverVersion ?? null;
      entry.laptop = descriptor.platform?.machine === "laptop";
      if (typeof descriptor.alwaysOn === "boolean") entry.alwaysOn = descriptor.alwaysOn;
      entry.canHandoff = descriptor.capabilities?.threadImport === true;
      entry.scheduledTaskGateScripts = descriptor.capabilities?.scheduledTaskGateScripts === true;
      const host = new URL(origin).hostname;
      if (host.endsWith(".ts.net")) entry.tailscaleHost = host;
      const tb = await probeThreebot(host);
      entry.threebotVersion = tb?.version ?? null;
      entry.threebotUrl = tb?.url ?? null;
      break;
    }
  }

  async function discover() {
    const [descriptor, links, routes, tsPeers] = await Promise.all([
      localDescriptor().catch(() => null),
      listLinks().catch(() => null),
      routeFiles().catch((): Record<string, { baseUrl: string }> => ({})),
      tailscalePeers ? tailscalePeers().catch((): TailscalePeer[] => []) : Promise.resolve([] as TailscalePeer[]),
    ]);
    const store = await loadCache();
    const localCaps = descriptor?.capabilities ?? {};
    const localCanPairClient = localCaps.linkClientPairing === true && Boolean(pairClient);
    const localCanStreamLinked = localCaps.linkThreadStream === true;
    const local: Machine = {
      environmentId: descriptor?.environmentId ?? "local", label: descriptor?.label ?? "This machine", local: true, status: descriptor ? "online" : "unreachable",
      lastSeenAt: descriptor ? new Date(now()).toISOString() : null, t3Version: descriptor?.serverVersion ?? null, threebotVersion: version,
      laptop: descriptor?.platform?.machine === "laptop", route: "local", paired: false, lastError: descriptor ? null : `T3 Code doesn't answer at ${t3Url}`,
      alwaysOn: typeof descriptor?.alwaysOn === "boolean" ? descriptor.alwaysOn : descriptor?.platform?.machine !== "laptop",
      canHandoff: localCaps.threadImport === true,
      scheduledTaskGateScripts: localCaps.scheduledTaskGateScripts === true,
    };
    const paired = new Set(Object.keys(await readRoutes(routesFile).catch((): Routes => ({}))));
    const machines: Machine[] = [local];
    const seen = new Set([local.environmentId]);
    const seenHosts = new Set<string>();
    const tsByHost = new Map(tsPeers.map((peer) => [peer.dnsName.toLowerCase(), peer]));

    for (const link of links ?? []) {
      if (!ID.test(link.environmentId) || seen.has(link.environmentId)) continue;
      seen.add(link.environmentId);
      if (link.status === "reachable") await probe(link.environmentId, link.urls ?? []);
      const entry = store[link.environmentId] ??= {};
      entry.label = link.label;
      if (link.status === "reachable") entry.lastSeenAt = new Date(now()).toISOString();
      // Match Tailscale peer hostname from link URLs when available.
      for (const u of link.urls ?? []) {
        try {
          const host = new URL(u).hostname.toLowerCase();
          if (tsByHost.has(host)) { entry.tailscaleHost = tsByHost.get(host)!.dnsName; seenHosts.add(host); }
        } catch {}
      }
      if (entry.tailscaleHost) seenHosts.add(entry.tailscaleHost.toLowerCase());
      const lastSeen = [entry.lastSeenAt, link.lastReachedAt].filter((value): value is string => typeof value === "string").sort().at(-1) ?? null;
      const isDirect = Boolean(routes[link.environmentId] || paired.has(link.environmentId));
      const route: MachineRoute = isDirect ? "direct" : link.status === "expired" ? "none" : "linked";
      const status = machineStatus(link, entry.laptop === true, entry.alwaysOn);
      machines.push({
        environmentId: link.environmentId, label: link.label || entry.label || "Linked machine", local: false,
        status, lastSeenAt: lastSeen, t3Version: entry.t3Version ?? null,
        threebotVersion: entry.threebotVersion ?? null, threebotUrl: entry.threebotUrl ?? null,
        laptop: entry.laptop === true, alwaysOn: entry.alwaysOn ?? !entry.laptop,
        route, paired: paired.has(link.environmentId), lastError: link.lastError,
        access: link.access ?? null,
        canAutoPair: localCanPairClient && route === "linked" && status === "online" && (!link.access || link.access === "full-access"),
        canStreamLinked: localCanStreamLinked && route === "linked" && status === "online",
        canHandoff: entry.canHandoff === true,
        scheduledTaskGateScripts: entry.scheduledTaskGateScripts === true,
        tailscaleHost: entry.tailscaleHost ?? null,
      });
    }
    // Hand-configured or directly paired machines T3 doesn't link: their own address says whether they answer.
    for (const [environmentId, route] of Object.entries(routes)) {
      if (!ID.test(environmentId) || seen.has(environmentId)) continue;
      seen.add(environmentId);
      const descriptor: Descriptor | null = await get(route.baseUrl + "/.well-known/t3/environment", 5000);
      const online = descriptor?.environmentId === environmentId;
      const entry = store[environmentId] ??= {};
      const host = (() => { try { return new URL(route.baseUrl).hostname; } catch { return null; } })();
      if (host) seenHosts.add(host.toLowerCase());
      if (online) {
        const tb = host ? await probeThreebot(host) : null;
        Object.assign(entry, {
          label: descriptor.label, t3Version: descriptor.serverVersion ?? null,
          laptop: descriptor.platform?.machine === "laptop",
          alwaysOn: typeof descriptor.alwaysOn === "boolean" ? descriptor.alwaysOn : descriptor.platform?.machine !== "laptop",
          canHandoff: descriptor.capabilities?.threadImport === true,
          scheduledTaskGateScripts: descriptor.capabilities?.scheduledTaskGateScripts === true,
          threebotVersion: tb?.version ?? entry.threebotVersion ?? null,
          threebotUrl: tb?.url ?? entry.threebotUrl ?? null,
          ...(host && host.endsWith(".ts.net") ? { tailscaleHost: host } : {}),
          lastSeenAt: new Date(now()).toISOString(),
        });
      }
      machines.push({
        environmentId, label: entry.label ?? environmentId, local: false, status: online ? "online" : (entry.laptop || entry.alwaysOn === false) ? "asleep" : "unreachable",
        lastSeenAt: entry.lastSeenAt ?? null, t3Version: entry.t3Version ?? null,
        threebotVersion: entry.threebotVersion ?? null, threebotUrl: entry.threebotUrl ?? null,
        laptop: entry.laptop === true, alwaysOn: entry.alwaysOn ?? !entry.laptop,
        route: "direct", paired: paired.has(environmentId), lastError: online ? null : "Doesn't answer at its configured address",
        canHandoff: entry.canHandoff === true,
        scheduledTaskGateScripts: entry.scheduledTaskGateScripts === true,
        tailscaleHost: entry.tailscaleHost ?? null,
      });
    }
    // Tailscale peer auto-discovery: probe online tailnet hosts not already listed to find unlinked T3/Threebot hosts.
    for (const peer of tsPeers) {
      if (!peer.online || seenHosts.has(peer.dnsName.toLowerCase())) continue;
      const origin = `https://${peer.dnsName}`;
      const peerDesc: Descriptor | null = await get(origin + "/.well-known/t3/environment", 2500);
      if (!peerDesc?.environmentId || !ID.test(peerDesc.environmentId) || seen.has(peerDesc.environmentId)) continue;
      seen.add(peerDesc.environmentId);
      seenHosts.add(peer.dnsName.toLowerCase());
      const tb = await probeThreebot(peer.dnsName);
      const entry = store[peerDesc.environmentId] ??= {};
      Object.assign(entry, {
        label: peerDesc.label ?? peer.hostName, t3Version: peerDesc.serverVersion ?? null,
        laptop: peerDesc.platform?.machine === "laptop",
        alwaysOn: typeof peerDesc.alwaysOn === "boolean" ? peerDesc.alwaysOn : peerDesc.platform?.machine !== "laptop",
        canHandoff: peerDesc.capabilities?.threadImport === true,
        scheduledTaskGateScripts: peerDesc.capabilities?.scheduledTaskGateScripts === true,
        threebotVersion: tb?.version ?? null, threebotUrl: tb?.url ?? null,
        tailscaleHost: peer.dnsName, lastSeenAt: new Date(now()).toISOString(),
      });
      machines.push({
        environmentId: peerDesc.environmentId, label: entry.label ?? peer.hostName, local: false,
        status: "online", lastSeenAt: entry.lastSeenAt ?? null, t3Version: entry.t3Version ?? null,
        threebotVersion: entry.threebotVersion ?? null, threebotUrl: entry.threebotUrl ?? null,
        laptop: entry.laptop === true, alwaysOn: entry.alwaysOn ?? !entry.laptop,
        route: "none", paired: false, lastError: null,
        canHandoff: entry.canHandoff === true, scheduledTaskGateScripts: entry.scheduledTaskGateScripts === true, tailscaleHost: peer.dnsName,
      });
    }
    await saveCache().catch(() => {});
    return { machines, linksSupported: links !== null, links: links ?? [] };
  }

  /** Every machine; answers from a look at most `maxAge` old so the app and the monitor share one. */
  function list({ maxAge = 15_000 }: { maxAge?: number } = {}) {
    if (!last || now() - last.at > maxAge) {
      const value = discover();
      last = { at: now(), value };
      value.catch(() => { if (last?.value === value) last = null; });
    }
    return last.value;
  }

  /**
   * Swap a one-time pairing code from the other machine for a session there (T3's own token
   * exchange), and route that machine directly from now on.
   */
  async function pair(environmentId: string, code: string, explicitUrl?: string | string[]) {
    if (!ID.test(environmentId)) throw failure("Invalid machine");
    const pairing = String(code ?? "").trim();
    if (!pairing || pairing.length > 512 || /\s/.test(pairing)) throw failure("Enter the pairing code from the other machine");
    const { links, machines } = await list({ maxAge: 0 });
    const known = machines.find((m) => m.environmentId === environmentId);
    const explicitList = Array.isArray(explicitUrl) ? explicitUrl : explicitUrl ? [explicitUrl] : [];
    const candidates = explicitList.length
      ? explicitList
      : [
          ...(links.find((link) => link.environmentId === environmentId)?.urls ?? []),
          ...(known?.tailscaleHost ? [`https://${known.tailscaleHost}`] : []),
        ];
    const origins = [...new Set(candidates.map(safeOrigin).filter((origin): origin is string => Boolean(origin)))];
    if (!origins.length) throw failure("Threebot doesn't know a secure address for this machine. Enter its HTTPS address.");
    let lastError = "The machine didn't answer.";
    for (const origin of origins) {
      const descriptor: Descriptor | null = await get(origin + "/.well-known/t3/environment", 8000);
      if (descriptor?.environmentId !== environmentId) { lastError = "That address answers as a different machine."; continue; }
      const response = await fetcher(origin + "/oauth/token", { method: "POST", redirect: "error", signal: AbortSignal.timeout(15000),
        headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({
          grant_type: "urn:ietf:params:oauth:grant-type:token-exchange", subject_token: pairing,
          subject_token_type: "urn:t3:params:oauth:token-type:environment-bootstrap", requested_token_type: "urn:ietf:params:oauth:token-type:access_token",
          client_label: "Threebot", client_device_type: "bot",
        }) }).catch(() => null);
      const issued = response?.ok ? await response.json().catch(() => null) : null;
      if (typeof issued?.access_token !== "string" || !issued.access_token || /[\r\n]/.test(issued.access_token)) {
        lastError = response?.status === 400 || response?.status === 401 ? "That pairing code didn't work. Codes are used once and expire quickly; make a new one." : "The machine didn't accept the pairing code.";
        continue;
      }
      const tokenFile = path.join(path.dirname(routesFile), `${environmentId}.token`);
      await mkdir(path.dirname(routesFile), { recursive: true, mode: 0o700 });
      await writeFile(tokenFile, issued.access_token + "\n", { mode: 0o600 });
      const routes = await readRoutes(routesFile).catch((): Routes => ({}));
      routes[environmentId] = { baseUrl: origin, tokenFile };
      await writeFile(routesFile, JSON.stringify(routes, null, 2) + "\n", { mode: 0o600 });
      last = null;
      onRoutesChanged?.(environmentId);
      return { environmentId, baseUrl: origin };
    }
    throw failure(lastError, 502);
  }

  /**
   * Zero-code pairing using T3 Code's `peerLinks.pairClient`: asks the local T3 to mint a
   * one-time 3-minute pairing credential from the linked machine, then exchanges it for a direct
   * bearer session. Works for any online full-access peer whose T3 advertises `linkClientPairing`.
   */
  async function autoPair(environmentId: string) {
    if (!ID.test(environmentId)) throw failure("Invalid machine");
    if (!pairClient) throw failure("This T3 Code doesn't support automatic pairing over peer links.", 409);
    const result = await pairClient(environmentId);
    if (result.type !== "credential") {
      const reasons: Record<string, string> = {
        link_access: "Automatic pairing requires a Full access link in T3 Code. Pair with a manual code instead.",
        version: "That machine's T3 Code doesn't support automatic pairing yet. Update T3 Code or pair with a manual code.",
        refused: "That machine refused automatic pairing. Pair with a manual code instead.",
        unreachable: "That machine isn't reachable right now.",
      };
      throw failure(reasons[result.reason] ?? "Couldn't pair automatically.", result.reason === "unreachable" ? 503 : 409);
    }
    return pair(environmentId, result.credential, result.urls);
  }

  /** Best-effort background upgrade: auto-pair every online full-access linked peer not yet direct. */
  async function autoPairEligible(): Promise<Array<{ environmentId: string; baseUrl: string }>> {
    if (!pairClient) return [];
    const { machines } = await list({ maxAge: 0 });
    const eligible = machines.filter((m) => !m.local && m.canAutoPair && m.route === "linked" && m.status === "online");
    const paired: Array<{ environmentId: string; baseUrl: string }> = [];
    for (const machine of eligible) {
      try { paired.push(await autoPair(machine.environmentId)); } catch { /* leave as linked */ }
    }
    return paired;
  }

  async function unpair(environmentId: string) {
    if (!ID.test(environmentId)) throw failure("Invalid machine");
    const routes = await readRoutes(routesFile).catch((): Routes => ({}));
    const route = routes[environmentId];
    if (!route) return { environmentId, paired: false };
    delete routes[environmentId];
    await writeFile(routesFile, JSON.stringify(routes, null, 2) + "\n", { mode: 0o600 });
    await rm(path.join(path.dirname(routesFile), `${environmentId}.token`), { force: true });
    last = null;
    onRoutesChanged?.(environmentId);
    return { environmentId, paired: false };
  }

  return { list, pair, autoPair, autoPairEligible, unpair };
}
export type Machines = ReturnType<typeof createMachines>;

/** A routes file's entries; a file that isn't there has none. */
type Routes = Record<string, { baseUrl: string; tokenFile: string }>;
export async function readRoutes(file: string): Promise<Routes> {
  const stat = await lstat(file).catch((error) => { if (error.code === "ENOENT") return null; throw error; });
  if (!stat) return {};
  const routes = JSON.parse(await readFile(file, "utf8"));
  return routes && typeof routes === "object" ? routes : {};
}
