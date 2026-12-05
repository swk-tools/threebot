// Bot gateway: serves the web app, guards it with a password, proxies T3 Code,
// and reads/writes the small JSON files that describe Bots. No database.
import { createPendingQueue, MAX_CLIENT_BUFFERED_BYTES, MAX_UPSTREAM_BUFFERED_BYTES, MAX_WS_PAYLOAD, messageBytes, sendWithin } from "./ws-limits.mts";
import { createCloudTranscription, LIVE_CONNECT_MS, MAX_AUDIO_BYTES, MAX_LIVE_FRAME_BYTES, relayLiveDictation } from "./cloud-transcription.mts";
import http, { type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import type { Socket } from "node:net";
import type { Duplex } from "node:stream";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { promises as fs, existsSync, readFileSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import { renderAgentsMd, mergeManaged, type TemplateSettings } from "./bot-template.mts";
import { memorySignature, readMemoryFiles, readSnapshot, saveMemoryFile, writeTextAtomic, type MemorySnapshot } from "./memory.mts";
import { memoryTidyPrompt, setMemoryTidy, type MemoryTidyFrequency } from "./memory-tidy.mts";
import { ADOPTED_INSTRUCTIONS, instructionTextError, readAdoptedInstructions, readInstructions, readTextIfExists, sanitizeInstructions, saveInstructions, type InstructionsTarget } from "./instructions.mts";
import { withFileLock } from "./file-lock.mts";
import { tokenForBot, tokenMatches } from "./bot-token.mts";
import { createSiteIcons, normalizeDomain } from "./site-icons.mts";
import { createCompressionCache, encodeBody, isCompressible, pickEncoding } from "./static-compression.mts";
import { startProvisioner } from "./provisioner.mts";
import { keepThreadsActive, settleQuietThreads } from "./auto-settle.mts";
import { archivedBotIdentities } from "./bot-identities.mts";
import { createMainBotRegistry, type Bot, type BotPatch } from "./main-bot.mts";
import { createBotMap, readBotMapThread } from "./bot-map.mts";
import {
  CLAUDE_FILE, CODEX_FILE, CONFIG_FILES, LOCAL_ENVIRONMENT, archiveAdoptedData, excludePatterns, gitRepo, mergeJsonFile, planAdoption,
  projectAgentsMd, readAdopted, registerAdopted, samePath, undoAdoptionFiles, unregisterAdopted, updateAdopted, withProjectAgents, within,
  writeExcludeBlock, type AdoptedBot, type AdoptedFile,
} from "./adopted-bots.mts";
import { createHash } from "node:crypto";
import { createEnvironmentRouter, environmentPath, type EnvironmentTarget } from "./environment-routes.mts";
import { createThreadLinkResolver } from "./thread-link.mts";
import { createMachines, pairedRoutesFile, readRoutes, type Machine, type PeerLink } from "./machines.mts";
import { createOutageAlerts, remoteThreads, type BotWork } from "./machine-alerts.mts";
import { createT3Mcp, T3ToolError } from "./t3-mcp.mts";
import type { CodingWork } from "./bot-template.mts";
import { accessTokenFrom, createAccessVerifier } from "./access.mts";
import { createVault } from "./vault.mts";
import { createBotTools, handleMcpHttp, type ExtraTools, type McpAuth } from "./vault-mcp.mts";
import { T3Client } from "./t3rpc.mts";
import { executorConfiguration, executorMcpDefinition, publicExecutorConfiguration, type ExecutorProfile } from "./executor-config.mts";
import { createExecutorClient } from "./executor-client.mts";
import { createThreadMeta, createThreadPreviews } from "./thread-meta.mts";
import { createRoutineHistoryRoutes } from "./routine-history.mts";
import { createRoutineAlertRoutes, createRoutinePrefs } from "./routine-alerts.mts";
import { createPushNotifier, createPushStore, type PushPayload } from "./push.mts";
import { objectAvatarPatch } from "./object-avatars.mts";
import { avatarColorPatch } from "../shared/avatar-color.mts";
import { allowedOrigins, sameOriginRequest } from "./request-origin.mts";
import { safeEqual } from "./safe-equal.mts";
import { createAccessStore, createRemoteAccess, remoteAppOrigin } from "./remote-access.mts";
import {
  DEFAULT_UPDATE_INTERVAL_MS,
  DEFAULT_UPDATE_JITTER_RATIO,
  channelFor,
  createUpdateChecker,
  currentVersion,
  installedRuntime,
  runtimePaths,
  startUpdateChecks,
  startUpdater,
  updateLogger,
} from "./release.mts";
import { botThreadOwner, botThreads, busyBotThreads, createAutoUpdateStore, createAutoUpdater, versionInstalled, type BotThread } from "./auto-update.mts";
import { exposureConfig, landingPath, onTailnet, tailnetUserAllowed } from "./exposure.mts";
import { createProjects } from "./projects.mts";
import { createRooms } from "./rooms.mts";
import { createRoomEngine } from "./room-turn.mts";
import { createRoomRoutes } from "./rooms-routes.mts";
import { PROJECT_TOOLS, createProjectTools } from "./projects-mcp.mts";
import { createProjectRoutes } from "./projects-routes.mts";
import { BETA_DEFAULTS, betaSettings, patchBeta, settleBetaDefaults, type SavedSettings } from "./beta.mts";
import { applyChatPermissions } from "./chat-permissions.mts";
import { aggregateTurnUsage, createTelemetry, MIN_T3_FOR_TOKENS, versionAtLeast, type PayloadInput } from "./telemetry.mts";
import { accountsFromBuckets, createUsageLedger, nextScanWatermark, turnsFromProjection, usageDays, usageEntryFilter, type UsageEntry } from "./bot-usage.mts";
import { AVATAR_BODY_LIMIT, avatarImagePatch, decodeAvatarImage, storeAvatarImage, readAvatarImage } from "./avatar-images.mts";
import { APP_BADGE_URL, appBadgePng, botBadgePng, botFace, roomIdentity } from "./bot-icons.mts";
import { desktopPatch } from "./desktop.mts";
import { createEventStream } from "./routes/events.mts";
import { createAuthRoutes } from "./routes/auth.mts";
import { createBotRoutes } from "./routes/bots.mts";
import { createMachineRoutes } from "./routes/machines.mts";
import { createWebhookRoutes } from "./routes/webhooks.mts";
import type { HttpError } from "./routes/router.mts";
import { createDatabase } from "./db.mts";
import { createT3Adapter } from "./t3-adapter.mts";
import { sandboxConfig } from "./sandbox.mts";
import { addLocalProfile, createProfileT3Guard, editProfile, isLocalProfileRequest, profileConnections, profileDirectory, readProfiles, removeProfile, renewProfileToken, startProfileGateways } from "./profiles.mts";

/** A browser tab as T3's preview.list reports it; only the fields used here. */
type PreviewSession = { runtime?: string; tabId: string; navStatus?: { url?: string; title?: string } };
/** A new Bot as the app posts it. objectAvatarPatch and decodeAvatarImage check the avatar fields. */
type NewBot = {
  name?: string; label?: string; shape?: string; color?: string; material?: unknown; avatarDefinition?: unknown; avatarImage?: unknown;
  section?: string | null; pinned?: unknown; primary?: unknown; model?: unknown; instructions?: string; [key: string]: unknown;
};
type McpServer = { type: string; url: string | undefined; headers: Record<string, string> };

const here = path.dirname(fileURLToPath(import.meta.url));
const resolveThreadLink = createThreadLinkResolver();
const dataRoot = process.env.THREEBOT_HOME ?? path.join(homedir(), ".threebot");
const cfg: {
  port: number; host: string; t3Url: string; botsRoot: string; staticDir: string; password: string;
  vaultFile: string; vaultKeyFile: string; t3SecretsDir: string; botMcpUrl?: string;
} = {
  port: Number(process.env.PORT ?? 3780),
  host: process.env.HOST ?? "127.0.0.1",
  t3Url: (process.env.T3_URL ?? "http://127.0.0.1:3773").replace(/\/$/, ""),
  botsRoot: process.env.BOTS_ROOT ?? path.join(dataRoot, "bots"),
  staticDir: process.env.STATIC_DIR ?? path.join(here, "..", "web", "dist"),
  password: process.env.BOT_PASSWORD ?? "",
  vaultFile: process.env.VAULT_FILE ?? path.join(dataRoot, "vault.enc"),
  vaultKeyFile: process.env.VAULT_KEY_FILE ?? path.join(dataRoot, ".vault-key"),
  // Where T3's request_secret (delivery "file") leaves values; vault_save_login moves them into the Vault.
  t3SecretsDir: process.env.T3_SECRETS_DIR ?? path.join(homedir(), ".t3", "userdata", "secrets", "files"),
};
const profileId = process.env.THREEBOT_PROFILE_ID ?? "personal";
const secondaryProfile = profileId !== "personal";
let onProfileDisconnect: () => void = () => process.exit(0);
if (secondaryProfile) {
  if (!process.connected) process.exit(0);
  process.once("disconnect", () => onProfileDisconnect());
}
const profileRoot = secondaryProfile ? process.env.THREEBOT_PROFILE_ROOT! : dataRoot;
const profileRootPort = secondaryProfile ? Number(process.env.THREEBOT_PROFILE_ROOT_PORT) : cfg.port;
function readProfileList() {
  return readProfiles(profileRoot, profileRootPort);
}
let managedProfiles: ReturnType<typeof startProfileGateways> | undefined;
const checkProfileT3 = secondaryProfile
  ? createProfileT3Guard(cfg.t3Url, process.env.THREEBOT_PROFILE_ENVIRONMENT ?? "")
  : undefined;
const executorConfig = executorConfiguration();
// Bots reach their own tool server (the Vault) here, from this machine only.
cfg.botMcpUrl = (process.env.BOT_MCP_URL ?? `http://127.0.0.1:${cfg.port}/mcp/bot`).replace(/\/$/, "");
// Where the T3 token lives: what the settings say, else the CLI's copy in the data folder, else a
// token dropped beside the server (how installer releases ship it).
const tokenPath = process.env.T3_TOKEN_FILE
  ?? (existsSync(path.join(dataRoot, "t3-token")) ? path.join(dataRoot, "t3-token") : path.join(here, ".t3-token"));
const token = (process.env.T3_TOKEN ?? readIfExists(tokenPath) ?? "").trim();
if (!token) {
  console.error("No T3 token: set T3_TOKEN or T3_TOKEN_FILE");
  process.exit(1);
}
const appDir = path.join(cfg.botsRoot, ".botapp");
await fs.mkdir(appDir, { recursive: true });
// Direct routes to other machines: T3_ENVIRONMENTS_FILE wins over the ones paired in Settings → Machines.
const routeFiles = [process.env.T3_ENVIRONMENTS_FILE, pairedRoutesFile(appDir)];
const environmentRouter = createEnvironmentRouter({ local: { baseUrl: cfg.t3Url, token }, file: routeFiles });
async function resolveEnvironment(environmentId: string | null | undefined) {
  if (!environmentId && checkProfileT3) await checkProfileT3();
  return environmentRouter(environmentId);
}
const pushStore = createPushStore({ file: path.join(appDir, "push.json") });
const secretPath = path.join(appDir, "session-secret");
if (!existsSync(secretPath)) await fs.writeFile(secretPath, randomBytes(32).toString("hex"), { mode: 0o600 });
let sessionSecret = readFileSync(secretPath, "utf8").trim();
/** A new password signs everyone out: sessions from before it stop working. */
async function rotateSessionSecret() {
  sessionSecret = randomBytes(32).toString("hex");
  await fs.writeFile(secretPath, sessionSecret, { mode: 0o600 });
}
// Bearer for the Bots' tool server: BOT_MCP_TOKEN, or a random one kept next to the vault key.
const botMcpTokenPath = path.join(path.dirname(cfg.vaultKeyFile), ".bot-mcp-token");
let botMcpToken = (process.env.BOT_MCP_TOKEN ?? readIfExists(botMcpTokenPath) ?? "").trim();
if (!botMcpToken) {
  botMcpToken = randomBytes(32).toString("hex");
  await fs.mkdir(path.dirname(botMcpTokenPath), { recursive: true });
  await fs.writeFile(botMcpTokenPath, botMcpToken + "\n", { mode: 0o600 });
}
const vault = createVault({ file: cfg.vaultFile, keyFile: cfg.vaultKeyFile });
const cloudTranscription = createCloudTranscription({ file: path.join(path.dirname(cfg.vaultKeyFile), "transcription.json"), keyFile: cfg.vaultKeyFile });
const events = createEventStream();
const db = createDatabase(path.join(appDir, "threebot.db"));
db.migrateFromJson(appDir);
const sandbox = sandboxConfig();
// The Projects board, shared by the user and every Bot. APP_URL makes the links Bots share absolute.
const projectsFile = path.join(appDir, "projects.json");
const projects = createProjects({ file: projectsFile, db });
// Rooms: a named conversation with several Bots. Each member answers in its own T3 room thread.
const rooms = createRooms({ file: path.join(appDir, "rooms.json"), onChange: () => events.emit("rooms"), db });
const launchDefaults = async () => {
  const settings = await settingsOrDefaults();
  return { runtimeMode: settings.autoReview === false ? "full-access" : "auto", model: settings.defaultModel ?? undefined };
};
/** The engine and the routes share one thin adapter over the reconnecting T3 client. */
const roomRpc = {
  call: async (tag: string, payload: object) => (await t3rpc()).call(tag, payload),
  dispatch: async (command: object) => (await t3rpc()).dispatch(command),
};
const roomEngine = createRoomEngine({
  rooms,
  rpc: roomRpc,
  bots: async () => new Map((await listBots()).filter((bot) => !bot.adopted).map((bot) => [bot.slug, bot])),
  defaults: launchDefaults,
  // One push per turn. It carries the room, so the device that has that room open is skipped the
  // same way a device looking at a Bot's conversation is.
  notify: async ({ speaker, ...payload }) => {
    // A room has no avatar of its own: the Bot that is waiting or spoke last is its face here.
    const bot = speaker ? await getBot(speaker).catch(() => null) : null;
    await pushStore.send({
      ...payload,
      tag: payload.url,
      ...await roomIdentity(bot),
      timestamp: Date.now(),
    });
  },
  log: (line) => console.log(line),
});
const appUrl = (process.env.APP_URL ?? "").replace(/\/$/, "");
const routineHistoryRoutes = createRoutineHistoryRoutes({ rpc: t3rpc, file: path.join(appDir, "routine-history.json"), db });
const routinePrefs = createRoutinePrefs({ file: path.join(appDir, "routine-alerts.json") });
const routineAlertRoutes = createRoutineAlertRoutes({
  store: routinePrefs,
  botExists: async (slug) => (await getBot(slug)) !== null,
  readBody,
});
const threadMeta = createThreadMeta({ file: path.join(appDir, "thread-meta.json") });
const threadPreviews = createThreadPreviews({
  projection: async (threadId) => withTimeout((await withTimeout(t3rpc(), 10000, "T3 timed out")).call("orchestration.getThreadProjection", { threadId }), 15000, "T3 timed out"),
  nameFor: async () => {
    const names = new Map((await listBots()).map((bot) => [bot.mainThreadId, bot.name]));
    return (threadId) => names.get(threadId) ?? null;
  },
});

function readIfExists(p: string): string | null {
  try { return readFileSync(p, "utf8"); } catch { return null; }
}

// ---------- auth ----------
const COOKIE = "bot_session";
function sign(value: string) {
  return createHmac("sha256", sessionSecret).update(value).digest("hex");
}
function makeSession() {
  const exp = Date.now() + 30 * 24 * 3600 * 1000;
  const v = `v1.${exp}`;
  return `${v}.${sign(v)}`;
}
function validSession(raw: string | undefined) {
  if (!raw) return false;
  const i = raw.lastIndexOf(".");
  const v = raw.slice(0, i), sig = raw.slice(i + 1);
  const expected = sign(v);
  if (!safeEqual(sig, expected)) return false;
  return Number(v.split(".")[1]) > Date.now();
}
function cookies(req: IncomingMessage) {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (k) out[k] = decodeURIComponent(rest.join("="));
  }
  return out;
}
function isHttps(req: IncomingMessage) {
  return req.headers["x-forwarded-proto"] === "https";
}

// Requests that came through Cloudflare Access with a valid token for an allowed email skip the password.
const accessEmails = (process.env.CF_ACCESS_EMAILS ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
const verifyAccess = createAccessVerifier({
  teamDomain: process.env.CF_ACCESS_TEAM_DOMAIN,
  aud: process.env.CF_ACCESS_AUD,
  emails: accessEmails,
});

const originPolicy = { allowed: allowedOrigins(), allowLoopback: !verifyAccess && !secondaryProfile };
const exposure = exposureConfig();
const envTailnet = exposure.tailnetPort > 0;
const version = currentVersion();
const checkUpdates = createUpdateChecker({
  version,
  ttlMs: DEFAULT_UPDATE_INTERVAL_MS,
  jitterRatio: DEFAULT_UPDATE_JITTER_RATIO,
});
const selfUpdating = installedRuntime() && process.env.THREEBOT_SERVICE === "1";
let tailnetServer: http.Server | null = null;
// Open WebSockets outlive the cookie or listener that let them in, so access changes close them.
// Upgrade requests arrive on the server's TCP sockets, so these are net.Sockets (closeTailnet reads localPort).
const upgraded = new Set<Socket>();
function dropUpgraded(match: (socket: Socket) => boolean = () => true) {
  for (const socket of upgraded) if (match(socket)) socket.destroy();
}
async function openTailnet(port: number, users: string[]) {
  // This port trusts the Tailscale-User-Login header, so only a local `tailscale serve` may reach it.
  if (!users.length) throw new Error("The Tailscale listener needs at least one allowed user");
  exposure.tailnetUsers = new Set(users.map((user) => String(user).toLowerCase()));
  if (tailnetServer && exposure.tailnetPort === port) return;
  await closeTailnet();
  const listener = http.createServer((req, res) => server.emit("request", req, res));
  listener.on("upgrade", (req, socket, head) => server.emit("upgrade", req, socket, head));
  await new Promise<void>((resolve, reject) => { listener.once("error", reject); listener.listen(port, "127.0.0.1", resolve); });
  tailnetServer = listener;
  exposure.tailnetPort = port;
  console.log(`tailnet listener on 127.0.0.1:${port}`);
}
async function closeTailnet() {
  const listener = tailnetServer, port = exposure.tailnetPort;
  tailnetServer = null;
  exposure.tailnetPort = 0;
  if (!listener) return;
  // closeAllConnections leaves upgraded sockets alone, and close() waits for them.
  dropUpgraded((socket) => socket.localPort === port);
  await new Promise<void>((resolve) => { listener.close(() => resolve()); listener.closeAllConnections?.(); });
}
const remoteAccess = createRemoteAccess({
  store: createAccessStore(path.join(appDir, "access.json")),
  home: dataRoot, localPort: cfg.port, urlFile: path.join(appDir, "tunnel-url"), exposure, envPassword: cfg.password, envTailnet, openTailnet, closeTailnet,
});
const cloudflareAccess = verifyAccess ? { emails: accessEmails, url: exposure.landingOnly ? null : remoteAppOrigin(appUrl) } : null;
const accessStatus = async () => ({ ...(await remoteAccess.status()), cloudflareAccess, landingOnly: exposure.landingOnly, localOnly: secondaryProfile });
let updating: { version: string; startedAt: number } | null = null;
/**
 * Settings → Updates, and the automatic update: hand the update to `threebot update`, which swaps versions
 * and restarts this service. The automatic update passes the `target` it decided on, and `onExit` to hear
 * about an updater that ended while this gateway still runs (macOS: on Linux systemd-run returns at once).
 */
async function startSelfUpdate({ target, onExit }: { target?: string; onExit?: (version: string, code: number | null) => void } = {}) {
  if (!selfUpdating) {
    throw Object.assign(new Error("This copy can't update itself. Install Threebot with the installer and run it as a service, or update it with `git pull` and `npm run setup`."), { status: 409 });
  }
  const { updateAvailable, latest, error } = target ? { updateAvailable: true, latest: { version: target } } : await checkUpdates({ force: true });
  if (error) throw Object.assign(new Error(error), { status: 502 });
  if (!updateAvailable) return { started: false, version };
  // An available update always names its release.
  if (updating) return { started: true, version: latest!.version };
  const child = startUpdater(latest!.version, { preview: channelFor(version) === "preview" });
  updating = { version: latest!.version, startedAt: Date.now() };
  child.on("exit", (code) => { updating = null; if (process.platform !== "linux") onExit?.(latest!.version, code); });
  return { started: true, version: latest!.version };
}

/** The first item of a T3 subscription (its snapshot), then the subscription ends. */
async function firstOf<T>(tag: string, payload: object, pick: (event: any) => T | undefined): Promise<T> {
  const client = await withTimeout(t3rpc(), 10000, "T3 timed out");
  let stream: ReturnType<T3Client["stream"]> | undefined;
  return withTimeout(new Promise<T>((resolve, reject) => {
    stream = client.stream(tag, payload, (event) => { const value = pick(event); if (value !== undefined) resolve(value); });
    stream!.done.then(() => reject(new Error(`T3 ended ${tag}`)), reject);
  }), 15000, "T3 timed out").finally(() => { try { stream?.cancel(); } catch {} });
}
const shellThreads = (omitIdleSubagents = true) => firstOf<(BotThread & { updatedAt?: string | null })[]>("orchestration.subscribeShell", { omitIdleSubagents }, (event) => event.kind === "snapshot" ? event.snapshot?.threads ?? [] : undefined);
type UsageRoutine = { id?: string; projectId?: string | null; threadId?: string | null; threadMode?: string };
const usageRoutines = () => firstOf<UsageRoutine[]>("scheduledTasks.subscribe", {}, (event) => Array.isArray(event.tasks) ? event.tasks : undefined);

/** The dedicated room and linked routine threads of adopted Bots share the user's project. */
async function usageBotRoster(bots: Bot[], tasks: UsageRoutine[] | null) {
  const roomThreads = new Map<string, string[]>();
  if (bots.some((bot) => bot.adopted)) {
    for (const room of await rooms.list()) {
      for (const { slug, threadId } of [...room.members, ...room.formerMembers]) {
        if (!threadId) continue;
        const owned = roomThreads.get(slug) ?? [];
        owned.push(threadId);
        roomThreads.set(slug, owned);
      }
    }
  }
  const routineThreads = new Map(tasks?.flatMap((task) => task.id && task.threadId ? [[task.id, task.threadId] as const] : []));
  return bots.map((bot) => {
    const ownedThreadIds = roomThreads.get(bot.slug) ?? [];
    const routineThread = typeof bot.memoryTidyRoutineId === "string" ? routineThreads.get(bot.memoryTidyRoutineId) : undefined;
    return { ...bot, ownedThreadIds: routineThread ? [...ownedThreadIds, routineThread] : ownedThreadIds };
  });
}

/** The Bot threads a restart would interrupt, from one look at T3's thread list. */
async function busyThreads() {
  return busyBotThreads(await shellThreads(), await listBots());
}
const updateLog = updateLogger(dataRoot, { print: null });
const autoUpdate = createAutoUpdater({
  store: createAutoUpdateStore(path.join(appDir, "auto-update.json")),
  // Its lines go to gateway.log and, with the updater's own, to logs/update.log.
  version, isBusy: busyThreads, installed: versionInstalled(runtimePaths(dataRoot).versions), log: (line) => { console.log(line); updateLog(line); },
  install: async (target) => {
    await startSelfUpdate({ target, onExit: (v, code) => void autoUpdate.failed(v, new Error(`the updater exited (${code}) without switching`)) });
  },
});
// Settings → Usage stats: off until the user says yes. One ping a day at most, from here, never the browser.
const telemetry = createTelemetry({ file: path.join(appDir, "telemetry.json"), collect: collectUsageStats, log: (line) => console.log(line) });
/** This install's numbers for a usage-stats ping. Anything T3 can't answer is left out rather than failing the ping. */
async function collectUsageStats({ since, until }: { since: number; until: number }): Promise<PayloadInput> {
  const [settings, bots, auto] = await Promise.all([settingsOrDefaults(), listBots(), autoUpdate.status()]);
  const projectIds = new Set<string | null | undefined>(bots.map((bot) => bot.projectId).filter(Boolean));
  const mainThreads = new Set<string | null | undefined>(bots.map((bot) => bot.mainThreadId).filter(Boolean));
  const quietly = <T,>(promise: Promise<T>): Promise<T | null> => promise.catch(() => null);
  const [config, tasks, threads] = await Promise.all([
    quietly(withTimeout(t3rpc(), 10000, "T3 timed out").then((client) => withTimeout(client.call("server.getConfig", {}), 15000, "T3 timed out"))),
    quietly(usageRoutines()),
    quietly(shellThreads(false)),
  ]);
  const t3code = typeof config?.environment?.serverVersion === "string" ? config.environment.serverVersion : null;
  const routines = tasks?.filter((task) => projectIds.has(task.projectId) || mainThreads.has(task.threadId)) ?? null;
  // Token counts: the provider turns of Bot threads that changed in the window, read one thread at a time.
  let tokens: PayloadInput["tokens"] = null;
  if (threads) {
    const recent = threads.filter((thread) => (Date.parse(thread.updatedAt ?? "") || until) > since);
    const projections: unknown[] = [];
    const deadline = Date.now() + 60_000;
    for (const thread of botThreads(recent, await usageBotRoster(bots, tasks)).slice(0, 200)) {
      if (Date.now() > deadline) break;
      const projection = await quietly(withTimeout(t3rpc(), 10000, "T3 timed out").then((client) => withTimeout(client.call("orchestration.getThreadProjection", { threadId: thread.id }), 15000, "T3 timed out")));
      if (projection) projections.push(projection);
    }
    const usage = aggregateTurnUsage(projections as Parameters<typeof aggregateTurnUsage>[0], { since, until });
    if (usage.seen || versionAtLeast(t3code, MIN_T3_FOR_TOKENS)) tokens = usage.models;
  }
  return {
    installId: (await telemetry.status()).installId, threebot: version, t3code, node: process.versions.node, os: process.platform, arch: process.arch,
    bots: bots.length, routines: routines?.length ?? null,
    features: { projects: settings.beta.projects, autoUpdate: auto.auto, freshSessionRoutines: routines?.some((task) => task.threadMode === "fresh_session") ?? false },
    tokens,
  };
}

// Settings › Usage: Bot token usage from a small ledger (counts only, mode 0600) that reads Bot thread
// projections every 15 minutes, and T3's per-account totals read on demand. Nothing here may fail a pass.
const usageLedger = createUsageLedger({ file: path.join(appDir, "usage", "ledger.json") });
let usagePassAt = 0;
let usageScannedAt = 0;
let usagePassRunning = false;
let includeUsageEntry: ((entry: UsageEntry) => boolean) | undefined;
/** Failed projection reads per thread: after three, the thread stops holding the watermark back (it may be gone). */
const usageReadFailures = new Map<string, number>();
/** Records the finished provider turns of Bot threads changed since the last pass. Never throws. */
async function refreshUsageLedger() {
  if (usagePassRunning) return;
  usagePassRunning = true;
  try {
    // The whole pass, discovery included, gets 60 s: no read may run past it.
    const started = Date.now();
    const deadline = started + 60_000;
    const [bots, threads] = await Promise.all([listBots(), shellThreads(false).catch(() => null)]);
    if (threads) {
      const since = usageScannedAt || started - 7 * 24 * 60 * 60 * 1000;
      const recent = threads.filter((thread) => (Date.parse(thread.updatedAt ?? "") || started) > since);
      const sharedProjects = new Map(bots.flatMap((bot) => bot.adopted && bot.projectId ? [[bot.slug, bot.projectId] as const] : []));
      const needsRoutines = bots.some((bot) => bot.adopted && bot.memoryTidyRoutineId);
      const tasks = needsRoutines ? await usageRoutines().catch(() => null) : [];
      const owner = botThreadOwner(await usageBotRoster(bots, tasks));
      if (tasks) includeUsageEntry = usageEntryFilter(sharedProjects,
        new Map(threads.map((thread) => [thread.id, { projectId: thread.projectId, owner: owner(thread)?.slug }])));
      const { timezone } = await settingsOrDefaults();
      const timeZone = timezone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone;
      const entries: UsageEntry[] = [];
      // One pass reads at most 200 threads, oldest first, and gives up on the clock, like the usage-stats collector.
      // Threads it doesn't read (failed, over the cap or the clock) hold the watermark back, so the next pass reads them.
      const stamp = (thread: { updatedAt?: string | null }) => Date.parse(thread.updatedAt ?? "") || started;
      const candidates = recent.flatMap((thread) => {
        const bot = owner(thread);
        return bot ? [{ thread, bot: bot.slug }] : [];
      }).sort((a, b) => stamp(a.thread) - stamp(b.thread));
      const results: { updatedAt: number; read: boolean }[] = [];
      for (const [index, { thread, bot }] of candidates.entries()) {
        const updatedAt = stamp(thread);
        const left = deadline - Date.now();
        if (index >= 200 || left <= 0) { results.push({ updatedAt, read: false }); continue; }
        const read = withTimeout(t3rpc(), 10000, "T3 timed out").then((client) => withTimeout(client.call("orchestration.getThreadProjection", { threadId: thread.id }), 15000, "T3 timed out"));
        const projection = await withTimeout(read, left, "usage pass out of time").catch(() => null);
        // A read the pass's clock cut short isn't the thread's failure: it is simply read next pass.
        if (!projection && Date.now() >= deadline) { results.push({ updatedAt, read: false }); continue; }
        if (!projection) {
          const failures = (usageReadFailures.get(thread.id) ?? 0) + 1;
          usageReadFailures.set(thread.id, failures);
          results.push({ updatedAt, read: failures >= 3 });
          if (failures >= 3) usageReadFailures.delete(thread.id);
          continue;
        }
        usageReadFailures.delete(thread.id);
        results.push({ updatedAt, read: true });
        entries.push(...turnsFromProjection(projection as Parameters<typeof turnsFromProjection>[0], { bot, timeZone }));
      }
      if (entries.length) { await usageLedger.add(entries); await usageLedger.save(); }
      usageScannedAt = nextScanWatermark(usageScannedAt, results);
    }
    usagePassAt = Date.now();
  } catch (error) {
    console.log(`usage ledger: ${(error as Error).message ?? "refresh failed"}`.slice(0, 200));
  } finally { usagePassRunning = false; }
}
setTimeout(() => void refreshUsageLedger(), 30_000).unref();
setInterval(() => void refreshUsageLedger(), 15 * 60_000).unref();
const passwordRequired = async () => Boolean(cfg.password) || (await remoteAccess.hasPassword());
async function passwordMatches(password: string) {
  if (cfg.password) return safeEqual(password, cfg.password);
  return remoteAccess.verify(password);
}
const publicPortClosed = (req: IncomingMessage) => exposure.landingOnly && !onTailnet(req, exposure);
async function authed(req: IncomingMessage) {
  // Tailscale identity is the only way in on this port, and it counts nowhere else.
  if (onTailnet(req, exposure)) return tailnetUserAllowed(req, exposure);
  const jar = cookies(req);
  if (verifyAccess) {
    const accessToken = accessTokenFrom(req, jar);
    if (accessToken && (await verifyAccess(accessToken))) return true;
  }
  if (await passwordRequired()) return validSession(jar[COOKIE]);
  // No password: Cloudflare Access is the only way in. Without Access configured either, it's an open dev setup.
  return !verifyAccess;
}

// ---------- helpers ----------
function send(res: ServerResponse, status: number, body: unknown, headers: OutgoingHttpHeaders = {}) {
  const isJson = typeof body !== "string" && !Buffer.isBuffer(body);
  res.writeHead(status, { "content-type": isJson ? "application/json" : "text/plain", "x-content-type-options": "nosniff", ...headers });
  res.end(isJson ? JSON.stringify(body) : body);
}

/** A Bot's notification image: its PNG, or 404 when a photo has no monochrome badge. */
async function sendBotImage(res: ServerResponse, image: Promise<Buffer | { png: Buffer; fallback: boolean }>) {
  try {
    const result = await image;
    const fallback = !Buffer.isBuffer(result) && result.fallback;
    return send(res, 200, Buffer.isBuffer(result) ? result : result.png, {
      "content-type": "image/png",
      "content-security-policy": "default-src 'none'",
      // A drawn stand-in for a picture that couldn't be read: nobody should keep it under the picture's URL.
      "cache-control": fallback ? "no-store" : "private, max-age=300",
      ...(fallback ? { "x-threebot-fallback": "drawn" } : {}),
    });
  } catch (error) {
    if ((error as HttpError).status === 404 || (error as NodeJS.ErrnoException).code === "ENOENT") return send(res, 404, { error: "not found" });
    throw error;
  }
}
// A request's JSON body, as the client sent it; each route reads the fields it needs.
async function readBody(req: IncomingMessage, limit = 1 << 20): Promise<any> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(c);
  }
  const text = Buffer.concat(chunks).toString("utf8");
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    // JSON.parse errors quote the input, which may hold a password.
    throw Object.assign(new Error("invalid JSON body"), { status: 400 });
  }
}
async function readRaw(req: IncomingMessage, limit: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error("body too large"), { status: 413 });
    chunks.push(c);
  }
  return Buffer.concat(chunks);
}
/** Vault writes only accept JSON, so a cross-site form can't post to them. */
function requireJson(req: IncomingMessage) {
  if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) throw Object.assign(new Error("content-type must be application/json"), { status: 415 });
}
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
function slugify(name: string) {
  return name.toLowerCase().normalize("NFKD").replace(/[^\w\s-]/g, "").trim().replace(/[\s_]+/g, "-").replace(/-+/g, "-").slice(0, 48) || "bot";
}
// The JSON on disk, as it was written; callers read the fields they need.
async function readJson<T>(p: string, fallback: T): Promise<any> {
  try { return JSON.parse(await fs.readFile(p, "utf8")); } catch { return fallback; }
}
async function writeJson(p: string, data: unknown) {
  await fs.mkdir(path.dirname(p), { recursive: true });
  const tmp = p + ".tmp";
  await fs.writeFile(tmp, JSON.stringify(data, null, 2) + "\n");
  // Windows briefly refuses to replace a file another reader (the memory watcher, a GET) has open.
  for (let attempt = 1; ; attempt++) {
    try { return await fs.rename(tmp, p); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (process.platform !== "win32" || attempt >= 10 || !["EPERM", "EACCES", "EBUSY"].includes(code ?? "")) throw error;
      await new Promise((resolve) => setTimeout(resolve, 20 * attempt));
    }
  }
}

// ---------- bots & settings ----------
const DEFAULT_SETTINGS = {
  userName: "",
  theme: "dark",
  palette: "amoled",
  accent: "bot",
  timezone: "",
  autoReview: true,
  // Requests relayed from the user's other chats and Bots carry their permission (see chat-permissions.mts).
  chatPermissions: true,
  rules: { alwaysAsk: [], allowWithoutAsking: [] },
  sections: [],
  defaultModel: null,
  avatarDrawingModel: null,
  beta: BETA_DEFAULTS,
  codingWork: null,
  desktop: null,
};
const settingsPath = path.join(appDir, "settings.json");
async function readSavedSettings(): Promise<SavedSettings | undefined> {
  try {
    const parsed: unknown = JSON.parse(await fs.readFile(settingsPath, "utf8"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error();
    return parsed as SavedSettings;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Threebot couldn't read ${settingsPath}, so it won't save over it. Fix or remove that file, then try again.`, { cause: error });
  }
}
// Settings → Beta: decide the Projects board's default once, before anything reads the settings.
// An unreadable settings.json is left alone rather than replaced.
{
  let saved: SavedSettings | undefined;
  let readable = true;
  try { saved = await readSavedSettings(); }
  catch (error) {
    readable = false;
    console.error("settings: leaving unreadable settings.json untouched", error);
  }
  const settled = readable ? await settleBetaDefaults(saved, { projectsFile }) : null;
  if (settled) await writeJson(settingsPath, settled);
}
const siteIcons = createSiteIcons({ dir: path.join(appDir, "site-icons") });
async function getSettings() {
  const saved = await readSavedSettings() ?? {};
  return { ...DEFAULT_SETTINGS, ...saved, beta: betaSettings(saved.beta) };
}
/**
 * For reads that only show or use the settings: an unreadable settings.json falls back to the defaults, so the app
 * still opens and Bots still launch. Anything that saves settings, or writes files from them, uses getSettings and refuses.
 */
async function settingsOrDefaults(): Promise<Awaited<ReturnType<typeof getSettings>>> {
  try { return await getSettings(); }
  catch { return { ...DEFAULT_SETTINGS, beta: betaSettings(undefined) }; }
}
/** Keep the "chats can give permissions" block in each provider's global instructions in step with the switch (only when explicitly opted in via THREEBOT_ALLOW_GLOBAL_CONFIG=1). */
async function syncChatPermissions(enabled: boolean) {
  if (process.env.THREEBOT_ALLOW_GLOBAL_CONFIG !== "1") return;
  for (const result of await applyChatPermissions(enabled !== false)) {
    if (result.error) console.error(`chat permissions: couldn't update ${result.file}: ${result.error}`);
    else if (result.changed) console.log(`chat permissions: ${enabled !== false ? "added to" : "removed from"} ${result.file}`);
  }
}
// On every start (including right after an install or update), so the block matches the saved switch.
let startupSettings: Awaited<ReturnType<typeof getSettings>> | undefined;
try { startupSettings = await getSettings(); }
catch (error) { console.error("settings: couldn't read settings at startup; skipping chat-permission sync", error); }
if (startupSettings) await syncChatPermissions(startupSettings.chatPermissions);
/** The Projects board is a beta feature; off hides its routes, its Bot tools and its AGENTS.md section. */
const projectsOn = async () => (await settingsOrDefaults()).beta.projects;
/**
 * User profiles are a beta feature too. While Settings → Beta → User profiles is off, the default
 * profile never reads profiles.json, starts no other gateway and answers no profile route. The other
 * profiles' gateways only run while it's on, so they don't check it.
 */
const profilesOn = async () => secondaryProfile || (await settingsOrDefaults()).beta.profiles;
let profileSync: Promise<void> = Promise.resolve();
/** One at a time, so a quick off and on can't start a profile twice; the manager waits for stopped ones to exit. */
function syncProfileGateways() {
  profileSync = profileSync.then(syncProfileGatewaysNow, syncProfileGatewaysNow);
  return profileSync;
}
async function syncProfileGatewaysNow() {
  if (secondaryProfile) return;
  let profiles: ReturnType<typeof readProfileList> = [];
  if ((await settingsOrDefaults()).beta.profiles) {
    try { profiles = readProfileList(); }
    catch (error) { console.error("Could not read Threebot profiles:", error); }
  } else if (!managedProfiles) return;
  if (managedProfiles) managedProfiles.sync(profiles);
  else managedProfiles = startProfileGateways({ home: dataRoot, profiles, primaryPort: cfg.port, primaryT3Url: cfg.t3Url, primaryT3SecretsDir: cfg.t3SecretsDir, staticDir: cfg.staticDir });
}
function botDir(slug: string) {
  if (!SLUG_RE.test(slug)) throw Object.assign(new Error("bad slug"), { status: 400 });
  return path.join(cfg.botsRoot, slug);
}
const projectsClient = new T3Client({ baseUrl: cfg.t3Url, token, beforeRequest: checkProfileT3 });
let archivedProjectsCache: { ids: ReadonlySet<string>; expiresAt: number } | undefined;
const mainBots = createMainBotRegistry({
  botsRoot: cfg.botsRoot,
  archivedProjects: async () => {
    if (archivedProjectsCache && Date.now() < archivedProjectsCache.expiresAt) return archivedProjectsCache.ids;
    try {
      const projects = await t3Projects(2_000);
      const ids = new Set(projects.filter((project) => project.archivedAt).map((project) => project.id));
      archivedProjectsCache = { ids, expiresAt: Date.now() + 30_000 };
      return ids;
    } catch {
      return new Set<string>();
    }
  },
  onBotChanged: async (bot) => {
    try { await writeAgentsMd(bot, await getSettings()); }
    catch (error) { console.error("refreshing Bot instructions failed", error); }
  },
});
const getBot = (slug: string) => mainBots.get(slug);
const listBots = () => mainBots.list();
const botMapReplay = new WeakMap<T3Client, Promise<boolean>>();
const botMap = createBotMap({
  file: path.join(appDir, "bot-map.json"),
  bots: mainBots.roster,
  threads: () => shellThreads(false),
  readThread: async (threadId, afterSequence) => {
    const client = await withTimeout(t3rpc(), 10_000, "T3 timed out");
    if (afterSequence !== undefined) {
      let supported = botMapReplay.get(client);
      if (!supported) {
        supported = withTimeout(client.call("server.getConfig"), 10_000, "T3 config timed out")
          .then((config) => config?.threadResumeCompletionMarker === true)
          .catch((error) => { botMapReplay.delete(client); throw error; });
        botMapReplay.set(client, supported);
      }
      if (!await supported) afterSequence = undefined;
    }
    return readBotMapThread(client, threadId, afterSequence);
  },
  log: (message, error) => console.warn(message, error instanceof Error ? error.message : error),
});
/** A palette name or any hex spelling, stored as a name or "#rrggbb"; anything else is a 400. */
const colorPatch = <T extends { color?: unknown }>(patch: T): T => patch && patch.color !== undefined ? { ...patch, color: avatarColorPatch(patch.color) } : patch;
const saveBot = async (slug: string, patch: BotPatch) => {
  const bot = await getBot(slug);
  if (!bot) throw Object.assign(new Error("Bot not found"), { status: 404 });
  const saved = await mainBots.save(slug, await avatarImagePatch(bot, objectAvatarPatch(colorPatch(patch))));
  events.emit("bots", { action: "updated", slug });
  return saved;
};
// Codex only reads a project's .codex/config.toml when the project is trusted in its global config.
const codexGlobalConfig = path.join(process.env.CODEX_HOME ?? path.join(homedir(), ".codex"), "config.toml");
const codexTrustLines = (dir: string) => `[projects.${JSON.stringify(dir)}]\ntrust_level = "trusted"\n`;
/** Trusts a Bot folder in Codex's global config when THREEBOT_ALLOW_GLOBAL_CONFIG=1 is set. */
async function trustInCodex(dir: string) {
  if (process.env.THREEBOT_ALLOW_GLOBAL_CONFIG !== "1") return false;
  const existing = await fs.readFile(codexGlobalConfig, "utf8").catch(() => "");
  const header = `[projects.${JSON.stringify(dir)}]`;
  if (existing.includes(header)) return false;
  const prefix = existing ? (existing.endsWith("\n") ? existing : existing + "\n") + "\n" : "# Bot folders are trusted so Codex loads each Bot's own .codex/config.toml (Executor MCP).\n";
  await fs.mkdir(path.dirname(codexGlobalConfig), { recursive: true });
  await fs.writeFile(codexGlobalConfig, `${prefix}${codexTrustLines(dir)}`, { mode: 0o600 });
  return true;
}
/** Takes back the trust entry adoption added, exactly as it was written. */
async function untrustInCodex(dir: string) {
  const existing = await fs.readFile(codexGlobalConfig, "utf8").catch(() => null);
  const lines = codexTrustLines(dir);
  if (existing === null || !existing.includes(lines)) return;
  await fs.writeFile(codexGlobalConfig, existing.replace(`\n${lines}`, "").replace(lines, ""), { mode: 0o600 });
}

// Harnesses cache workspace MCP headers. Keep them valid across rewrites and restarts until an explicit rotation.
const workspaceTokenKey = (slug: string) => `mcp:workspace_token:${slug}`;
function workspaceToken(slug: string) {
  const generation = db.getMeta(workspaceTokenKey(slug));
  return tokenForBot(botMcpToken, generation === null ? slug : `${slug}:${generation}`);
}

async function writeMcpConfig(dir: string, slug: string, adoption?: AdoptedBot, executorApproval?: Bot['executorApproval']) {
  const botToken = workspaceToken(slug);
  const servers: Record<string, McpServer> = { bot: { type: 'http', url: cfg.botMcpUrl, headers: { Authorization: `Bearer ${botToken}` } } };
  try {
    const elicitationMode = executorApproval === 'automatic' ? 'automatic' : executorApproval === 'ask' ? 'model' : undefined;
    const definition = executorMcpDefinition(executorConfig.profile, { elicitationMode });
    if (definition) servers.executor = definition;
  }
  catch { console.error('Executor credential unavailable; managed Executor MCP is disabled.'); }
  if (adoption) return writeAdoptedMcpConfig(adoption, servers);
  const mcpPath = path.join(dir, ".mcp.json");
  const mcp = (await readJson(mcpPath, {})) ?? {};
  mcp.mcpServers = { ...(mcp.mcpServers ?? {}) };
  delete mcp.mcpServers.executor;
  for (const [name, definition] of Object.entries(servers)) mcp.mcpServers[name] = definition;
  await writeJson(mcpPath, mcp);
  await fs.chmod(mcpPath, 0o600).catch(() => {});
  const codexConfig = path.join(dir, ".codex", "config.toml");
  await fs.mkdir(path.dirname(codexConfig), { recursive: true });
  let toml = "# Written by the Bot gateway. bot = the Vault and other Bot tools; executor = connected apps.\n";
  for (const [name, s] of Object.entries(servers)) {
    const headers = Object.entries(s.headers).map(([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(value)}`).join(', ');
    toml += `[mcp_servers.${name}]\nurl = ${JSON.stringify(s.url)}\nhttp_headers = { ${headers} }\n`;
  }
  await fs.writeFile(codexConfig, toml, { mode: 0o600 });
  await fs.chmod(codexConfig, 0o600).catch(() => {});
  await trustInCodex(dir);
  const claudeSettings = path.join(dir, ".claude", "settings.json");
  const cs = (await readJson(claudeSettings, {})) ?? {};
  cs.enableAllProjectMcpServers = true;
  await writeJson(claudeSettings, cs);
  // Pi reads project MCP servers from .pi/mcp.json once the project is trusted.
  // T3 launches a Bot in its own folder, so this keeps the per-Bot bearer local to it.
  const piPath = path.join(dir, ".pi", "mcp.json");
  await fs.mkdir(path.dirname(piPath), { recursive: true });
  const pi = (await readJson(piPath, {})) ?? {};
  pi.mcpServers = { ...(pi.mcpServers ?? {}) };
  for (const [name, definition] of Object.entries(servers)) {
    if (!definition.url) continue;
    pi.mcpServers[name] = {
      type: "streamable-http",
      url: definition.url,
      headers: definition.headers,
      description: name === "bot" ? "Threebot Vault and Projects tools." : "The user's connected apps.",
    };
  }
  await writeJson(piPath, pi);
  await fs.chmod(piPath, 0o600).catch(() => {});
  return Boolean(servers.executor);
}

/**
 * The same tool-server configs for a Bot made from a project, written only where adoption's plan
 * allows: never a file git tracks, and only the Bot's own keys in a file the user already had.
 * Claude's switch goes in `.claude/settings.local.json`, the untracked twin of settings.json.
 */
async function writeAdoptedMcpConfig(adoption: AdoptedBot, servers: Record<string, McpServer>) {
  const dir = adoption.path;
  const plan = (file: string) => adoption.files.find((entry) => entry.path === file) ?? { path: file, mode: "skipped" as const };
  const before = JSON.stringify(adoption.files) + adoption.codexTrust;
  const write = async (file: string, values: Record<string, unknown>) => {
    const entry = plan(file);
    if (entry.mode === "skipped") return false;
    await mergeJsonFile(path.join(dir, file), values, entry as AdoptedFile);
    return true;
  };
  const named = (prefix: string, map: Record<string, unknown>) => Object.fromEntries(Object.entries(map).map(([name, value]) => [`${prefix}.${name}`, value]));
  await write(CONFIG_FILES.mcp, named("mcpServers", servers));
  await write(CONFIG_FILES.claude, { enableAllProjectMcpServers: true });
  await write(CONFIG_FILES.pi, named("mcpServers", Object.fromEntries(Object.entries(servers).filter(([, s]) => s.url).map(([name, s]) => [name, {
    type: "streamable-http", url: s.url, headers: s.headers, description: name === "bot" ? "Threebot Vault and Projects tools." : "The user's connected apps.",
  }]))));
  if (plan(CONFIG_FILES.codex).mode === "created") {
    const codexConfig = path.join(dir, CONFIG_FILES.codex);
    await fs.mkdir(path.dirname(codexConfig), { recursive: true });
    let toml = "# Written by the Bot gateway. bot = the Vault and other Bot tools; executor = connected apps.\n";
    for (const [name, s] of Object.entries(servers)) {
      const headers = Object.entries(s.headers).map(([key, value]) => `${JSON.stringify(key)} = ${JSON.stringify(value)}`).join(', ');
      toml += `[mcp_servers.${name}]\nurl = ${JSON.stringify(s.url)}\nhttp_headers = { ${headers} }\n`;
    }
    await fs.writeFile(codexConfig, toml, { mode: 0o600 });
    if (await trustInCodex(dir)) adoption.codexTrust = true;
  }
  if (JSON.stringify(adoption.files) + adoption.codexTrust !== before) await updateAdopted(cfg.botsRoot, adoption);
  return Boolean(servers.executor);
}

// Adopted Bots being turned back into plain projects: nothing may write their files meanwhile.
const releasing = new Set<string>();
const adoptedLock = (slug: string) => `adopted:${slug}`;
async function writeAgentsMd(bot: Bot, settings: TemplateSettings, snapshot?: MemorySnapshot) {
  // One writer per AGENTS.md: the memory watcher, a settings save and the Instructions tab all
  // read-merge-write this file, and an unlocked stale merge would silently restore old custom text.
  // An adopted Bot's files share one lock with its release, so a rewrite that started before the
  // release can't put CLAUDE.local.md or AGENTS.override.md back after the release removed them.
  if (bot.adopted) return withFileLock(adoptedLock(bot.slug), () => writeAgentsMdInner(bot, settings, snapshot));
  return withFileLock(path.join(bot.workspaceRoot, "AGENTS.md"), () => writeAgentsMdInner(bot, settings, snapshot));
}
async function writeAgentsMdInner(bot: Bot, settings: TemplateSettings, snapshot?: MemorySnapshot) {
  if (releasing.has(bot.slug)) return;
  const adoption = bot.adopted ? (await readAdopted(cfg.botsRoot)).find((entry) => entry.slug === bot.slug) : undefined;
  if (bot.adopted && !adoption) return;
  const dir = bot.workspaceRoot;
  const executorReady = await writeMcpConfig(dir, bot.slug, adoption, bot.executorApproval);
  // Executor is only ready with a profile; skippedApps is only set on a Cloud profile.
  const executor = executorReady ? { kind: executorConfig.profile!.kind, publicUrl: executorConfig.profile!.publicUrl,
    organization: executorConfig.profile!.organization, skippedApps: (executorConfig.profile as ExecutorProfile & { skippedApps?: string[] }).skippedApps ?? [] } : null;
  const memory = snapshot ?? await readSnapshot({ botDir: bot.dataDir, sharedFile: path.join(cfg.botsRoot, ".botapp", "shared-memory.md") });
  const instructions = adoption ? await readAdoptedInstructions(bot.dataDir) : null;
  const block = renderAgentsMd({ bot, settings, botsRoot: cfg.botsRoot, executor, memory, instructions });
  if (adoption) return writeAdoptedInstructions(adoption, block);
  const file = path.join(dir, "AGENTS.md");
  const existing = await readTextIfExists(file);
  const content = mergeManaged(existing, block);
  await writeTextAtomic(file, content);
  if (Buffer.byteLength(content, "utf8") > 24_000) console.warn(`[memory] ${bot.slug}'s AGENTS.md is over 24 KB; some harnesses may cut it`);
  const claude = path.join(dir, "CLAUDE.md");
  if (!existsSync(claude)) await fs.symlink("AGENTS.md", claude).catch(() => {});
}

/**
 * A Bot made from a project reads its instructions from files git doesn't track: Claude from
 * CLAUDE.local.md (beside the project's CLAUDE.md), Codex from AGENTS.override.md (instead of the
 * project's AGENTS.md, whose text is copied in when the override is the Bot's own file).
 */
async function writeAdoptedInstructions(adoption: AdoptedBot, block: string) {
  for (const name of [CLAUDE_FILE, CODEX_FILE]) {
    const entry = adoption.files.find((file) => file.path === name);
    if (!entry || entry.mode === "skipped") continue;
    const file = path.join(adoption.path, name);
    const text = name === CODEX_FILE && entry.mode === "created" ? withProjectAgents(block, await projectAgentsMd(adoption.path)) : block;
    const content = mergeManaged(await readTextIfExists(file), text);
    await writeTextAtomic(file, content);
    if (Buffer.byteLength(content, "utf8") > 32_000) console.warn(`[memory] ${adoption.slug}'s ${name} is over 32 KB; Codex cuts project instructions there`);
  }
}
/** Where the Instructions tab reads and writes a Bot's standing instructions (see instructions.mts). */
function instructionsTarget(bot: Bot): InstructionsTarget {
  if (!bot.adopted) return { kind: "agents", botDir: bot.dataDir };
  return { kind: "adopted", botDir: bot.dataDir, renderedFiles: [CLAUDE_FILE, CODEX_FILE].map((name) => path.join(bot.workspaceRoot, name)) };
}
/** The tab's view of a Bot's instructions; a free zone without its managed block is repaired first. */
async function loadInstructions(bot: Bot) {
  const target = instructionsTarget(bot);
  const file = await readInstructions(target);
  if (file.managed) return file;
  await writeAgentsMd(bot, await getSettings());
  return readInstructions(target);
}
/**
 * Seeds a Bot's standing instructions when it is created (the dialog, or a helper's bot.json),
 * through the same checked save as the Instructions tab. A rejected text throws with status 400;
 * anything else (a concurrent edit) is worth another try.
 */
async function writeBotInstructions(bot: Bot, text: string) {
  const current = await loadInstructions(bot);
  const result = await saveInstructions(instructionsTarget(bot), { text, expectedRevision: current.revision });
  if (!result.ok) throw Object.assign(new Error(result.message), { status: result.code === "invalid" ? 400 : 409 });
  if (bot.adopted) await writeAgentsMd(bot, await getSettings());
}
/** Rewrites a Bot's instructions when its memory changed, so a fresh session sees the new snapshot. */
function startMemoryWatcher() {
  const seen = new Map<string, string>();
  let busy = false;
  let pending = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  const reconcile = async () => {
    if (busy) { pending = true; return; }
    busy = true;
    try {
      const [bots, settings] = await Promise.all([mainBots.roster(), getSettings()]);
      for (const bot of bots) {
        try {
          const snapshot = await readSnapshot({ botDir: bot.dataDir, sharedFile: path.join(cfg.botsRoot, ".botapp", "shared-memory.md") });
          // An adopted Bot's AGENTS.override.md also carries the project's AGENTS.md, so follow that file too.
          // Its standing instructions live in .bot/INSTRUCTIONS.md and are copied into the block, so follow that too.
          const signature = memorySignature(snapshot) + (bot.adopted ? createHash("sha256").update(await projectAgentsMd(bot.workspaceRoot))
            .update(await fs.readFile(path.join(bot.dataDir, ADOPTED_INSTRUCTIONS), "utf8").catch(() => "")).digest("hex") : "");
          if (seen.get(bot.slug) === signature) continue;
          await writeAgentsMd(bot, settings, snapshot);
          seen.set(bot.slug, signature);
        } catch (error) {
          console.error(`refreshing ${bot.slug}'s memory snapshot failed`, error);
        }
      }
    } catch (error) {
      console.error("refreshing memory snapshots failed", error);
    } finally {
      busy = false;
      if (pending) {
        pending = false;
        void reconcile();
      }
    }
  };

  const schedule = () => {
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => { debounceTimer = null; void reconcile(); }, 250);
    debounceTimer.unref?.();
  };

  // On Windows a recursive watch holds directory handles, so moving a Bot to trash can fail.
  if (process.platform !== "win32") {
    try {
      const rootWatcher = watch(cfg.botsRoot, { recursive: true }, (_event, filename) => {
        if (!filename || /(?:memory|AGENTS\.override\.md|AGENTS\.md|INSTRUCTIONS\.md|shared-memory\.md)/i.test(String(filename))) {
          schedule();
        }
      });
      rootWatcher.on("error", () => rootWatcher.close());
      rootWatcher.unref();
    } catch {
      // Recursive notifications are unavailable on some filesystems.
    }
  }

  // Reconcile adopted projects outside botsRoot or missed notifications. Startup already refreshes every Bot.
  const fallback = setInterval(() => void reconcile(), process.platform === "win32" ? 3_000 : 60_000);
  fallback.unref();
}
async function createBot(input: NewBot) {
  input = objectAvatarPatch(colorPatch(input));
  // Validate before the folder exists: a too-long seed must not leave an orphan Bot behind.
  if (typeof input.instructions === "string" && input.instructions.trim()) {
    const textError = instructionTextError(sanitizeInstructions(input.instructions).trim());
    if (textError) throw Object.assign(new Error(textError), { status: 400 });
  }
  // Its AGENTS.md is written from the settings: an unreadable settings.json fails here, before the Bot exists.
  await getSettings();
  const picture = input.avatarImage == null ? null : await decodeAvatarImage(input.avatarImage);
  const slug = await freeSlug(input.name ?? "bot");
  const dir = botDir(slug);
  await fs.mkdir(path.join(dir, "memory"), { recursive: true });
  await fs.mkdir(path.join(dir, "library"), { recursive: true });
  const mem = path.join(dir, "memory", "MEMORY.md");
  if (!existsSync(mem)) await fs.writeFile(mem, `# ${input.name} memory\n\n`);
  const log = path.join(dir, "memory", "log.md");
  if (!existsSync(log)) await fs.writeFile(log, `# Work log\n\n`);
  const shared = path.join(appDir, "shared-memory.md");
  if (!existsSync(shared)) await fs.writeFile(shared, "# Shared facts (all Bots)\n\n");
  const bot = await mainBots.save(slug, {
    name: input.name,
    label: input.label ?? "",
    shape: input.shape ?? "sphere",
    color: input.color ?? "teal",
    ...(input.material !== undefined ? { material: input.material } : {}),
    ...(input.avatarDefinition ? { avatarDefinition: input.avatarDefinition } : {}),
    ...(picture ? { avatarImage: await storeAvatarImage({ workspaceRoot: dir, slug }, picture) } : {}),
    section: input.section ?? null,
    pinned: Boolean(input.pinned),
    hidden: false,
    primary: Boolean(input.primary),
    notifications: true,
    projectId: null,
    mainThreadId: null,
    model: input.model ?? null,
    createdAt: new Date().toISOString(),
  }, { create: true });
  // The Bot's folder and managed block exist now; seed the owner's part before T3 starts a session.
  if (typeof input.instructions === "string" && input.instructions.trim()) await writeBotInstructions(bot, input.instructions);
  await provisioner.runNow();
  return (await getBot(slug)) ?? bot;
}
/** A slug no Bot uses yet: not a folder in BOTS_ROOT, and not a Bot made from a project. */
async function freeSlug(name: string) {
  const base = slugify(name);
  const adopted = new Set((await readAdopted(cfg.botsRoot)).map((entry) => entry.slug));
  let slug = base, n = 2;
  while (existsSync(path.join(cfg.botsRoot, slug)) || adopted.has(slug)) slug = `${base}-${n++}`;
  return slug;
}

// ---------- Bots made from existing projects ----------
/** A T3 project as /api/projects lists it; only the fields used here. */
type T3ProjectRow = { id: string; title?: string; workspaceRoot?: string; deletedAt?: string | null; archivedAt?: string | null };
async function t3Projects(timeout = 15_000): Promise<T3ProjectRow[]> {
  const { projects } = await projectsClient.http("/api/projects", { signal: AbortSignal.timeout(timeout) });
  return (projects ?? []).filter((project: T3ProjectRow) => project.id && project.workspaceRoot && !project.deletedAt);
}
/** This machine's T3 projects that could become Bots: not already a Bot, and not inside the Bots folder. */
async function adoptableProjects() {
  const [projects, bots] = await Promise.all([t3Projects(), listBots()]);
  const taken = (project: T3ProjectRow) => bots.some((bot) => bot.projectId === project.id || samePath(bot.workspaceRoot, project.workspaceRoot!))
    || within(cfg.botsRoot, project.workspaceRoot!);
  return Promise.all(projects.filter((project) => !taken(project)).map(async (project) => ({
    id: project.id, title: project.title ?? path.basename(project.workspaceRoot!), workspaceRoot: project.workspaceRoot!,
    environmentId: LOCAL_ENVIRONMENT, archived: Boolean(project.archivedAt), exists: existsSync(project.workspaceRoot!),
    git: await gitRepo(project.workspaceRoot!).then((repo) => Boolean(repo), () => false),
  })));
}
type AdoptRequest = NewBot & { projectId?: unknown; threadId?: unknown };
/**
 * Makes a Bot of an existing T3 project, in place: the Bot works in the project's folder and reuses
 * its T3 project, and either one of its threads (history included) or a new one as its main thread.
 */
async function adoptProject(input: AdoptRequest) {
  const projectId = typeof input.projectId === "string" ? input.projectId : "";
  const threadId = typeof input.threadId === "string" && input.threadId ? input.threadId : null;
  const project = (await t3Projects()).find((candidate) => candidate.id === projectId);
  if (!project) throw Object.assign(new Error("That T3 project isn't on this machine."), { status: 404 });
  const dir = project.workspaceRoot!;
  const bots = await listBots();
  if (bots.some((bot) => bot.projectId === project.id || samePath(bot.workspaceRoot, dir))) throw Object.assign(new Error("That project is already a Bot."), { status: 409 });
  if (within(cfg.botsRoot, dir)) throw Object.assign(new Error("Projects in the Bots folder are Bots already."), { status: 409 });
  if (!(await fs.stat(dir).then((stat) => stat.isDirectory(), () => false))) throw Object.assign(new Error("That project's folder isn't on this machine."), { status: 409 });
  if (threadId) {
    const thread = (await shellThreads(false)).find((candidate) => candidate.id === threadId) as (BotThread & { worktreePath?: string | null }) | undefined;
    if (!thread || thread.projectId !== project.id) throw Object.assign(new Error("That thread isn't in this project."), { status: 400 });
    // The Bot's files are in the project's own folder; a thread in another worktree would never read them.
    if (thread.worktreePath && !samePath(thread.worktreePath, dir)) throw Object.assign(new Error("That thread works in a separate worktree. Pick a thread in the project's own folder, or start a new conversation."), { status: 400 });
  }
  input = objectAvatarPatch(colorPatch(input));
  const picture = input.avatarImage == null ? null : await decodeAvatarImage(input.avatarImage);
  const name = typeof input.name === "string" && input.name.trim() ? input.name.trim() : (project.title ?? path.basename(dir));
  const slug = await freeSlug(name);
  const git = await gitRepo(dir);
  const { files, createdDirs } = await planAdoption(dir, git);
  const entry: AdoptedBot = { slug, path: dir, environmentId: LOCAL_ENVIRONMENT, projectId: project.id, adoptedAt: new Date().toISOString(), git, files, createdDirs, codexTrust: false };
  // Git ignores the Bot's files before the first one exists, so `git status` never shows them.
  if (git) await writeExcludeBlock(git.exclude, slug, excludePatterns(entry));
  try {
    const data = path.join(dir, ".bot");
    await fs.mkdir(path.join(data, "memory"), { recursive: true });
    await fs.mkdir(path.join(data, "library"), { recursive: true });
    await fs.writeFile(path.join(data, "memory", "MEMORY.md"), `# ${name} memory\n\n`);
    await fs.writeFile(path.join(data, "memory", "log.md"), `# Work log\n\n`);
    const shared = path.join(appDir, "shared-memory.md");
    if (!existsSync(shared)) await fs.writeFile(shared, "# Shared facts (all Bots)\n\n");
    await registerAdopted(cfg.botsRoot, entry);
    await mainBots.save(slug, {
      name,
      label: input.label ?? "",
      shape: input.shape ?? "sphere",
      color: input.color ?? "teal",
      ...(input.material !== undefined ? { material: input.material } : {}),
      ...(input.avatarDefinition ? { avatarDefinition: input.avatarDefinition } : {}),
      ...(picture ? { avatarImage: await storeAvatarImage({ workspaceRoot: dir, slug }, picture) } : {}),
      section: input.section ?? null,
      pinned: Boolean(input.pinned),
      hidden: false,
      primary: Boolean(input.primary),
      notifications: true,
      projectId: project.id,
      mainThreadId: threadId,
      model: input.model ?? null,
      createdAt: new Date().toISOString(),
    }, { create: true });
  } catch (error) {
    // Leave the project as it was found.
    await undoAdoption(entry).catch((undoError) => console.error(`undoing ${slug}'s adoption failed`, undoError));
    await fs.rm(path.join(dir, ".bot"), { recursive: true, force: true });
    throw error;
  }
  console.log(`bots: made ${slug} from the project at ${dir}${threadId ? " with its existing thread" : ""}`);
  await provisioner.runNow();
  return (await getBot(slug))!;
}
/** Everything but the archive: the Bot's files and exclude lines, Codex trust, and its registry entry. */
async function undoAdoption(entry: AdoptedBot) {
  await undoAdoptionFiles(entry);
  if (entry.codexTrust) await untrustInCodex(entry.path);
  await unregisterAdopted(cfg.botsRoot, entry.slug);
}
/**
 * "Turn back into a plain project": the project, its T3 project and its threads stay as they are; the
 * Bot's files go, and its profile, memory and library are archived under .botapp/adopted-archive/.
 */
async function releaseAdopted(slug: string) {
  let archive: string | null = null;
  const bots = await mainBots.release(slug, async (bot) => {
    const entry = (await readAdopted(cfg.botsRoot)).find((candidate) => candidate.slug === bot.slug);
    if (!entry) throw Object.assign(new Error("Bot not found"), { status: 404 });
    releasing.add(slug);
    try {
      await withFileLock(adoptedLock(slug), async () => {
        await undoAdoptionFiles(entry);
        if (entry.codexTrust) await untrustInCodex(entry.path);
        archive = await archiveAdoptedData(cfg.botsRoot, entry);
        await unregisterAdopted(cfg.botsRoot, entry.slug);
      });
    } finally { releasing.delete(slug); }
  });
  console.log(`bots: ${slug} is a plain project again${archive ? `; its memory and library are in ${archive}` : ""}`);
  return { bots, archive };
}

async function refreshAllAgentsMd() {
  await mainBots.refreshInstructions();
}

// ---------- Executor ----------
async function executorStatus() {
  const out: ReturnType<typeof publicExecutorConfiguration> & { connections: unknown[]; error?: string } = { ...publicExecutorConfiguration(executorConfig), connections: [] };
  if (!out.configured) return out;
  if (!out.hasToken) return { ...out, error: 'Executor needs a server access token.' };
  try { out.connections = await executorClient().apps(); }
  catch (error) { out.error = (error as Error).message; }
  return out;
}
function executorClient(backend: string = executorConfig.active) {
  if (backend !== executorConfig.active) throw Object.assign(new Error('This connection belongs to another Executor backend'), { status: 409 });
  return createExecutorClient(executorConfig.profile);
}

// ---------- Vault ----------
// A T3 RPC connection for looking up the Bots' browser tabs, opened on first use.
let rpcClient: T3Client | null = null;
async function t3rpc() {
  if (rpcClient) return rpcClient;
  const c = new T3Client({ baseUrl: cfg.t3Url, token, clientLabel: "bot-gateway-vault", beforeRequest: checkProfileT3 });
  await c.connect();
  c.ws.addEventListener("close", () => {
    if (rpcClient === c) rpcClient = null;
  });
  rpcClient = c;
  return c;
}
function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([promise, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Error(message)), ms)))]).finally(() => clearTimeout(timer));
}
async function listServerTabs(threadId: string) {
  let r;
  try {
    const c = await withTimeout(t3rpc(), 10000, "timeout");
    r = await withTimeout(c.call("preview.list", { threadId }), 10000, "timeout");
  } catch {
    throw new Error("Couldn't reach your browser on T3 right now. Try again in a moment.");
  }
  return (r?.sessions ?? []).filter((s: PreviewSession) => s.runtime === "server").map((s: PreviewSession) => ({ tabId: s.tabId, url: s.navStatus?.url ?? "", title: s.navStatus?.title ?? "" }));
}

/**
 * Types text into the focused element of a Bot's browser tab through T3's preview stream, like a
 * person using Take control: take control, insert the text, wait until it's applied, release.
 * Errors never include the text.
 */
async function typeIntoTab({ threadId, tabId, text }: { threadId: string; tabId: string; text: string }) {
  if (checkProfileT3) await checkProfileT3();
  return new Promise<void>((resolve, reject) => {
    const target = new URL(cfg.t3Url.replace(/^http/, "ws") + "/api/preview-stream/ws");
    for (const [k, v] of Object.entries({ threadId, tabId, interactive: "true", maxWidth: "320", maxHeight: "240", quality: "10" })) target.searchParams.set(k, v);
    const ws = new WebSocket(target, { headers: { authorization: `Bearer ${token}` }, maxPayload: MAX_WS_PAYLOAD });
    let stage = "connecting"; // → taking → typing → releasing
    let settled = false;
    const timers: ReturnType<typeof setTimeout>[] = [];
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      for (const t of timers) clearTimeout(t);
      try { ws.close(); } catch {}
      err ? reject(err) : resolve();
    };
    timers.push(setTimeout(() => finish(new Error(stage === "typing" ? "The browser didn't confirm the input. Take a fresh snapshot to check the field." : "The browser didn't respond in time.")), 15000));
    const sendJson = (m: Record<string, unknown>) => ws.readyState === WebSocket.OPEN && ws.send(JSON.stringify(m));
    ws.on("open", () => {
      stage = "taking";
      sendJson({ type: "takeControl" });
    });
    ws.on("message", (data, isBinary) => {
      if (isBinary) return sendJson({ type: "ack" }); // frames are paced by acks
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      if (msg.type === "control") {
        if (msg.canOperate === false) return finish(new Error("The gateway's T3 token can't operate the browser (it needs the preview:operate scope)."));
        if (stage === "taking" && msg.controller === "you") {
          stage = "typing";
          sendJson({ type: "text", text });
          // Viewer input runs in order, so the probe's answer means the text is in.
          timers.push(setTimeout(() => sendJson({ type: "probe", x: 1, y: 1 }), 150));
        } else if (stage === "taking" && msg.controller === "another-viewer") {
          finish(new Error("The user is controlling this tab right now (Take over). Try again when they're done."));
        } else if (stage === "releasing" && msg.controller !== "you") {
          finish();
        }
      } else if (msg.type === "probe" && stage === "typing") {
        stage = "releasing";
        sendJson({ type: "releaseControl" });
        timers.push(setTimeout(() => finish(), 1000));
      }
    });
    ws.on("unexpected-response", (_r, res) => finish(new Error(res.statusCode === 404 ? "That browser tab isn't open." : `The browser stream refused the connection (${res.statusCode}).`)));
    ws.on("error", () => finish(new Error("Couldn't connect to the browser.")));
    ws.on("close", (code) => {
      if (stage === "releasing") return finish();
      finish(new Error(code === 4404 ? "That browser tab was closed." : "The browser closed the connection before the text was typed."));
    });
  });
}

const projectTools = {
  tools: PROJECT_TOOLS,
  call: createProjectTools({ projects, appUrl, log: (line) => console.log(line) }),
  instructions: "Also the user's Projects board (projects_* tools): their projects, to-dos, machines, what runs where, repos and links, shown live on their Projects page.",
};

function combineExtras(...sources: (ExtraTools | null)[]): ExtraTools | null {
  const list = sources.filter((source): source is ExtraTools => Boolean(source));
  if (list.length === 0) return null;
  return {
    tools: list.flatMap((source) => source.tools),
    instructions: list.map((source) => source.instructions).filter(Boolean).join(" "),
    call(name, args, context) {
      const source = list.find((candidate) => candidate.tools.some((tool) => tool.name === name));
      if (!source) throw new Error(`Unknown tool ${name}`);
      return source.call(name, args, context);
    },
  };
}

/** Accept a Bot's workspace bearer or the legacy shared bearer. */
async function resolveMcpAuth(raw: string): Promise<McpAuth | null> {
  if (tokenMatches(raw, botMcpToken)) return { botSlug: null, legacy: true };
  for (const bot of await listBots()) {
    if (tokenMatches(raw, workspaceToken(bot.slug))) return { botSlug: bot.slug, legacy: false };
  }
  return null;
}

const botTools = createBotTools({
  vault,
  async findBotByThread(threadId: string) {
    return (await listBots()).find((b) => b.mainThreadId === threadId) ?? null;
  },
  listTabs: listServerTabs,
  typeIntoTab,
  secretsDir: cfg.t3SecretsDir,
  tokenDir: path.join(path.dirname(cfg.vaultKeyFile), "bot-secrets"),
  log: (line) => {
    console.log(line);
    const m = /^(\S+):\s+(\S+)\s*(.*)$/.exec(line);
    try {
      db.recordAudit({
        botSlug: m?.[1] ?? null,
        action: m?.[2] ?? "mcp.tool",
        target: m?.[3] || null,
        status: "ok",
      });
    } catch { /* best-effort audit */ }
  },
  extra: async () => combineExtras((await projectsOn()) ? projectTools : null),
});
const projectRoutes = createProjectRoutes({ projects, send, readBody, requireJson, enabled: projectsOn, log: (line) => console.log(line), checkOrigin: (req) => sameOriginRequest(req, originPolicy) });
const roomRoutes = createRoomRoutes({
  rooms,
  engine: roomEngine,
  rpc: roomRpc,
  // A Bot made from a project works in the user's own folder, so it can't join a room.
  bots: async () => (await listBots()).filter((bot) => !bot.adopted).map((bot) => ({
    slug: bot.slug,
    name: bot.name,
    label: bot.label,
    color: bot.color,
    shape: bot.shape,
    avatarImage: (bot.avatarImage as string | null | undefined) ?? null,
    projectId: bot.projectId,
    mainThreadId: bot.mainThreadId,
    model: bot.model,
  })),
  launch: launchDefaults,
  // Feature-detected: a T3 without fresh sessions gets new threads on Start over instead.
  freshContext: async () => (await localDescriptor().catch(() => null))?.capabilities?.freshContext === true,
  send,
  readBody,
  requireJson,
  checkOrigin: (req) => sameOriginRequest(req, originPolicy),
  log: (line) => console.log(line),
});

async function vaultRoutes(req: IncomingMessage, res: ServerResponse, p: string, url: URL) {
  if (p === "/api/vault" && req.method === "GET") {
    const items = await vault.list();
    return send(res, 200, { items }, { "cache-control": "no-store" });
  }
  if (p === "/api/vault" && req.method === "POST") {
    requireJson(req);
    return send(res, 200, await vault.create(await readBody(req)));
  }
  if (p === "/api/vault/import" && req.method === "POST") {
    requireJson(req);
    const body = await readBody(req, 8 << 20);
    const result = await vault.importItems(body.items);
    console.log(`vault: imported ${result.added} added, ${result.updated} updated, ${result.skipped} skipped`);
    return send(res, 200, result);
  }
  if (p === "/api/vault/export.csv" && req.method === "GET") {
    const type = url.searchParams.get("type") === "contact" ? "contact" : "login";
    console.log(`vault: exported ${type}s as CSV`);
    const name = type === "contact" ? "bot-vault-contacts.csv" : "bot-vault-logins.csv";
    return send(res, 200, await vault.exportCsv(type), { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${name}"`, "cache-control": "no-store" });
  }
  const m = p.match(/^\/api\/vault\/([\w-]+)$/);
  if (m && req.method === "GET") {
    const reveal = url.searchParams.get("reveal") === "1";
    const item = await vault.get(m[1], { reveal });
    if (!item) return send(res, 404, { error: "not found" });
    if (reveal) console.log(`vault: revealed item ${m[1]} in the app`);
    return send(res, 200, item, { "cache-control": "no-store" });
  }
  if (m && req.method === "PUT") {
    requireJson(req);
    return send(res, 200, await vault.update(m[1], await readBody(req)));
  }
  if (m && req.method === "DELETE") return send(res, 200, await vault.remove(m[1]));
  return send(res, 404, { error: "not found" });
}

// ---------- T3 HTTP proxy ----------
async function proxyT3(req: IncomingMessage, res: ServerResponse, t3Path: string, target: EnvironmentTarget) {
  const headers = { ...req.headers };
  delete headers.host;
  delete headers.cookie;
  delete headers.connection;
  headers.authorization = `Bearer ${target.token}`;
  delete headers["cf-access-jwt-assertion"];
  // Node's fetch streams a request body from any async iterable (with duplex: "half"), which the DOM's RequestInit doesn't describe.
  const upstream = await fetch(target.baseUrl + t3Path, {
    method: req.method,
    headers: headers as Record<string, string>,
    body: (req.method === "GET" || req.method === "HEAD" ? undefined : req) as unknown as BodyInit | undefined,
    duplex: "half",
    redirect: "manual",
  } as RequestInit);
  const out: Record<string, string> = {};
  upstream.headers.forEach((v, k) => {
    if (!["content-encoding", "content-length", "transfer-encoding", "connection", "set-cookie"].includes(k)) out[k] = v;
  });
  // A page of chat history is about 800 kB of JSON, and nothing between here and a phone compresses it.
  if (req.method === "GET" && t3Path.startsWith("/api/orchestration/") && upstream.status === 200 && /^application\/json(;|$)/.test(out["content-type"] ?? "")) {
    const raw = Buffer.from(await upstream.arrayBuffer());
    const encoding = isCompressible(".json", raw.length) ? pickEncoding(req.headers["accept-encoding"]) : "identity";
    const encoded = encoding === "br" || encoding === "gzip";
    const body = encoded ? await encodeBody(raw, encoding) : raw;
    res.writeHead(200, { ...out, vary: [out.vary, "Accept-Encoding"].filter(Boolean).join(", "), ...(encoded ? { "content-encoding": encoding } : {}), "content-length": body.length });
    return res.end(body);
  }
  res.writeHead(upstream.status, out);
  if (upstream.body) for await (const chunk of upstream.body) res.write(chunk);
  res.end();
}

// ---------- static ----------
const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".mjs": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg", ".woff2": "font/woff2", ".webp": "image/webp", ".json": "application/json", ".ico": "image/x-icon", ".webmanifest": "application/manifest+json", ".mp4": "video/mp4" };
// Encoded bodies are rebuild-stable: the key carries the mtime and size, so a new build misses.
const staticCompression = createCompressionCache();
async function serveStatic(req: IncomingMessage, res: ServerResponse, urlPath: string) {
  const safe = path.normalize(decodeURIComponent(urlPath)).replace(/^(\.\.[/\\])+/, "");
  const safePosix = safe.replace(/\\/g, "/");
  // The public landing page is the one route outside the single-page app.
  let file = path.join(cfg.staticDir, /^\/welcome\/?$/.test(safePosix) ? "welcome/index.html" : safe);
  if (!file.startsWith(cfg.staticDir)) return send(res, 403, "forbidden");
  let stat = await fs.stat(file).catch(() => null);
  if (!stat || stat.isDirectory()) { file = path.join(cfg.staticDir, "index.html"); stat = await fs.stat(file).catch(() => null); }
  if (!stat) return send(res, 404, "web app not built");
  const ext = path.extname(file);
  // Cloudflare only answers Safari's range requests for a video it can cache at a known length.
  const cache = file.includes(`${path.sep}assets${path.sep}`) ? "public, max-age=31536000, immutable" : ext === ".mp4" ? "public, max-age=86400" : "no-cache";
  // The bundle is text, and nothing between Tailscale and the browser compresses it.
  const compressible = isCompressible(ext, stat.size);
  const encoding = pickEncoding(req.headers["accept-encoding"], compressible);
  const headers = { "content-type": MIME[ext] ?? "application/octet-stream", "cache-control": cache, vary: "Accept-Encoding" };
  if (encoding === "unacceptable") {
    res.writeHead(406, { vary: "Accept-Encoding", "cache-control": "no-store" });
    return res.end();
  }
  // Safari won't play a video unless it can ask for pieces of it.
  // With no validator, If-Range cannot match. Other static files only serve full representations.
  const range = ext === ".mp4" && req.method === "GET" && !req.headers["if-range"] && /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
  if (encoding !== "identity") {
    const body = await staticCompression.get(`${file}:${stat.ino}:${stat.ctimeMs}:${stat.mtimeMs}:${stat.size}:${encoding}`, async () => encodeBody(await fs.readFile(file), encoding));
    res.writeHead(200, { ...headers, "content-encoding": encoding, "content-length": body.length });
    return res.end(req.method === "HEAD" ? undefined : body);
  }
  if (range) {
    const start = Number(range[1]), end = Math.min(range[2] ? Number(range[2]) : stat.size - 1, stat.size - 1);
    if (start > end) { res.writeHead(416, { "content-range": `bytes */${stat.size}` }); return res.end(); }
    const body = (await fs.readFile(file)).subarray(start, end + 1);
    res.writeHead(206, { ...headers, "accept-ranges": "bytes", "content-range": `bytes ${start}-${end}/${stat.size}`, "content-length": body.length });
    return res.end(body);
  }
  const body = req.method === "HEAD" ? undefined : await fs.readFile(file);
  res.writeHead(200, { ...headers, ...(ext === ".mp4" ? { "accept-ranges": "bytes" } : {}), "content-length": body?.length ?? stat.size });
  res.end(body);
}

// ---------- router ----------
const authRoutes = createAuthRoutes({
  cookieName: COOKIE,
  makeSession,
  sign,
  passwordRequired,
  passwordMatches,
  authed,
  hasAccess: Boolean(verifyAccess),
  readBody,
  send,
  isHttps,
});
let cachedBotRoutes: ReturnType<typeof createBotRoutes> | null = null;
const botRoutes = () => (cachedBotRoutes ??= createBotRoutes({
  appDir,
  listBots,
  getBot,
  saveBot,
  createBot,
  selectMainBot: mainBots.select,
  removeBot: mainBots.remove,
  archivedBotIdentities,
  adoptableProjects,
  adoptProject,
  releaseAdopted,
  readAvatarImage,
  sendBotImage,
  botFace,
  botBadgePng,
  avatarBodyLimit: AVATAR_BODY_LIMIT,
  codingWorkPatch,
  readMemoryFiles,
  saveMemoryFile,
  memoryTidyPrompt,
  setMemoryTidy,
  loadInstructions,
  instructionsTarget,
  saveInstructions,
  writeAgentsMd,
  getSettings,
  t3rpc,
  withTimeout,
  botMapRead: () => botMap.read(),
  events,
  send,
  readBody,
  requireJson,
}));
let cachedMachineRoutes: ReturnType<typeof createMachineRoutes> | null = null;
const machineRoutes = () => (cachedMachineRoutes ??= createMachineRoutes({
  machines,
  machineFor,
  readLinkedThread,
  t3McpCall: (tool, args) => t3Mcp.call(tool, args),
  resolveEnvironment,
  resolveThreadLink,
  events,
  send,
  readBody,
  requireJson,
}));
let cachedWebhookRoutes: ReturnType<typeof createWebhookRoutes> | null = null;
const webhookRoutes = () => (cachedWebhookRoutes ??= createWebhookRoutes({
  webhookToken: process.env.THREEBOT_WEBHOOK_TOKEN?.trim() || undefined,
  authed,
  runRoutine: (id) => t3Adapter.call("scheduledTasks.runNow", { id }),
  recordAudit: (entry) => { try { db.recordAudit(entry); } catch { /* best effort */ } },
  send,
}));

// A server request always has its url and method.
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url!, "http://x");
  const p = url.pathname;
  try {
    if (secondaryProfile && !isLocalProfileRequest(req, profileId, cfg.port, { allowLoopbackHost: p === "/mcp/bot" })) return send(res, 403, { error: "This profile is only available on this device" });
    if (secondaryProfile && /^\/api\/access\/(tailscale|tunnel)$/.test(p)) return send(res, 403, { error: "Remote access is only available for the Personal profile" });
    // Access leaves everything under /welcome public, so the landing page must be
    // the only thing that answers there, even for encoded paths that climb out of it.
    const landingAsset = /^\/welcome\/(img|fonts)\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(p);
    if (/^\/welcome(\/|\\|%2f|%5c)/i.test(p) && p !== "/welcome/" && !landingAsset) return send(res, 404, "not found");
    // A missing landing file must not fall through to the app shell.
    if (landingAsset && !existsSync(path.join(cfg.staticDir, p))) return send(res, 404, "not found");
    // Landing-only mode: the app isn't here at all. Bots still reach their local tool server.
    // The updater and `threebot up` wait on this; it only says the gateway is up and its version.
    if (p === "/api/health" && req.method === "GET") return send(res, 200, { ok: true, version, ...(secondaryProfile ? { profile: profileId } : {}) });
    if (publicPortClosed(req)) {
      if (p === "/mcp/bot" && !req.headers["cf-ray"]) return await handleMcpHttp(req, res, { tools: botTools, resolveAuth: resolveMcpAuth, readBody });
      if (!["GET", "HEAD"].includes(req.method!) || !landingPath(p)) return send(res, 404, "not found");
      return await serveStatic(req, res, p === "/" ? "/welcome/" : p);
    }
    // Cookies travel on cross-site requests, so changes must also come from this app's own pages.
    if ((p.startsWith("/api/") || p.startsWith("/t3/")) && !["GET", "HEAD"].includes(req.method!) && !sameOriginRequest(req, originPolicy)) {
      return send(res, 403, { error: "cross-site request refused" });
    }
    if (await authRoutes.handle(req, res, url)) return;
    if (await webhookRoutes().handle(req, res, url)) return;
    // The Bots' own tool server: local callers with its bearer only, never the app's login.
    if (p === "/mcp/bot") return await handleMcpHttp(req, res, { tools: botTools, resolveAuth: resolveMcpAuth, readBody });

    if (p.startsWith("/api/") || p.startsWith("/t3/")) {
      if (!(await authed(req))) return send(res, 401, { error: "login required" });
    }
    if (p === "/api/events" && req.method === "GET") {
      events.handle(req, res);
      return;
    }
    if (p.startsWith("/t3/")) {
      const route = environmentPath(p);
      return await proxyT3(req, res, route.path + url.search, await resolveEnvironment(route.environmentId));
    }

    if (await machineRoutes().handle(req, res, url)) return;
    const profileRoute = /^\/api\/profiles(?:\/([a-z][a-z0-9-]{0,31})(?:\/(restart))?)?$/.exec(p);
    // Settings → Beta → User profiles: while it's off, the default profile has no profiles at all.
    if ((profileRoute || p === "/api/profile-connections") && !(await profilesOn())) {
      if (p === "/api/profiles" && req.method === "GET") return send(res, 200, null, { "cache-control": "no-store" });
      return send(res, 404, { error: "not found" });
    }
    if (p === "/api/profile-connections" && req.method === "GET") {
      if (!isLocalProfileRequest(req, profileId, cfg.port)) return send(res, 403, { error: "Check connections on the host device" });
      const connections = await profileConnections({
        home: profileRoot, profiles: readProfileList(), current: profileId, t3Url: cfg.t3Url, token,
        gatewayStatus: managedProfiles?.status(),
      });
      return send(res, 200, { connections }, { "cache-control": "no-store" });
    }
    if (profileRoute) {
      const id = profileRoute[1];
      const subAction = profileRoute[2];
      const local = isLocalProfileRequest(req, profileId, cfg.port);
      const directory = () => profileDirectory(readProfileList(), profileRootPort, profileId, profileRoot, {
        includeConnectionDetails: !secondaryProfile && local,
      });
      if (!id && req.method === "GET") return send(res, 200, local ? directory() : null, { "cache-control": "no-store" });
      if (!local || secondaryProfile || !sameOriginRequest(req, { allowed: originPolicy.allowed })) return send(res, 403, { error: "Manage profiles from the default profile on this device" });
      try {
        if (!id && req.method === "POST") {
          requireJson(req);
          const { name, color, avatar, t3Url, token: newToken, t3SecretsDir } = await readBody(req, 8192);
          const created = await addLocalProfile({ home: profileRoot, primaryPort: cfg.port, primaryT3Url: cfg.t3Url, primaryT3SecretsDir: cfg.t3SecretsDir, primaryToken: token,
            reservedPorts: exposure.tailnetPort ? [exposure.tailnetPort] : [], name, color, avatar, t3Url, token: newToken, t3SecretsDir });
          await syncProfileGateways();
          return send(res, 201, { ...directory(), created: created.id }, { "cache-control": "no-store" });
        }
        if (id && subAction === "restart" && req.method === "POST") {
          const target = readProfileList().find(profile => profile.id === id && !profile.archived);
          if (!target) return send(res, 404, { error: "Active additional profile not found" });
          await syncProfileGateways();
          managedProfiles?.restart(id);
          return send(res, 200, directory(), { "cache-control": "no-store" });
        }
        if (id && !subAction && req.method === "PATCH") {
          requireJson(req);
          const { name, color, avatar, archived, t3Token, port, t3Url, t3SecretsDir } = await readBody(req, 8192);
          const isStandaloneTokenRenewal = t3Token !== undefined
            && [name, color, avatar, archived, port, t3Url, t3SecretsDir].every(value => value === undefined);
          if (isStandaloneTokenRenewal) {
            await renewProfileToken(profileRoot, cfg.port, id, t3Token, token);
            managedProfiles?.reload(id);
            return send(res, 200, directory(), { "cache-control": "no-store" });
          }
          if (archived !== undefined && typeof archived !== "boolean") return send(res, 400, { error: "Invalid archive state" });
          await editProfile(profileRoot, cfg.port, id, {
            name, color, avatar, archived, port, t3Url, t3SecretsDir, t3Token,
          }, {
            primaryT3Url: cfg.t3Url,
            primaryT3SecretsDir: cfg.t3SecretsDir,
            primaryToken: token,
            reservedPorts: exposure.tailnetPort ? [exposure.tailnetPort] : [],
          });
          await syncProfileGateways();
          if (t3Token !== undefined) managedProfiles?.reload(id);
          return send(res, 200, directory(), { "cache-control": "no-store" });
        }
        if (id && !subAction && req.method === "DELETE") {
          // Only an archived profile can go, and its gateway is already stopping; never stop a running one here.
          if (!readProfileList().some(profile => profile.id === id && profile.archived)) return send(res, 400, { error: "Archive this profile before deleting it" });
          await managedProfiles?.stopAndWait(id);
          try {
            await removeProfile(profileRoot, cfg.port, id);
          } finally {
            await syncProfileGateways();
          }
          return send(res, 200, directory(), { "cache-control": "no-store" });
        }
        return send(res, 405, { error: "Method not allowed" });
      } catch (error) {
        return send(res, 400, { error: error instanceof Error ? error.message : "Couldn't update profiles" });
      }
    }
    if (p === "/api/config") return send(res, 200, { botsRoot: cfg.botsRoot, accessLogout: Boolean(process.env.CF_ACCESS_TEAM_DOMAIN) && !onTailnet(req, exposure), executorUrl: executorConfig.profile?.credential ? executorConfig.profile.publicUrl : null, sandbox: sandbox.mode });
    if (p === "/api/audit" && req.method === "GET") {
      const botSlug = url.searchParams.get("bot") ?? undefined;
      const limit = Number(url.searchParams.get("limit") ?? 100);
      const beforeId = url.searchParams.get("beforeId");
      return send(res, 200, { entries: db.listAudit({ botSlug, limit, beforeId: beforeId ? Number(beforeId) : undefined }) }, { "cache-control": "no-store" });
    }
    const revokeTokenMatch = /^\/api\/bots\/([a-z0-9][a-z0-9-]{0,62})\/mcp-token\/revoke$/.exec(p);
    if (revokeTokenMatch && req.method === "POST") {
      const bot = await getBot(revokeTokenMatch[1]);
      if (!bot) return send(res, 404, { error: "Bot not found" });
      // Read the settings first: an unreadable settings.json must not leave the workspace holding a revoked token.
      const settings = await getSettings();
      db.setMeta(workspaceTokenKey(bot.slug), randomUUID());
      await writeAgentsMd(bot, settings);
      db.recordAudit({ botSlug: bot.slug, action: "mcp.token.rotate", status: "ok" });
      return send(res, 200, { ok: true, revoked: 1 }, { "cache-control": "no-store" });
    }
    if (p === "/api/executor" && req.method === 'GET') return send(res, 200, await executorStatus());
    if (p === "/api/executor/catalog" && req.method === 'GET') return send(res, 200, await executorClient().catalog(url.searchParams.get('search') ?? ''));
    if (p === "/api/executor/install" && req.method === 'POST') return send(res, 200, await executorClient().install(await readBody(req)));
    if (p === '/api/executor/resolve-link' && req.method === 'POST') return send(res, 200, await executorClient().resolveLink((await readBody(req)).url));
    const executorAppRoute = p.match(/^\/api\/executor\/apps\/([^/]+)(?:\/(accounts|connections))?$/);
    if (executorAppRoute) {
      let id;
      try { id = decodeURIComponent(executorAppRoute[1]); } catch { return send(res, 400, { error: 'Invalid app identifier' }); }
      const client = executorClient();
      if (!executorAppRoute[2] && req.method === 'GET') return send(res, 200, { app: await client.app(id) });
      if (executorAppRoute[2] === 'accounts' && req.method === 'POST') return send(res, 200, await client.link(id, await readBody(req)));
      if (executorAppRoute[2] === 'connections' && req.method === 'POST') return send(res, 200, await client.connect(id, await readBody(req)));
    }
    const executorConnectionRoute = p.match(/^\/api\/executor\/connections\/([^/]+)$/);
    if (executorConnectionRoute && req.method === 'GET') {
      let id;
      try { id = decodeURIComponent(executorConnectionRoute[1]); } catch { return send(res, 400, { error: 'Invalid connection identifier' }); }
      return send(res, 200, await executorClient(url.searchParams.get('backend') ?? executorConfig.active).connection(id));
    }
    if (p === "/api/system" && req.method === "GET") {
      const updates = await checkUpdates({ force: url.searchParams.get("check") === "1" });
      return send(res, 200, { version, installed: installedRuntime(), service: process.env.THREEBOT_SERVICE === "1", ...updates, ...(await autoUpdate.status()) });
    }
    if (p === "/api/system/auto-update" && req.method === "PUT") {
      const { auto } = await readBody(req, 4096);
      if (typeof auto !== "boolean") return send(res, 400, { error: "auto must be true or false" });
      await autoUpdate.setAuto(auto);
      return send(res, 200, await autoUpdate.status());
    }
    if (p === "/api/system/update-notice" && req.method === "DELETE") {
      await autoUpdate.dismiss(url.searchParams.get("at"));
      return send(res, 200, await autoUpdate.status());
    }
    if (p === "/api/system/update" && req.method === "POST") return send(res, 202, await startSelfUpdate());
    if (p === "/api/access" && req.method === "GET") return send(res, 200, await accessStatus());
    if (p === "/api/access/password" && req.method === "PUT") {
      const { password } = await readBody(req, 4096);
      await remoteAccess.setPassword(password ?? null);
      // Everyone signs in again with the new password, open connections included; this browser gets a fresh session now.
      await rotateSessionSecret();
      dropUpgraded();
      const secure = isHttps(req) ? "; Secure" : "";
      return send(res, 200, await accessStatus(), password ? { "set-cookie": `${COOKIE}=${makeSession()}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 24 * 3600}${secure}` } : {});
    }
    if (p === "/api/access/tailscale" && req.method === "POST") {
      const { on } = await readBody(req, 1024);
      if (on) await remoteAccess.tailscaleOn(); else await remoteAccess.tailscaleOff();
      return send(res, 200, await accessStatus());
    }
    if (p === "/api/access/tunnel" && req.method === "POST") {
      const { on } = await readBody(req, 1024);
      if (on) await remoteAccess.tunnelOn(); else await remoteAccess.tunnelOff();
      return send(res, 200, await accessStatus());
    }
    if (p === "/api/telemetry" && req.method === "GET") return send(res, 200, await telemetry.status(), { "cache-control": "no-store" });
    if (p === "/api/telemetry" && req.method === "PUT") return send(res, 200, await telemetry.setEnabled((await readBody(req)).enabled));
    if (p === "/api/telemetry/preview" && req.method === "GET") return send(res, 200, await telemetry.preview(), { "cache-control": "no-store" });
    if (p === "/api/telemetry/reset-id" && req.method === "POST") return send(res, 200, await telemetry.resetId());
    if (p === "/api/usage/bots" || p === "/api/usage/accounts") {
      if (req.method !== "GET") return send(res, 405, { error: "method not allowed" });
      const days = Number(url.searchParams.get("days") ?? 7);
      if (days !== 7 && days !== 30) return send(res, 400, { error: "days must be 7 or 30" });
      const { timezone } = await settingsOrDefaults();
      const timeZone = timezone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone;
      if (p === "/api/usage/bots") {
        // A pass older than two minutes may have missed recent turns. A full pass can take over a minute, so
        // wait at most 5 s for it and answer from the ledger as it stands; the pass keeps running and saves.
        if (Date.now() - usagePassAt > 120_000) await Promise.race([refreshUsageLedger(), new Promise((resolve) => setTimeout(resolve, 5000).unref())]);
        return send(res, 200, await usageLedger.rows({ days, timeZone, include: includeUsageEntry }), { "cache-control": "no-store" });
      }
      const { since, until } = usageDays(days, timeZone);
      try {
        const summary = await withTimeout((await withTimeout(t3rpc(), 10000, "T3 timed out")).call("server.getUsageSummary", { sinceDay: since, untilDay: until, timeZone, provisional: true }), 15000, "T3 timed out") as { buckets?: unknown } | null;
        return send(res, 200, { since, until, timeZone, accounts: accountsFromBuckets(summary?.buckets) }, { "cache-control": "no-store" });
      } catch (error) {
        // T3's error text can carry local paths; keep it in the log, not the response.
        console.log(`usage accounts: ${String((error as Error)?.message ?? error)}`.slice(0, 200));
        return send(res, 502, { error: "Usage summary unavailable. Try again in a moment." });
      }
    }
    if (p === "/api/voice/cloud" && req.method === "GET") return send(res, 200, await cloudTranscription.status(), { "cache-control": "no-store" });
    if (p === "/api/voice/cloud" && req.method === "PUT") {
      requireJson(req);
      return send(res, 200, await cloudTranscription.update(await readBody(req, 4096)), { "cache-control": "no-store" });
    }
    if (p === "/api/voice/cloud/transcribe" && req.method === "POST") {
      // A non-form content type means a cross-site page can't send this without a CORS preflight.
      if (!/^audio\/wav\b/i.test(String(req.headers["content-type"] ?? ""))) throw Object.assign(new Error("content-type must be audio/wav"), { status: 415 });
      const text = await cloudTranscription.transcribe(await readRaw(req, MAX_AUDIO_BYTES), url.searchParams.get("lang") ?? "");
      return send(res, 200, { text }, { "cache-control": "no-store" });
    }
    if (p === "/api/settings" && req.method === "GET") return send(res, 200, await settingsOrDefaults());
    if (p === "/api/settings" && req.method === "PUT") {
      const patch = await readBody(req);
      return await withFileLock(settingsPath, async () => {
        const current = await getSettings();
        const next = { ...current, ...patch };
        if ("beta" in patch) next.beta = patchBeta(current.beta, patch.beta);
        if ("codingWork" in patch) next.codingWork = codingWorkPatch(patch.codingWork);
        if ("desktop" in patch) next.desktop = desktopPatch(patch.desktop);
        if ("chatPermissions" in patch && typeof patch.chatPermissions !== "boolean") return send(res, 400, { error: "chatPermissions must be true or false" });
        await writeJson(settingsPath, next);
        if (next.chatPermissions !== current.chatPermissions) await syncChatPermissions(next.chatPermissions);
        if (!next.beta.projects) projectRoutes.closeStreams();
        if (next.beta.settleBotThreads && !current.beta.settleBotThreads) settleBots();
        if (next.beta.profiles !== current.beta.profiles) await syncProfileGateways();
        if ("rules" in patch || "userName" in patch || "timezone" in patch || "codingWork" in patch || "desktop" in patch || next.beta.projects !== current.beta.projects) await refreshAllAgentsMd();
        return send(res, 200, next);
      });
    }
    if (p === "/api/vault" || p.startsWith("/api/vault/")) return await vaultRoutes(req, res, p, url);
    if (p === "/api/push" && req.method === "GET") {
      // With ?endpoint=, also whether the gateway holds this device's subscription (it may have refused it).
      const endpoint = url.searchParams.get("endpoint");
      return send(res, 200, { publicKey: await pushStore.publicKey(), devices: await pushStore.devices(), ...(endpoint ? { registered: await pushStore.has(endpoint) } : {}) }, { "cache-control": "no-store" });
    }
    if (p === APP_BADGE_URL && req.method === "GET") return await sendBotImage(res, appBadgePng());
    if (p === "/api/push/key" && req.method === "GET") {
      return send(res, 200, { publicKey: await pushStore.publicKey() }, { "cache-control": "no-store" });
    }
    if (p === "/api/push/test" && req.method === "POST") {
      // Only the device that asks: the pane sends its own endpoint, and nothing is broadcast.
      requireJson(req);
      const endpoint = (await readBody(req))?.endpoint;
      if (typeof endpoint !== "string" || !endpoint) return send(res, 400, { error: "This device has no push subscription." });
      const result = await pushStore.send({
        title: "Threebot",
        body: "Test notification",
        tag: "test:notification",
        url: "/",
        icon: "/icon-192.png",
        timestamp: Date.now(),
      }, { endpoint });
      return send(res, 200, result, { "cache-control": "no-store" });
    }
    if (p === "/api/push/subscribe" && req.method === "POST") {
      requireJson(req);
      const body = await readBody(req);
      // The worker renewing a rotated subscription names the one it replaces: if that device turned
      // push off (the gateway forgot it), the renewal is refused instead of quietly turning it back on.
      const result = await pushStore.subscribe(body?.subscription, req.headers.origin, typeof body?.replaces === "string" ? body.replaces : undefined);
      if (!result.ok) return send(res, "off" in result ? 409 : 400, { error: result.message });
      return send(res, 200, result, { "cache-control": "no-store" });
    }
    if (p === "/api/push/presence" && req.method === "POST") {
      requireJson(req);
      const body = await readBody(req);
      const result = await pushStore.presence(body?.endpoint, body?.bot, body?.room, body?.thread);
      if (!result.ok) return send(res, 400, { error: result.message });
      return send(res, 200, result, { "cache-control": "no-store" });
    }
    if (p === "/api/push/unsubscribe" && req.method === "POST") {
      requireJson(req);
      return send(res, 200, await pushStore.unsubscribe((await readBody(req))?.endpoint), { "cache-control": "no-store" });
    }
    if (p === "/api/thread-previews" && req.method === "POST") {
      requireJson(req);
      return send(res, 200, { previews: await threadPreviews((await readBody(req))?.stamps) }, { "cache-control": "no-store" });
    }
    if (p === "/api/site-icon" && req.method === "GET") {
      if (!normalizeDomain(url.searchParams.get("domain"))) return send(res, 400, { error: "invalid domain" });
      const icon = await siteIcons.get(url.searchParams.get("domain"));
      if (!icon) return send(res, 404, { error: "no icon" }, { "cache-control": "private, max-age=86400" });
      return send(res, 200, icon.bytes, { "content-type": icon.type, "cache-control": "private, max-age=604800", "content-security-policy": "default-src 'none'", "x-content-type-options": "nosniff" });
    }
    if (await routineHistoryRoutes.handle(req, res, url)) return;
    if (await routineAlertRoutes.handle(req, res, url)) return;
    if (await projectRoutes.handle(req, res, url)) return;
    if (await roomRoutes.handle(req, res, url)) return;
    if (p === "/api/thread-meta" && req.method === "GET") return send(res, 200, // A missing thread id is refused by threadMeta.get's own check.
      await threadMeta.get(url.searchParams.get("thread") as string), { "cache-control": "no-store" });
    if (p === "/api/thread-meta/reactions" && req.method === "POST") {
      requireJson(req);
      return send(res, 200, await threadMeta.toggleReaction(await readBody(req)));
    }
    if (p === "/api/thread-meta/voice-calls" && req.method === "POST") {
      requireJson(req);
      return send(res, 200, await threadMeta.addVoiceCall(await readBody(req)));
    }
    if (await botRoutes().handle(req, res, url)) return;
    if (p.startsWith("/api/")) return send(res, 404, { error: "not found" });

    return await serveStatic(req, res, p);
  } catch (err) {
    console.error(req.method, p, err);
    if (!res.headersSent) send(res, (err as HttpError).status ?? 500, { error: String((err as HttpError).message ?? err), ...((err as HttpError).status && (err as HttpError).code ? { code: (err as HttpError).code } : {}) });
    else res.end();
  }
});

// ---------- T3 browser stream (the Bots' computer screen) ----------
function proxyPreviewStream(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL, environment: EnvironmentTarget) {
  wss.handleUpgrade(req, socket, head, (client) => {
    const target = new URL(environment.baseUrl.replace(/^http/, "ws") + "/api/preview-stream/ws");
    for (const [k, v] of url.searchParams) target.searchParams.set(k, v);
    const upstream = new WebSocket(target, { headers: { authorization: `Bearer ${environment.token}` } });
    const queue = createPendingQueue<{ data: RawData; binary: boolean }>(MAX_UPSTREAM_BUFFERED_BYTES);
    upstream.on("open", () => { for (const m of queue.drain()) sendWithin(upstream, m.data, MAX_UPSTREAM_BUFFERED_BYTES, { binary: m.binary }); });
    client.on("message", (data, isBinary) => {
      if (upstream.readyState === WebSocket.OPEN) sendWithin(upstream, data, MAX_UPSTREAM_BUFFERED_BYTES, { binary: isBinary });
      else if (upstream.readyState === WebSocket.CONNECTING && !queue.push({ data, binary: isBinary }, messageBytes(data))) client.terminate();
    });
    upstream.on("message", (data, isBinary) => sendWithin(client, data, MAX_CLIENT_BUFFERED_BYTES, { binary: isBinary }));
    const close = (code: number, reason?: unknown) => {
      try { client.close(code >= 1000 && code < 5000 && code !== 1005 && code !== 1006 ? code : 1011, String(reason ?? "")); } catch {}
      try { upstream.close(); } catch {}
    };
    upstream.on("close", (code, reason) => close(code, reason));
    upstream.on("unexpected-response", (_r, res) => close(4000 + (res.statusCode! % 1000), `upstream ${res.statusCode}`));
    upstream.on("error", () => close(1011, "upstream error"));
    client.on("close", () => { try { upstream.close(); } catch {} });
    client.on("error", () => { try { upstream.close(); } catch {} });
  });
}

// ---------- T3 WebSocket proxy ----------
const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD });
/** Chats are text and shrink about 7×. Without context takeover, short messages go out as they are. */
const chatWss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_PAYLOAD, perMessageDeflate: { serverNoContextTakeover: true, clientNoContextTakeover: true } });
const liveWss = new WebSocketServer({ noServer: true, maxPayload: MAX_LIVE_FRAME_BYTES, perMessageDeflate: false });
/** Dictation streamed to OpenAI: the browser talks to us, we talk to OpenAI with the saved key. */
async function liveDictationUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer, url: URL) {
  if (!(await authed(req).catch(() => false))) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    return socket.destroy();
  }
  let target: { key: string; model: string };
  try { target = await cloudTranscription.liveTarget(); } catch (error) {
    socket.end(`HTTP/1.1 ${(error as HttpError).status ?? 500} Live dictation unavailable\r\nConnection: close\r\n\r\n`); return;
  }
  liveWss.handleUpgrade(req, socket, head, (client) => {
    const upstream = new WebSocket("wss://api.openai.com/v1/realtime?intent=transcription", { headers: { authorization: `Bearer ${target.key}` }, handshakeTimeout: LIVE_CONNECT_MS, maxPayload: MAX_WS_PAYLOAD });
    relayLiveDictation(client, upstream, { model: target.model, lang: url.searchParams.get("lang") ?? "" });
  });
}

server.on("upgrade", async (req, socket, head) => {
  upgraded.add(socket as Socket);
  socket.once("close", () => upgraded.delete(socket as Socket));
  if (publicPortClosed(req) || (secondaryProfile && !isLocalProfileRequest(req, profileId, cfg.port))) {
    socket.write("HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n");
    return socket.destroy();
  }
  // Browsers let any website open a WebSocket here and attach the Access cookie.
  if (!sameOriginRequest(req, originPolicy)) {
    console.warn(`refused cross-site WebSocket from ${String(req.headers.origin ?? "unknown").slice(0, 120)}`);
    socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
    return socket.destroy();
  }
  const url = new URL(req.url!, "http://x");
  if (url.pathname === "/api/voice/cloud/live") return liveDictationUpgrade(req, socket, head, url);
  let route;
  try { route = environmentPath(url.pathname); } catch { socket.end("HTTP/1.1 400 Bad Request\r\n\r\n"); return; }
  const isPreview = route.path === "/api/preview-stream/ws";
  if ((route.path !== "/ws" && !isPreview) || !(await authed(req).catch(() => false))) {
    socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
    return socket.destroy();
  }
  let environment: EnvironmentTarget;
  try { environment = await resolveEnvironment(route.environmentId); } catch (error) {
    socket.end(`HTTP/1.1 ${(error as HttpError).status ?? 502} Environment unavailable\r\nConnection: close\r\n\r\n`); return;
  }
  if (isPreview) return proxyPreviewStream(req, socket, head, url, environment);
  chatWss.handleUpgrade(req, socket, head, (client) => {
    const target = new URL(environment.baseUrl.replace(/^http/, "ws") + "/ws");
    target.searchParams.set("orchestrationProtocol", "2");
    target.searchParams.set("clientSurface", "web");
    target.searchParams.set("clientAppVersion", "bot-0.1.0");
    const upstream = new WebSocket(target, { headers: { authorization: `Bearer ${environment.token}` } });
    const queue = createPendingQueue<RawData | string>(MAX_UPSTREAM_BUFFERED_BYTES);
    upstream.on("open", () => { for (const m of queue.drain()) sendWithin(upstream, m, MAX_UPSTREAM_BUFFERED_BYTES); });
    client.on("message", (data, isBinary) => {
      const msg = isBinary ? data : data.toString();
      if (upstream.readyState === WebSocket.OPEN) sendWithin(upstream, msg, MAX_UPSTREAM_BUFFERED_BYTES);
      else if (upstream.readyState === WebSocket.CONNECTING && !queue.push(msg, messageBytes(msg))) client.terminate();
    });
    upstream.on("message", (data, isBinary) => sendWithin(client, isBinary ? data : data.toString(), MAX_CLIENT_BUFFERED_BYTES));
    const closeBoth = () => { try { client.close(); } catch {} try { upstream.close(); } catch {} };
    upstream.on("close", closeBoth);
    upstream.on("error", (e) => { console.error("upstream ws error", e.message); closeBoth(); });
    client.on("close", closeBoth);
    client.on("error", closeBoth);
  });
});

// ---------- machines ----------
// Settings → Machines, remote threads in the app, and offline alerts. See machines.mts.
const localDescriptor = async () => {
  if (checkProfileT3) return checkProfileT3();
  const response = await fetch(cfg.t3Url + "/.well-known/t3/environment", { signal: AbortSignal.timeout(5000) });
  return response.ok ? response.json() : null;
};
const t3Adapter = createT3Adapter({ connect: t3rpc, descriptor: localDescriptor });
const machines = createMachines({
  appDir, t3Url: cfg.t3Url, version, localDescriptor,
  // Feature-detected: T3 older than 0.1.9 has no links, and Threebot keeps only its direct routes.
  async listLinks() {
    return t3Adapter.listPeerLinks<PeerLink>();
  },
  async routeFiles() {
    const merged: Record<string, { baseUrl: string }> = {};
    for (const file of routeFiles.filter((name): name is string => Boolean(name)).reverse()) Object.assign(merged, await readRoutes(file).catch(() => ({})));
    return merged;
  },
});
const t3Mcp = createT3Mcp({ baseUrl: cfg.t3Url, token, file: path.join(appDir, "machines", "t3-mcp.json"),
  fetcher: checkProfileT3 ? async (url, init) => { await checkProfileT3(); return fetch(url, init); } : undefined,
});
async function machineFor(environmentId: string): Promise<Machine> {
  const machine = (await machines.list()).machines.find((candidate) => candidate.environmentId === environmentId && !candidate.local);
  if (!machine) throw Object.assign(new Error("That machine isn't linked to this T3 Code."), { status: 404 });
  return machine;
}
/** A remote thread read through T3's link: its latest messages, or the ones after `after`. */
async function readLinkedThread(environmentId: string, threadId: string, after: number | null) {
  const read = (cursor: { afterPosition?: number; beforePosition?: number } = {}) => t3Mcp.call("t3_thread_read", { environmentId, threadId, view: "messages", limit: 100, maxCharsPerItem: 20000, runLimit: 1, ...cursor });
  if (after !== null) return read({ afterPosition: after });
  // T3 Code that reads backward answers with the newest messages that fit, and says so with `earlierPosition`.
  // Older versions ignore `beforePosition` (or refuse it) and read forward from the oldest.
  const newest = await read({ beforePosition: 2 ** 31 - 1 }).catch(() => null);
  if (newest && typeof newest === "object" && "earlierPosition" in newest) return newest;
  // No position yet: find the end, then read the tail of the conversation.
  const head = newest ?? await read();
  const count = Number(head?.thread?.itemCount) || 0;
  return count > 200 && head?.hasMore ? read({ afterPosition: count - 200 }) : head;
}
const outageAlerts = createOutageAlerts({
  file: path.join(appDir, "machines", "outages.json"), log: (line) => console.log(line),
  post: async (mainThreadId, text) => (await withTimeout(t3rpc(), 10000, "T3 timed out")).dispatch({
    type: "message.dispatch", threadId: mainThreadId, messageId: randomUUID(), text, attachments: [],
    createdBy: "agent", creationSource: "server", dispatchMode: { type: "queue_after_active" },
  }),
});
/** The Bots whose main threads have tasks still running on a machine. Throws after the rest if any couldn't be read, so they're tried again. */
async function botWorkOn(environmentId: string): Promise<BotWork[]> {
  const bots = (await listBots()).filter((bot): bot is Bot & { mainThreadId: string } => Boolean(bot.mainThreadId));
  if (!bots.length) return [];
  const client = await withTimeout(t3rpc(), 10000, "T3 timed out");
  const settled = await Promise.allSettled(bots.map(async (bot) => {
    const projection = await withTimeout(client.call("orchestration.getThreadProjection", { threadId: bot.mainThreadId }), 15000, "T3 timed out");
    return { bot, threads: remoteThreads(projection, environmentId) };
  }));
  const out: BotWork[] = [];
  const unread: string[] = [];
  settled.forEach((result, i) => {
    if (result.status === "fulfilled") {
      if (result.value.threads.length) out.push({ slug: result.value.bot.slug, mainThreadId: result.value.bot.mainThreadId, threads: result.value.threads });
    } else {
      unread.push(bots[i].slug);
    }
  });
  if (unread.length) throw Object.assign(new Error(`couldn't read ${unread.join(", ")}`), { partial: out });
  return out;
}
function startMachineMonitor() {
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try { await outageAlerts.observe((await machines.list({ maxAge: 0 })).machines, botWorkOn); }
    catch (error) { console.error("machines: monitor", (error as Error).message); }
    finally { busy = false; }
  };
  // THREEBOT_MACHINE_POLL_MS is for the disposable fixture; a minute is plenty for real outages.
  const every = Math.max(500, Number(process.env.THREEBOT_MACHINE_POLL_MS) || 60_000);
  setInterval(tick, every).unref();
  setTimeout(tick, Math.min(every, 5_000)).unref();
}
/** Settings → Machines → Where coding work runs, as stored: two machines by id, either may be empty. */
function codingWorkPatch(value: unknown): CodingWork | null {
  if (value === null) return null;
  const machine = (raw: unknown) => {
    if (raw === null || raw === undefined) return null;
    const candidate = raw as { environmentId?: unknown; label?: unknown };
    if (typeof candidate.environmentId !== "string" || !/^[a-zA-Z0-9_-]{1,128}$/.test(candidate.environmentId)) throw Object.assign(new Error("Pick a linked machine"), { status: 400 });
    return { environmentId: candidate.environmentId, label: String(candidate.label ?? "").replace(/[\r\n`*]/g, " ").trim().slice(0, 80) || "Linked machine" };
  };
  if (!value || typeof value !== "object") throw Object.assign(new Error("codingWork must be an object or null"), { status: 400 });
  const work = value as { preferred?: unknown; fallback?: unknown };
  return { preferred: machine(work.preferred), fallback: machine(work.fallback) };
}

const provisioner = startProvisioner({ t3Url: cfg.t3Url, token, beforeRequest: checkProfileT3, listBots, saveBot, getSettings: settingsOrDefaults, writeInstructions: writeBotInstructions });

// T3 settles a thread after a week idle; the threads Threebot owns stay active. A new thread is
// caught within the hour, long before it could settle.
async function keepBotThreadsActive() {
  const bots = await listBots();
  // A Bot made from a project shares it with the user's own threads, so only its main thread counts.
  const projectIds = new Set<string | null | undefined>(bots.filter((bot) => !bot.adopted).map((bot) => bot.projectId).filter(Boolean));
  const tasks = await firstOf<{ projectId?: string | null; threadId?: string | null }[]>("scheduledTasks.subscribe", {}, (event) => Array.isArray(event.tasks) ? event.tasks : undefined).catch(() => []);
  const owned = [
    ...bots.map((bot) => bot.mainThreadId),
    ...(await rooms.list()).flatMap((room) => room.members.map((member) => member.threadId)),
    ...tasks.filter((task) => projectIds.has(task.projectId)).map((task) => task.threadId),
  ];
  const switched = await keepThreadsActive(owned, { threads: () => shellThreads(), dispatch: async (command) => (await t3rpc()).dispatch(command) });
  if (switched.length) console.log(`[auto-settle] kept ${switched.length} Bot thread${switched.length === 1 ? "" : "s"} active`);
}
const keepActive = () => void keepBotThreadsActive().catch((error) => console.error("[auto-settle]", (error as Error).message ?? error));
setTimeout(keepActive, 5_000).unref();
setInterval(keepActive, 3_600_000).unref();

// Settings → Beta → "Settle Bot threads in T3 Code": the user reads Bots in Threebot, so their threads
// stay out of T3's active list. Every minute, quiet Bot threads that a message woke are settled again.
async function settleBotThreads() {
  if (!(await settingsOrDefaults()).beta.settleBotThreads) return;
  const bots = await listBots();
  const settled = await settleQuietThreads({
    threadIds: [...bots.map((bot) => bot.mainThreadId), ...(await rooms.list()).flatMap((room) => room.members.map((member) => member.threadId))],
    // A Bot made from a project shares it with the user's own threads, so only its own threads count there.
    projectIds: bots.filter((bot) => !bot.adopted).map((bot) => bot.projectId),
    rootIds: bots.map((bot) => bot.mainThreadId),
  }, { threads: () => shellThreads(false), dispatch: async (command) => (await t3rpc()).dispatch(command) });
  if (settled.length) console.log(`[settle] settled ${settled.length} Bot thread${settled.length === 1 ? "" : "s"} in T3`);
}
let settling = false;
const settleBots = () => {
  if (settling) return;
  settling = true;
  void settleBotThreads().catch((error) => console.error("[settle]", (error as Error).message ?? error)).finally(() => { settling = false; });
};
setTimeout(settleBots, 5_000).unref();
setInterval(settleBots, 60_000).unref();

// Bot instructions may have changed with this version of the gateway.
refreshAllAgentsMd().catch((e) => console.error("refreshing AGENTS.md failed", e));
startMemoryWatcher();
startMachineMonitor();

// Web Push: one shell subscription, one push per Bot transition. It reconnects if T3 restarts.
const pushNotifier = createPushNotifier({
  connect: t3rpc,
  bots: listBots,
  send: (payload: PushPayload) => pushStore.send(payload),
  preview: async (threadId, stamp) => {
    const previews = await threadPreviews({ [threadId]: stamp ?? new Date().toISOString() }).catch(() => null);
    return previews?.[threadId] ?? null;
  },
  // Per-routine records live beside push.json; without a record, each routine keeps the defaults
  // that matched its old behaviour (the Bot's chat notifies, its own and new threads stay silent).
  routines: { alerts: (taskId) => routinePrefs.get(taskId) },
});
pushNotifier.start();

if (envTailnet) {
  if (!exposure.tailnetUsers.size) throw new Error("TAILNET_PORT needs TAILNET_USERS");
  await openTailnet(exposure.tailnetPort, [...exposure.tailnetUsers]);
}
// Tailscale and Cloudflare links switched on in Settings come back with the gateway.
if (!secondaryProfile) remoteAccess.boot().catch((e) => console.error("remote access", e));
const pidFile = path.join(dataRoot, "gateway.pid");
function stopGateway() {
  managedProfiles?.stop();
  events.closeAll();
  remoteAccess.stop();
  try { db.close(); } catch {}
  // Only our own PID: a newer gateway may already have written its own.
  if (!secondaryProfile) { try { if (readFileSync(pidFile, "utf8").trim() === String(process.pid)) unlinkSync(pidFile); } catch {} }
  process.exit(0);
}
for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, stopGateway);
if (!secondaryProfile && process.platform !== "win32") {
  process.on("SIGHUP", () => {
    syncProfileGateways().catch((error) => console.error("Could not reload Threebot profiles:", error));
  });
}
onProfileDisconnect = stopGateway;
if (!secondaryProfile) {
  // An update this gateway's predecessor started either worked or rolled back; record which for the app.
  await autoUpdate.settle().catch((error) => console.error("auto-update: couldn't read its state", error));
  // Copies that can update themselves check on their own, so the sidebar's update button shows without
  // anyone opening Settings, and an automatic update can start. The checker answers from its stored
  // result until a check is due; the automatic update acts once per new answer.
  if (selfUpdating) startUpdateChecks(() => checkUpdates().then(autoUpdate.consider).catch((error) => console.error("auto-update failed", error)));
  telemetry.start();
}
server.listen(cfg.port, cfg.host, () => {
  console.log(`bot gateway on http://${cfg.host}:${cfg.port} → T3 ${cfg.t3Url}, bots in ${cfg.botsRoot}`);
  syncProfileGateways().catch((error) => console.error("Could not start Threebot profiles:", error));
  // Windows restarts the gateway by PID (it has no service manager to ask), and `threebot profile`
  // finds it here to send SIGHUP elsewhere. A read-only home only costs those, so a failed write stays quiet.
  if (!secondaryProfile) {
    try { writeFileSync(pidFile, String(process.pid)); } catch { /* best effort */ }
  }
});
// A room turn that was running when the gateway stopped does not resume.
void roomEngine.recover().catch((err) => console.error("[rooms]", (err as Error).message));
