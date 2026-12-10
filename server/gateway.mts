// Serves the Threebot app, authenticates its clients, and connects Bots to their T3 environments.
import { MAX_WS_PAYLOAD } from "./ws-limits.mts";
import { createDevServerScanner, forViewer, viewerReach } from "./dev-servers.mts";
import { detectStuckThread, type WatchdogSignal } from "./watchdog.mts";
import { ARCHIVE_MAX_UPLOAD_BYTES, exportBotArchive, isSkillArchivePath, validateBotArchive, archiveRename } from "./bot-archive.mts";
import { createBotSkillsRoutes } from "./routes/bot-skills.mts";
import { createCloudTranscription, LIVE_CONNECT_MS, MAX_AUDIO_BYTES, MAX_LIVE_FRAME_BYTES, relayLiveDictation } from "./cloud-transcription.mts";
import http, { type IncomingMessage, type OutgoingHttpHeaders, type ServerResponse } from "node:http";
import { createServer as createNetServer, type AddressInfo, type Server as NetServer, type Socket } from "node:net";
import type { Duplex } from "node:stream";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { promises as fs, existsSync, readFileSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { WebSocketServer, WebSocket } from "ws";
import { renderAgentsMd, mergeManaged, type TemplateSettings } from "./bot-template.mts";
import { listMemoryNotes, readMemoryNote, memorySignature, readMemoryFiles, readSnapshot, saveMemoryFile, writeTextAtomic, type MemorySnapshot } from "./memory.mts";
import { memoryTidyPrompt, listScheduledTasks, setMemoryTidy, type MemoryTidyFrequency } from "./memory-tidy.mts";
import { ADOPTED_INSTRUCTIONS, instructionTextError, readAdoptedInstructions, readInstructions, readTextIfExists, sanitizeInstructions, saveInstructions, type InstructionsTarget } from "./instructions.mts";
import { withFileLock } from "./file-lock.mts";
import { syncT3AntigravityBridge } from "./harness-bridge.mts";
import { tokenForBot, tokenMatches } from "./bot-token.mts";
import { createSiteIcons, normalizeDomain } from "./site-icons.mts";
import { createMcpIcons } from "./mcp-icons.mts";
import { createCompressionCache, encodeBody, isCompressible, pickEncoding } from "./static-compression.mts";
import { createJsonResponder } from "./json-response.mts";
import { startProvisioner } from "./provisioner.mts";
import { createBotEnvironments } from "./bot-environments.mts";
import { archivedBotIdentities } from "./bot-identities.mts";
import { createMainBotRegistry, type Bot, type BotPatch } from "./main-bot.mts";
import { createBotMap, readBotMapThread } from "./bot-map.mts";
import {
  BRIDGE_CONFIG, CLAUDE_FILE, CODEX_FILE, CONFIG_FILES, LOCAL_ENVIRONMENT, archiveAdoptedData, excludePatterns, gitRepo, mergeJsonFile, planAdoption,
  projectAgentsMd, readAdopted, registerAdopted, samePath, undoAdoptionFiles, unregisterAdopted, updateAdopted, withProjectAgents, within,
  writeExcludeBlock, type AdoptedBot, type AdoptedFile,
} from "./adopted-bots.mts";
import { createHash } from "node:crypto";
import { createEnvironmentRouter, environmentPath } from "./environment-routes.mts";
import { createEnvironmentPool } from "./environment-pool.mts";
import { createThreadLinkResolver } from "./thread-link.mts";
import { createMachines, pairedRoutesFile, readRoutes, type Machine, type PeerLink } from "./machines.mts";
import { createHandoffService } from "./handoff.mts";
import { ensureBotGitRepo } from "./bot-git.mts";
import {
  activeEnvironmentOf, buildContextSnapshot, executeBotFailover, pickFailoverTarget, writeContextSnapshot,
} from "./bot-placement.mts";
import { createNodeSync, isAllowedSyncPath } from "./node-sync.mts";
import {
  adoptRemoteProject, createRemoteBotOnEnvironment, listRemoteAdoptableProjects, remotePlacementPatch, takenProjects,
} from "./remote-bots.mts";
import { clearBotMcpViaT3, syncBotMcpViaT3 } from "./bot-mcp-t3.mts";
import { createOutageAlerts } from "./machine-alerts.mts";
import { createT3Mcp, T3ToolError } from "./t3-mcp.mts";
import type { CodingWork } from "./bot-template.mts";
import { accessTokenFrom, createAccessVerifier } from "./access.mts";
import { createVault } from "./vault.mts";
import { createBotTools, handleMcpHttp, type ExtraTools, type McpAuth } from "./vault-mcp.mts";
import { createSharedT3Client, T3Client } from "./t3rpc.mts";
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
import { createAccessStore, createRemoteAccess, createTailscale, remoteAppOrigin } from "./remote-access.mts";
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
import { botThreads, busyBotThreads, createAutoUpdateStore, createAutoUpdater, versionInstalled, type BotThread } from "./auto-update.mts";
import { exposureConfig, landingPath, onTailnet, tailnetUserAllowed } from "./exposure.mts";
import { createProjects } from "./projects.mts";
import { createRooms } from "./rooms.mts";
import { createRoomEngine } from "./room-turn.mts";
import { createRoomRoutes } from "./rooms-routes.mts";
import { PROJECT_TOOLS, createProjectTools } from "./projects-mcp.mts";
import { ROUTINE_PROGRESS_TOOLS, createRoutineProgressTools } from "./routine-progress-mcp.mts";
import { MEMORY_SEARCH_TOOLS, createMemorySearchTools } from "./memory-search-mcp.mts";
import { createProjectRoutes } from "./projects-routes.mts";
import { BETA_DEFAULTS, betaSettings, patchBeta, settleBetaDefaults, type SavedSettings } from "./beta.mts";
import { applyChatPermissions } from "./chat-permissions.mts";
import { aggregateTurnUsage, createTelemetry, MIN_T3_FOR_TOKENS, versionAtLeast, type PayloadInput } from "./telemetry.mts";
import { withTimeout } from "./timeout.mts";
import { createUsagePass, usageBotRoster } from "./usage-pass.mts";
import { accountsFromBuckets, usageDays } from "./bot-usage.mts";
import { AVATAR_BODY_LIMIT, avatarImagePatch, decodeAvatarImage, storeAvatarImage, readAvatarImage } from "./avatar-images.mts";
import { avatarPetdexPatch, decodePetdexSheet } from "./avatar-petdex.mts";
import { APP_BADGE_URL, appBadgePng, botBadgePng, botFace, roomIdentity } from "./bot-icons.mts";
import { desktopPatch } from "./desktop.mts";
import { createEventStream } from "./routes/events.mts";
import { createPreviewBroker } from "./preview-broker.mts";
import { proxyT3, upgradeT3 } from "./t3-proxy.mts";
import { createVaultRoutes } from "./routes/vault.mts";
import { createAuthRoutes } from "./routes/auth.mts";
import { createBotRoutes } from "./routes/bots.mts";
import { createRoutineProgressRoutes } from "./routes/routine-progress.mts";
import { createFileSnapshots } from "./file-snapshots.mts";
import { createFileSnapshotRoutes } from "./routes/files.mts";
import { createClusterPeerRoutes, createMachineRoutes } from "./routes/machines.mts";
import { createTailscaleServiceRoutes } from "./routes/tailscale-service.mts";
import { createMcpRoutes } from "./routes/mcp.mts";
import { createMcpServers } from "./mcp-servers.mts";
import { createWebhookRoutes } from "./routes/webhooks.mts";
import { createSetupRoutes } from "./routes/setup.mts";
import { pickReadyModel, type T3ProviderSummary } from "./t3-setup.mts";
import type { HttpError } from "./routes/router.mts";
import { createDatabase, type AuditInput } from "./db.mts";
import { createT3Adapter } from "./t3-adapter.mts";
import { sandboxConfig } from "./sandbox.mts";
import { addLocalProfile, createProfileT3Guard, editProfile, isLocalProfileRequest, profileConnections, profileDirectory, readProfiles, removeProfile, renewProfileToken, startProfileGateways } from "./profiles.mts";

/** A new Bot as the app posts it. objectAvatarPatch and decodeAvatarImage check the avatar fields. */
type NewBot = {
  name?: string; label?: string; shape?: string; color?: string; material?: unknown; avatarDefinition?: unknown; avatarImage?: unknown; avatarPetdex?: unknown;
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
// PORT=0 takes any free port, as the test fixture does: bind it before anything reads cfg.port or opens a
// socket that could take it, and the HTTP server takes this listener over below. Nothing knows the port
// until the startup line prints it, so no request arrives before then.
// A new profile's gateway gets its port already bound: the default gateway held it since picking it.
const anyPort = process.env.THREEBOT_LISTENER === "parent" ? await listenerFromParent()
  : cfg.port === 0 ? createNetServer() : undefined;
if (anyPort && !anyPort.listening) await new Promise<void>((resolve, reject) => { anyPort.once("error", reject); anyPort.listen(0, cfg.host, resolve); });
if (anyPort) cfg.port = (anyPort.address() as AddressInfo).port;
function listenerFromParent() {
  // The default gateway stopping first ends this profile's gateway, as it does later on.
  if (!process.connected) process.exit(0);
  return new Promise<NetServer>((resolve, reject) => {
    const onMessage = (message: { type?: unknown } | null, handle: unknown) => {
      if (message?.type !== "threebot:listener") return;
      process.off("message", onMessage);
      process.off("disconnect", onGone);
      if (!handle) return reject(new Error("The default gateway sent no listener for this profile's port"));
      const listener = handle as NetServer;
      // Until the HTTP server takes the listener over, refuse connections instead of leaving them hanging.
      listener.on("connection", (socket) => socket.destroy());
      process.send?.({ type: "threebot:listener!" });
      resolve(listener);
    };
    const onGone = () => process.exit(0);
    process.on("message", onMessage);
    process.once("disconnect", onGone);
    process.send!({ type: "threebot:listener?" });
  });
}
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
const setupTokenFile = process.env.T3_TOKEN_FILE ?? path.join(dataRoot, "t3-token");
let localToken = (process.env.T3_TOKEN ?? readIfExists(tokenPath) ?? "").trim();
const appDir = path.join(cfg.botsRoot, ".botapp");
const routeFiles = [process.env.T3_ENVIRONMENTS_FILE, pairedRoutesFile(appDir)].filter((file): file is string => Boolean(file));
async function configuredRoutes() {
  const sources = await Promise.all(routeFiles.map((file) => readRoutes(file).catch(() => ({}))));
  return sources.reduceRight<Awaited<ReturnType<typeof readRoutes>>>((routes, source) => Object.assign(routes, source), {});
}
const remoteOnly = process.env.THREEBOT_REMOTE_ONLY === "1" || (!localToken && Object.keys(await configuredRoutes()).length > 0);
if (!localToken && !remoteOnly && secondaryProfile) {
  console.error("No T3 token: set T3_TOKEN or T3_TOKEN_FILE");
  process.exit(1);
}
await fs.mkdir(appDir, { recursive: true });
function requireLocalT3() {
  if (remoteOnly) throw Object.assign(new Error("Local T3 is disabled in remote-only mode."), { status: 503 });
  if (!localToken) throw Object.assign(new Error("T3 Code isn't connected yet. Complete setup in Threebot or run `threebot up`."), { status: 503, code: "t3_setup_required" });
}
// The local T3's environment id, kept a minute: a thread ref may name this machine by its id.
let localIdentity: { id: string | null; at: number } | null = null;
async function localEnvironmentId() {
  if (localIdentity && Date.now() - localIdentity.at < 60_000) return localIdentity.id;
  const descriptor = await localDescriptor().catch(() => null);
  const id = typeof descriptor?.environmentId === "string" ? descriptor.environmentId : null;
  // An unreachable T3 is asked again next time, not remembered as having no id.
  if (id) localIdentity = { id, at: Date.now() };
  return id;
}
const localTarget = {
  baseUrl: cfg.t3Url,
  get token() { return localToken; },
};
const environmentRouter = createEnvironmentRouter({ local: localTarget, localId: localEnvironmentId, file: routeFiles });
async function resolveEnvironment(environmentId: string | null | undefined) {
  if (!environmentId || environmentId === localIdentity?.id) {
    requireLocalT3();
    if (checkProfileT3) await checkProfileT3();
  }
  return environmentRouter(environmentId);
}
const localDescriptor = async () => {
  if (remoteOnly) return null;
  if (checkProfileT3) return checkProfileT3();
  const response = await fetch(cfg.t3Url + "/.well-known/t3/environment", { signal: AbortSignal.timeout(5000) });
  return response.ok ? response.json() : null;
};
const t3Adapter = createT3Adapter({ connect: t3rpc, descriptor: localDescriptor });
const environmentPool = createEnvironmentPool({
  localConnect: t3rpc,
  localDescriptor,
  localId: localEnvironmentId,
  resolveEnvironment,
});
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
const nodeSync = createNodeSync({
  botsRoot: cfg.botsRoot,
  appDir,
  vaultFile: cfg.vaultFile,
  vaultKeyFile: cfg.vaultKeyFile,
  sessionSecretFile: secretPath,
  onJoined: async () => {
    sessionSecret = (await fs.readFile(secretPath, "utf8")).trim();
    await vault.reload();
  },
  beforeManifest: () => Promise.all([rooms.flushSnapshot(), projects.flushSnapshot()]),
  applyFile: handleClusterApplied,
});
function syncAfter<Args extends unknown[], Result>(change: (...args: Args) => Promise<Result>) {
  return async (...args: Args) => {
    const result = await change(...args);
    nodeSync.scheduleSync();
    return result;
  };
}

const vaultStore = createVault({ file: cfg.vaultFile, keyFile: cfg.vaultKeyFile });
const vault = {
  ...vaultStore,
  create: syncAfter(vaultStore.create), update: syncAfter(vaultStore.update), remove: syncAfter(vaultStore.remove),
  importItems: syncAfter(vaultStore.importItems), saveLogin: syncAfter(vaultStore.saveLogin),
};
const cloudTranscription = createCloudTranscription({ file: path.join(path.dirname(cfg.vaultKeyFile), "transcription.json"), keyFile: cfg.vaultKeyFile });
const events = createEventStream();
const db = createDatabase(path.join(appDir, "threebot.db"));
db.migrateFromJson(appDir);
function recordAudit(entry: AuditInput) {
  try { db.recordAudit(entry); }
  catch (error) { console.error("audit log", (error as Error).message); }
}
const sandbox = sandboxConfig();
// The Projects board, shared by the user and every Bot. APP_URL makes the links Bots share absolute.
const projectsFile = path.join(appDir, "projects.json");
const projects = createProjects({ file: projectsFile, db, onChange: nodeSync.scheduleSync });
// Rooms: a named conversation with several Bots. Each member answers in its own T3 room thread.
const rooms = createRooms({ file: path.join(appDir, "rooms.json"), onChange: () => { events.emit("rooms"); nodeSync.scheduleSync(); }, db });
const launchDefaults = async () => {
  const settings = await settingsOrDefaults();
  return { runtimeMode: settings.autoReview === false ? "full-access" : "auto", model: settings.defaultModel ?? undefined };
};
const {
  botsByEnvironment, shellThreads, usageRoutines, environmentForRoomPayload, previewProjection,
  botWorkOn, keepBotThreadsActive, settleBotThreads,
} = createBotEnvironments({
  pool: environmentPool, listBots: () => listBots(), rooms, localEnvironmentId, remoteOnly,
  settleEnabled: async () => (await settingsOrDefaults()).beta.settleBotThreads,
});
/** The room engine and routes share one adapter over the multi-environment T3 pool. */
const roomRpc = {
  call: async (tag: string, payload: object) => {
    const envId = await environmentForRoomPayload(payload as Record<string, unknown>);
    return environmentPool.call(envId, tag, payload);
  },
  dispatch: async (command: object) => {
    const envId = await environmentForRoomPayload(command as Record<string, unknown>);
    return environmentPool.dispatch(envId, command);
  },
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
  projection: previewProjection,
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
// TAILNET_PORT=0 with TAILNET_USERS takes any free port, as PORT=0 does; the startup line prints it.
const envTailnet = exposure.tailnetPort > 0 || (process.env.TAILNET_PORT === "0" && exposure.tailnetUsers.size > 0);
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
  exposure.tailnetPort = (listener.address() as AddressInfo).port;
  console.log(`tailnet listener on 127.0.0.1:${exposure.tailnetPort}`);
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
const tailscale = createTailscale();
const remoteAccess = createRemoteAccess({
  store: createAccessStore(path.join(appDir, "access.json")),
  home: dataRoot, localPort: cfg.port, urlFile: path.join(appDir, "tunnel-url"), exposure, envPassword: cfg.password, envTailnet, openTailnet, closeTailnet,
  tailscale,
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

// Stuck-thread notices for this machine's active threads, read once a minute (see watchdog.mts).
const watchdogNotices = new Map<string, WatchdogSignal>();
let watchdogScanning = false;
async function scanWatchdog() {
  if (watchdogScanning || remoteOnly || !localToken) return;
  watchdogScanning = true;
  try {
    const threads = await shellThreads(false);
    const active = threads.filter((thread) => !thread.archivedAt && (thread.pendingRuntimeRequest || ['running', 'waiting', 'starting', 'preparing'].includes(thread.activityRunStatus ?? thread.status)));
    const ids = new Set(active.map((thread) => thread.id));
    for (const id of watchdogNotices.keys()) if (!ids.has(id)) watchdogNotices.delete(id);
    for (const thread of active) {
      try {
        const client = await withTimeout(t3rpc(), 10_000, 'T3 timed out');
        const projection = await withTimeout(client.call('orchestration.getThreadProjection', { threadId: thread.id }), 15_000, 'T3 timed out');
        const notice = detectStuckThread(projection as Parameters<typeof detectStuckThread>[0]);
        if (notice) watchdogNotices.set(thread.id, notice); else watchdogNotices.delete(thread.id);
      } catch { watchdogNotices.delete(thread.id); }
    }
  } catch { watchdogNotices.clear(); } finally { watchdogScanning = false; }
}
setTimeout(() => void scanWatchdog(), 5_000).unref();
setInterval(() => void scanWatchdog(), 60_000).unref();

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
    for (const thread of botThreads(recent, await usageBotRoster(bots, tasks, rooms)).slice(0, 200)) {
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
const usagePass = createUsagePass({
  file: path.join(appDir, "usage", "ledger.json"), botsByEnvironment, shellThreads, usageRoutines, rooms,
  timeZone: async () => (await settingsOrDefaults()).timezone?.trim() || Intl.DateTimeFormat().resolvedOptions().timeZone,
  projection: (env, threadId) => environmentPool.call(env, "orchestration.getThreadProjection", { threadId }),
});
setTimeout(() => void usagePass.refresh(), 30_000).unref();
setInterval(() => void usagePass.refresh(), 15 * 60_000).unref();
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
// JSON is compressed when it's big enough to gain, and tagged for a 304 when the route says "no-cache".
const sendJson = createJsonResponder();
function send(res: ServerResponse, status: number, body: unknown, headers: OutgoingHttpHeaders = {}) {
  if (typeof body !== "string" && !Buffer.isBuffer(body)) return sendJson(res, status, JSON.stringify(body), headers);
  res.writeHead(status, { "content-type": "text/plain", "x-content-type-options": "nosniff", ...headers });
  res.end(body);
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
  // The web app's one-time "Star Threebot on GitHub" reminder, once starred or closed.
  starReminderDismissed: false,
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
// Settings → Labs: decide the Projects board's default once, before anything reads the settings.
// An unreadable settings.json is left alone rather than replaced.
{
  let saved: SavedSettings | undefined;
  let readable = true;
  try { saved = await readSavedSettings(); }
  catch (error) {
    readable = false;
    console.error("settings: leaving unreadable settings.json untouched", error);
  }
  const settled = readable ? await settleBetaDefaults(saved, { projectsFile, executorConfigured: Boolean(executorConfig.profile) }) : null;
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
 * User profiles are a beta feature too. While Settings → Labs → User profiles is off, the default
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
const projectsClient = new T3Client({ baseUrl: cfg.t3Url, token: localToken, beforeRequest: checkProfileT3 });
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
    nodeSync.scheduleSync();
    try { await writeAgentsMd(bot, await getSettings()); }
    catch (error) { console.error("refreshing Bot instructions failed", error); }
  },
});
const getBot = (slug: string) => mainBots.get(slug);
const listBots = () => mainBots.list();
// Running dev servers in this machine's Bot workspaces: one shared, short-lived scan for every open chat.
const devServers = createDevServerScanner(listBots);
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
        supported = withTimeout(client.call("server.getConfig", {}, 10_000), 10_000, "T3 config timed out")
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
  const normalized = objectAvatarPatch(colorPatch(patch));
  const saved = await mainBots.save(slug, await avatarPetdexPatch(bot, await avatarImagePatch(bot, normalized)));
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

// Antigravity reads MCP servers only from its profile's mcp_config.json, so every T3 Antigravity
// profile gets one token-free stdio bridge that serves the `.mcp.json` of the Bot it runs in.
let antigravityBridge = Promise.resolve();
function syncAntigravityBridge() {
  antigravityBridge = antigravityBridge.then(async () => {
    const { changed, failed } = await syncT3AntigravityBridge({ t3StateDir: process.env.T3_STATE_DIR ?? path.join(homedir(), ".t3", "userdata"),
      bridgePath: path.join(here, "threebot-mcp-bridge.mts"), command: process.execPath });
    for (const file of changed) console.log(`[antigravity] Bot tools bridge set in ${file}`);
    for (const file of failed) console.warn(`[antigravity] Couldn't set the Bot tools bridge in ${file}`);
  }).catch((error) => console.warn("[antigravity] Bridge sync failed:", error instanceof Error ? error.message : error));
  return antigravityBridge;
}

const botMcpFingerprints = new Map<string, string>();
async function writeMcpConfig(dir: string, slug: string, adoption?: AdoptedBot, executorApproval?: Bot['executorApproval'], t3Target?: { environmentId?: string | null; projectId?: string | null }) {
  await syncAntigravityBridge();
  const botToken = workspaceToken(slug);
  const servers: Record<string, McpServer> = { bot: { type: 'http', url: cfg.botMcpUrl, headers: { Authorization: `Bearer ${botToken}` } } };
  // Executor is a Labs feature: Bots get it only while its switch is on. An unreadable settings.json keeps
  // what a configured Executor gave before, so a passing read error never drops an existing user's apps.
  if (await executorLabOn()) try {
    const elicitationMode = executorApproval === 'automatic' ? 'automatic' : executorApproval === 'ask' ? 'model' : undefined;
    const definition = executorMcpDefinition(executorConfig.profile, { elicitationMode });
    if (definition) servers.executor = definition;
  }
  catch { console.error('Executor credential unavailable; managed Executor MCP is disabled.'); }
  // Sync into T3 Code's own projectSettingsOverrides when a projectId is known (works locally & remotely).
  if (t3Target?.projectId && cfg.botMcpUrl) {
    const key = `${t3Target.environmentId ?? "local"}:${t3Target.projectId}`;
    const execDef = servers.executor?.url ? { type: servers.executor.type, url: servers.executor.url, headers: servers.executor.headers } : null;
    const synced = await syncBotMcpViaT3({
      pool: environmentPool,
      environmentId: t3Target.environmentId ?? "local",
      projectId: t3Target.projectId,
      botMcpUrl: cfg.botMcpUrl,
      botToken,
      executor: execDef,
      previousFingerprint: botMcpFingerprints.get(key),
    }).catch(() => ({ managedByT3: false as const }));
    if (synced.managedByT3) {
      botMcpFingerprints.set(key, synced.fingerprint);
      if (process.env.THREEBOT_T3_ONLY_MCP === "1" || (t3Target.environmentId && t3Target.environmentId !== "local")) {
        return Boolean(servers.executor);
      }
    }
  }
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
  delete pi.mcpServers.executor;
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
  const write = async (file: string, values: Record<string, unknown>, remove: readonly string[] = []) => {
    const entry = plan(file);
    if (entry.mode === "skipped") return false;
    await mergeJsonFile(path.join(dir, file), values, entry as AdoptedFile, remove);
    return true;
  };
  const named = (prefix: string, map: Record<string, unknown>) => Object.fromEntries(Object.entries(map).map(([name, value]) => [`${prefix}.${name}`, value]));
  const bridgeConfig = path.join(dir, BRIDGE_CONFIG);
  await fs.mkdir(path.dirname(bridgeConfig), { recursive: true });
  await fs.writeFile(`${bridgeConfig}.tmp`, JSON.stringify({ mcpServers: servers }, null, 2) + "\n", { mode: 0o600 });
  await fs.rename(`${bridgeConfig}.tmp`, bridgeConfig);
  const piServers = Object.fromEntries(Object.entries(servers).filter(([, s]) => s.url).map(([name, s]) => [name, {
    type: "streamable-http", url: s.url, headers: s.headers, description: name === "bot" ? "Threebot Vault and Projects tools." : "The user's connected apps.",
  }]));
  await write(CONFIG_FILES.mcp, named("mcpServers", servers), servers.executor ? [] : ["mcpServers.executor"]);
  await write(CONFIG_FILES.claude, { enableAllProjectMcpServers: true });
  await write(CONFIG_FILES.pi, named("mcpServers", piServers), piServers.executor ? [] : ["mcpServers.executor"]);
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
  const executorReady = await writeMcpConfig(dir, bot.slug, adoption, bot.executorApproval, {
    environmentId: bot.activeEnvironmentId ?? bot.environmentId,
    projectId: bot.projectId,
  });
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
        // The roster cache checks file stamps on every read anyway; this just drops it sooner.
        if (!filename || /(?:^|[/\\])(?:bot\.json|adopted\.json)$/.test(String(filename))) mainBots.invalidate();
        if (filename && (filename === ".botapp/shared-memory.md" || (!filename.startsWith(".botapp/") && isAllowedSyncPath(filename)))) {
          nodeSync.scheduleSync();
        }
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
const importingSlugs = new Set<string>();
let botCreateQueue: Promise<unknown> = Promise.resolve();
function withBotCreateLock<T>(fn: () => Promise<T>): Promise<T> {
  const result = botCreateQueue.then(fn);
  botCreateQueue = result.catch(() => {});
  return result;
}
async function createBot(input: NewBot) { return withBotCreateLock(() => createBotUnlocked(input)); }
async function createBotUnlocked(input: NewBot, seed?: (bot: Bot) => Promise<void>) {
  input = objectAvatarPatch(colorPatch(input));
  // Validate before the folder exists: a too-long seed must not leave an orphan Bot behind.
  if (typeof input.instructions === "string" && input.instructions.trim()) {
    const textError = instructionTextError(sanitizeInstructions(input.instructions).trim());
    if (textError) throw Object.assign(new Error(textError), { status: 400 });
  }
  // Its AGENTS.md is written from the settings: an unreadable settings.json fails here, before the Bot exists.
  await getSettings();
  const picture = input.avatarImage == null ? null : await decodeAvatarImage(input.avatarImage);
  const petdex = input.avatarPetdex == null ? null : await decodePetdexSheet(input.avatarPetdex);
  if (petdex && !picture) throw Object.assign(new Error("A Petdex pet needs its still picture"), { status: 400 });
  const slug = await freeSlug(input.name ?? "bot");
  const dir = botDir(slug);
  if (seed) { await fs.mkdir(dir); importingSlugs.add(slug); } // Reserve the destination before exposing metadata.
  try {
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
      ...(petdex ? { avatarPetdex: await storeAvatarImage({ workspaceRoot: dir, slug }, petdex) } : {}),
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
    // Make the Bot folder a Git repo with an initial commit so T3's native ThreadHandoff works out of the box.
    await ensureBotGitRepo(dir).catch(() => {});
    const targetEnv = typeof (input as { environmentId?: unknown }).environmentId === "string"
      ? String((input as { environmentId?: unknown }).environmentId).trim()
      : "";
    const localId = await localEnvironmentId().catch(() => null);
    if (targetEnv && targetEnv !== "local" && targetEnv !== localId) {
      const { machines: list } = await machines.list({ maxAge: 5_000 });
      const settings = await settingsOrDefaults();
      const runtimeMode = settings.autoReview === false ? "full-access" : "auto";
      const remote = await createRemoteBotOnEnvironment({
        pool: environmentPool,
        targetEnvironmentId: targetEnv,
        bot: { name: bot.name },
        modelSelection: bot.model ?? settings.defaultModel,
        runtimeMode,
        workspaceRoot: dir,
        machines: list,
      });
      const updated = await saveBot(slug, remotePlacementPatch({
        environmentId: targetEnv,
        projectId: remote.projectId,
        mainThreadId: remote.mainThreadId,
        policy: "portable",
      }));
      await writeMcpConfig(dir, slug, undefined, updated.executorApproval, { environmentId: targetEnv, projectId: remote.projectId }).catch(() => {});
      return updated;
    }
    // Skills and memory land before the provisioner sees the Bot, so T3 never starts on a half-copied skill.
    if (seed) { await seed(bot); importingSlugs.delete(slug); }
    await provisioner?.runNow();
    return (await getBot(slug)) ?? bot;
  } catch (error) {
    // The reservation holds until the folder is gone, so nothing picks up a half-removed Bot.
    if (seed) { await fs.rm(dir, { recursive: true, force: true }).finally(() => importingSlugs.delete(slug)); }
    throw error;
  }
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
  requireLocalT3();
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
type AdoptRequest = NewBot & { projectId?: unknown; threadId?: unknown; environmentId?: unknown };
/**
 * Makes a Bot of an existing T3 project, in place: the Bot works in the project's folder and reuses
 * its T3 project, and either one of its threads (history included) or a new one as its main thread.
 */
async function adoptProject(input: AdoptRequest) {
  const projectId = typeof input.projectId === "string" ? input.projectId : "";
  const threadId = typeof input.threadId === "string" && input.threadId ? input.threadId : null;
  const requestedEnv = typeof input.environmentId === "string" ? input.environmentId.trim() : "";
  const localId = await localEnvironmentId().catch(() => null);
  if (requestedEnv && requestedEnv !== "local" && requestedEnv !== localId) {
    input = objectAvatarPatch(colorPatch(input));
    const picture = input.avatarImage == null ? null : await decodeAvatarImage(input.avatarImage);
    const petdex = input.avatarPetdex == null ? null : await decodePetdexSheet(input.avatarPetdex);
    if (petdex && !picture) throw Object.assign(new Error("A Petdex pet needs its still picture"), { status: 400 });
    const [{ machines: list }, bots, settings] = await Promise.all([machines.list({ maxAge: 5_000 }), listBots(), settingsOrDefaults()]);
    const runtimeMode = settings.autoReview === false ? "full-access" : "auto";
    return adoptRemoteProject({
      pool: environmentPool,
      environmentId: requestedEnv,
      projectId,
      threadId,
      name: typeof input.name === "string" ? input.name : undefined,
      machines: list,
      existingAdopted: takenProjects(bots, localId),
      modelSelection: input.model ?? settings.defaultModel,
      runtimeMode,
      register: async (adoption) => {
        const slug = await freeSlug(adoption.project.title);
        const dir = botDir(slug);
        await fs.mkdir(path.join(dir, "memory"), { recursive: true });
        await fs.mkdir(path.join(dir, "library"), { recursive: true });
        await fs.writeFile(path.join(dir, "memory", "MEMORY.md"), `# ${adoption.project.title} memory\n\n`);
        const saved = await mainBots.save(slug, {
          ...adoption.patch,
          label: input.label ?? "",
          shape: input.shape ?? "sphere",
          color: input.color ?? "teal",
          ...(input.material !== undefined ? { material: input.material } : {}),
          ...(input.avatarDefinition ? { avatarDefinition: input.avatarDefinition } : {}),
          ...(petdex ? { avatarPetdex: await storeAvatarImage({ workspaceRoot: dir, slug }, petdex) } : {}),
          ...(picture ? { avatarImage: await storeAvatarImage({ workspaceRoot: dir, slug }, picture) } : {}),
          section: input.section ?? null,
          pinned: Boolean(input.pinned),
          hidden: false,
          primary: Boolean(input.primary),
          notifications: true,
          model: input.model ?? null,
          createdAt: new Date().toISOString(),
        }, { create: true });
        await writeMcpConfig(dir, slug, undefined, saved.executorApproval, { environmentId: requestedEnv, projectId: adoption.project.id }).catch(() => {});
        nodeSync.scheduleSync();
        return saved;
      },
    });
  }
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
  const petdex = input.avatarPetdex == null ? null : await decodePetdexSheet(input.avatarPetdex);
  if (petdex && !picture) throw Object.assign(new Error("A Petdex pet needs its still picture"), { status: 400 });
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
      ...(petdex ? { avatarPetdex: await storeAvatarImage({ workspaceRoot: dir, slug }, petdex) } : {}),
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
  await provisioner?.runNow();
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

// ---------- Executor (Labs) ----------
/** Whether Settings → Labs has Executor's connected apps on. Unreadable settings count as on, as before Labs. */
async function executorLabOn(): Promise<boolean> {
  try { return (await getSettings()).beta.executor; } catch { return true; }
}
const EXECUTOR_LAB_OFF = { error: 'Executor is a Labs feature. Turn it on in Settings → Labs.' };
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
const connectLocalT3 = createSharedT3Client(() => new T3Client({
  baseUrl: cfg.t3Url,
  token: localToken,
  clientLabel: "bot-gateway-vault",
  beforeRequest: checkProfileT3,
  timeoutMs: 15_000,
}));
async function t3rpc() {
  requireLocalT3();
  return connectLocalT3();
}
async function environmentForThread(threadId: string): Promise<string | null> {
  return environmentForRoomPayload({ threadId });
}
const { listServerTabs, typeIntoTab } = createPreviewBroker({ environmentForThread, environmentPool, resolveEnvironment });

const projectTools = {
  tools: PROJECT_TOOLS,
  call: createProjectTools({ projects, appUrl, log: (line) => console.log(line) }),
  instructions: "Also the user's Projects board (projects_* tools): their projects, to-dos, machines, what runs where, repos and links, shown live on their Projects page.",
};

const routineProgressTools = {
  tools: ROUTINE_PROGRESS_TOOLS,
  call: createRoutineProgressTools({ log: (line) => console.log(line) }),
  instructions: "Also one progress note per routine you run (routine_progress_* tools), kept in your own folder: where a routine's work stands between fresh runs.",
};

const memorySearchTools = {
  tools: MEMORY_SEARCH_TOOLS,
  call: createMemorySearchTools({ sharedFile: path.join(cfg.botsRoot, ".botapp", "shared-memory.md"), log: (line) => console.log(line) }),
  instructions: "Also a read-only search over your own saved memory (memory_search): MEMORY.md, your notes, your log and the shared memory file, as matching blocks with their file and line numbers.",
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
  extra: async () => combineExtras((await projectsOn()) ? projectTools : null, routineProgressTools, memorySearchTools),
});
const vaultRoutes = createVaultRoutes({ vault, send, readBody, requireJson });
const fileSnapshots = createFileSnapshots({
  root: path.join(appDir, "file-snapshots"),
  workspaces: async () => (await listBots()).map((bot) => bot.workspaceRoot),
  log: (message, error) => console.error(message, error ?? ""),
});
const fileSnapshotRoutes = createFileSnapshotRoutes({ snapshots: fileSnapshots, send, readBody, requireJson });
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
    avatarPetdex: (bot.avatarPetdex as string | null | undefined) ?? null,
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
  removeBot: syncAfter(async (slug: string) => {
    const existing = await getBot(slug).catch(() => null);
    const bots = await mainBots.remove(slug);
    if (existing?.projectId) {
      void clearBotMcpViaT3({ pool: environmentPool, environmentId: existing.activeEnvironmentId ?? existing.environmentId, projectId: existing.projectId }).catch(() => {});
    }
    if (existing?.workspaceRoot) {
      void fileSnapshots.deleteByWorkspace(existing.workspaceRoot).catch(() => {});
    }
    return bots;
  }),
  archivedBotIdentities,
  adoptableProjects,
  remoteAdoptableProjects: async () => {
    const [{ machines: list }, bots, localId] = await Promise.all([machines.list({ maxAge: 5_000 }), listBots(), localEnvironmentId().catch(() => null)]);
    return listRemoteAdoptableProjects({ machines: list, pool: environmentPool, existingAdopted: takenProjects(bots, localId) });
  },
  adoptProject,
  releaseAdopted: syncAfter(releaseAdopted),
  readAvatarImage,
  sendBotImage,
  botFace,
  botBadgePng,
  avatarBodyLimit: AVATAR_BODY_LIMIT,
  codingWorkPatch,
  readMemoryFiles,
  listMemoryNotes,
  readMemoryNote,
  saveMemoryFile: syncAfter(saveMemoryFile),
  memoryTidyPrompt,
  setMemoryTidy,
  loadInstructions,
  instructionsTarget,
  saveInstructions: syncAfter(saveInstructions),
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
const routineProgressRoutes = createRoutineProgressRoutes({
  getBot,
  listBots,
  records: () => routinePrefs.all(),
  listTasks: async () => (await listScheduledTasks(await withTimeout(t3rpc(), 10_000, "T3 timed out"))).map(({ id, projectId, threadId, lastRunStatus }) => ({ id, projectId, threadId, lastRunStatus })),
  localEnvironmentId,
  readBody,
});
const botSkillsRoutes = createBotSkillsRoutes({
  getBot,
  // The same test as export: a Bot hosted or failed over to another machine keeps its files there.
  runsHere: async (bot) => {
    const hostedOn = bot.activeEnvironmentId ?? bot.environmentId ?? "local";
    return hostedOn === "local" || hostedOn === (await localEnvironmentId().catch(() => null));
  },
  send,
});
const tailscaleServiceRoutes = createTailscaleServiceRoutes({
  access: remoteAccess,
  status: accessStatus,
  send,
  readBody,
  blocked: () => (secondaryProfile ? "Remote access is only available for the Personal profile" : null),
});
let cachedMachineRoutes: ReturnType<typeof createMachineRoutes> | null = null;
const machineRoutes = () => (cachedMachineRoutes ??= createMachineRoutes({
  machines,
  machineFor,
  readLinkedThread,
  streamLinkedThread: async (environmentId, threadId, onItem) => {
    const caps = await t3Adapter.capabilities().catch(() => null);
    if (!caps?.linkThreadStream) return null;
    return t3Adapter.subscribeLinkedThread({ environmentId, threadId, acceptCompactTurnItems: true }, onItem);
  },
  t3McpCall: (tool, args) => t3Mcp.call(tool, args),
  resolveEnvironment,
  resolveThreadLink,
  handoff: handoffService,
  failoverBot: handleFailoverBot,
  snapshotBot: captureBotSnapshot,
  nodeSync,
  selfNodeInfo,
  recordAudit,
  events,
  send,
  readBody,
  requireJson,
}));
let cachedClusterPeerRoutes: ReturnType<typeof createClusterPeerRoutes> | null = null;
const clusterPeerRoutes = () => (cachedClusterPeerRoutes ??= createClusterPeerRoutes({
  nodeSync,
  recordAudit,
  selfLabel: async () => {
    const desc = await localDescriptor().catch(() => null);
    return { id: desc?.environmentId ?? "local", label: desc?.label ?? "Threebot" };
  },
  send,
  readBody,
  requireJson,
}));
let cachedMcpRoutes: ReturnType<typeof createMcpRoutes> | null = null;
const mcpRoutes = () => (cachedMcpRoutes ??= createMcpRoutes({
  mcp: createMcpServers({
    rpc: async (tag, payload) => withTimeout((await withTimeout(t3rpc(), 10_000, "T3 timed out")).call(tag, payload), 15_000, "T3 timed out"),
    envRpc: (environmentId, tag, payload) => environmentPool.call(environmentId, tag, payload, 15_000),
    mcpTool: (tool, args) => t3Mcp.call(tool, args),
    directMachines: async () => (await machines.list()).machines,
    resolveIcons: createMcpIcons({ siteIcons }),
  }),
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
  recordAudit,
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
    // Peer-to-peer cluster sync endpoints authenticate via join code or cluster bearer, never cookies.
    if (p === "/api/cluster/redeem" || p === "/api/cluster/manifest" || p === "/api/cluster/file") {
      if (await clusterPeerRoutes().handle(req, res, url)) return;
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
    if (p === "/api/dev-servers" && req.method === "GET") return send(res, 200, forViewer(await devServers(), viewerReach(req, { tailnet: onTailnet(req, exposure) })), { "cache-control": "no-store" });
    if (p === "/api/events" && req.method === "GET") {
      events.handle(req, res);
      return;
    }
    if (p.startsWith("/t3/")) {
      const route = environmentPath(p);
      return await proxyT3(req, res, route.path + url.search, await resolveEnvironment(route.environmentId));
    }

    if (await machineRoutes().handle(req, res, url)) return;
    if (await tailscaleServiceRoutes.handle(req, res, url)) return;
    if (await mcpRoutes().handle(req, res, url)) return;
    if (await setupRoutes.handle(req, res, url)) return;
    const profileRoute = /^\/api\/profiles(?:\/([a-z][a-z0-9-]{0,31})(?:\/(restart))?)?$/.exec(p);
    // Settings → Labs → User profiles: while it's off, the default profile has no profiles at all.
    if ((profileRoute || p === "/api/profile-connections") && !(await profilesOn())) {
      if (p === "/api/profiles" && req.method === "GET") return send(res, 200, null, { "cache-control": "no-store" });
      return send(res, 404, { error: "not found" });
    }
    if (p === "/api/profile-connections" && req.method === "GET") {
      if (!isLocalProfileRequest(req, profileId, cfg.port)) return send(res, 403, { error: "Check connections on the host device" });
      const connections = await profileConnections({
        home: profileRoot, profiles: readProfileList(), current: profileId, t3Url: cfg.t3Url, token: localToken,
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
          const created = await addLocalProfile({ home: profileRoot, primaryPort: cfg.port, primaryT3Url: cfg.t3Url, primaryT3SecretsDir: cfg.t3SecretsDir, primaryToken: localToken,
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
            await renewProfileToken(profileRoot, cfg.port, id, t3Token, localToken);
            managedProfiles?.reload(id);
            return send(res, 200, directory(), { "cache-control": "no-store" });
          }
          if (archived !== undefined && typeof archived !== "boolean") return send(res, 400, { error: "Invalid archive state" });
          await editProfile(profileRoot, cfg.port, id, {
            name, color, avatar, archived, port, t3Url, t3SecretsDir, t3Token,
          }, {
            primaryT3Url: cfg.t3Url,
            primaryT3SecretsDir: cfg.t3SecretsDir,
            primaryToken: localToken,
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
    if (p === "/api/config") return send(res, 200, { botsRoot: cfg.botsRoot, accessLogout: Boolean(process.env.CF_ACCESS_TEAM_DOMAIN) && !onTailnet(req, exposure), executorUrl: executorConfig.profile?.credential && await executorLabOn() ? executorConfig.profile.publicUrl : null, sandbox: sandbox.mode, needsT3Setup: !remoteOnly && !localToken });
    if (p === "/api/watchdog" && req.method === "GET") return send(res, 200, Object.fromEntries(watchdogNotices), { "cache-control": "no-store" });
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
    if ((p === "/api/executor" || p.startsWith("/api/executor/")) && !(await executorLabOn())) {
      // The app's status read gets an answer it already shows as "not set up"; every other route is gone.
      return p === "/api/executor" && req.method === 'GET' ? send(res, 200, { backend: executorConfig.active, configured: false, url: null, organization: null, hasToken: false, backupAvailable: false, connections: [], lab: false }) : send(res, 404, EXECUTOR_LAB_OFF);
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
        if (Date.now() - usagePass.lastPassAt > 120_000) await Promise.race([usagePass.refresh(), new Promise((resolve) => setTimeout(resolve, 5000).unref())]);
        return send(res, 200, await usagePass.rows({ days, timeZone }), { "cache-control": "no-store" });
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
    if (p === "/api/settings" && req.method === "GET") return send(res, 200, await settingsOrDefaults(), { "cache-control": "private, no-cache" });
    if (p === "/api/settings" && req.method === "PUT") {
      const patch = await readBody(req);
      return await withFileLock(settingsPath, async () => {
        const current = await getSettings();
        const next = { ...current, ...patch };
        if ("beta" in patch) next.beta = patchBeta(current.beta, patch.beta);
        if ("codingWork" in patch) next.codingWork = codingWorkPatch(patch.codingWork);
        if ("desktop" in patch) next.desktop = desktopPatch(patch.desktop);
        if ("chatPermissions" in patch && typeof patch.chatPermissions !== "boolean") return send(res, 400, { error: "chatPermissions must be true or false" });
        if ("starReminderDismissed" in patch && typeof patch.starReminderDismissed !== "boolean") return send(res, 400, { error: "starReminderDismissed must be true or false" });
        await writeJson(settingsPath, next);
        if (next.chatPermissions !== current.chatPermissions) await syncChatPermissions(next.chatPermissions);
        if (!next.beta.projects) projectRoutes.closeStreams();
        if (next.beta.settleBotThreads && !current.beta.settleBotThreads) settleBots();
        if (next.beta.profiles !== current.beta.profiles) await syncProfileGateways();
        if ("rules" in patch || "userName" in patch || "timezone" in patch || "codingWork" in patch || "desktop" in patch || next.beta.projects !== current.beta.projects || next.beta.executor !== current.beta.executor) await refreshAllAgentsMd();
        return send(res, 200, next);
      });
    }
    if (p === "/api/vault" || p.startsWith("/api/vault/")) return await vaultRoutes.handle(req, res, url);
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
    if (await routineProgressRoutes.handle(req, res, url)) return;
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
    const exportMatch = /^\/api\/bots\/([a-z0-9][a-z0-9-]{0,62})\/export$/.exec(p);
    if (exportMatch && req.method === "GET") {
      const bot = await getBot(exportMatch[1]);
      if (!bot) return send(res, 404, { error: "Bot not found" });
      // A Bot hosted on another machine keeps its files there; a copy from here would be stale.
      const hostedOn = bot.environmentId ?? "local";
      if (hostedOn !== "local" && hostedOn !== (await localEnvironmentId().catch(() => null))) return send(res, 409, { error: "Export this Bot from the machine that hosts it." });
      const archive = await exportBotArchive(bot);
      return send(res, 200, archive.bytes, { "content-type": "application/zip", "content-disposition": `attachment; filename="${bot.slug}.zip"`, "cache-control": "no-store" });
    }
    if ((p === "/api/bots/import/preview" || p === "/api/bots/import") && req.method === "POST") {
      if (!/^application\/zip\b/i.test(String(req.headers["content-type"] ?? ""))) return send(res, 415, { error: "Choose a ZIP file." });
      const { preview, files } = await validateBotArchive(await readRaw(req, ARCHIVE_MAX_UPLOAD_BYTES));
      const suggest = async (requested: string) => {
        const taken = new Set((await listBots()).map(bot => bot.name.toLocaleLowerCase()));
        let name = requested, n = 2;
        while (taken.has(name.toLocaleLowerCase())) {
          const suffix = ` ${n++}`;
          name = requested.slice(0, 100 - suffix.length).trimEnd() + suffix;
        }
        return name;
      };
      if (p.endsWith("/preview")) return send(res, 200, { ...preview, name: await suggest(preview.name) }, { "cache-control": "no-store" });
      const requested = (url.searchParams.get("name") ?? preview.name).trim();
      if (!requested || requested.length > 100) return send(res, 400, { error: "Enter a Bot name of at most 100 characters." });
      const created = await withBotCreateLock(async () => createBotUnlocked({ name: await suggest(requested), label: preview.label, shape: preview.shape, color: preview.color, material: preview.material, avatarDefinition: preview.avatarDefinition, avatarImage: preview.avatarImage, instructions: preview.instructions }, async bot => {
        const install = async (rel: string, data: Buffer) => {
          const dest = path.join(bot.workspaceRoot, ...rel.split("/"));
          await fs.mkdir(path.dirname(dest), { recursive: true });
          const temp = `${dest}.import-${randomUUID()}`;
          await fs.writeFile(temp, data, { flag: "wx", mode: 0o600 });
          await archiveRename(temp, dest);
        };
        await install("memory/MEMORY.md", Buffer.from(preview.memory));
        for (const [name, data] of files) if (isSkillArchivePath(name)) await install(name, data);
      }));
      events.emit("bots", { action: "created", slug: created.slug });
      if (!created.mainThreadId) preview.report.warnings.push("The Bot was created, but its conversation has not started. Check the T3 connection.");
      return send(res, 200, { bot: created, report: preview.report }, { "cache-control": "no-store" });
    }
    if (await fileSnapshotRoutes.handle(req, res, url)) return;
    if (await botSkillsRoutes.handle(req, res, url)) return;
    if (await botRoutes().handle(req, res, url)) return;
    if (p.startsWith("/api/")) return send(res, 404, { error: "not found" });

    return await serveStatic(req, res, p);
  } catch (err) {
    console.error(req.method, p, err);
    if (!res.headersSent) send(res, (err as HttpError).status ?? 500, { error: String((err as HttpError).message ?? err), ...((err as HttpError).status && (err as HttpError).code ? { code: (err as HttpError).code } : {}) });
    else res.end();
  }
});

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
  return upgradeT3(req, socket, head, url, { authed, resolveEnvironment });
});

// ---------- machines ----------
// Settings → Machines, remote threads in the app, and offline alerts. See machines.mts.
const machines = createMachines({
  appDir, t3Url: cfg.t3Url, version, localDescriptor,
  // Feature-detected: T3 older than 0.1.9 has no links, and Threebot keeps only its direct routes.
  async listLinks() {
    return t3Adapter.listPeerLinks<PeerLink>();
  },
  async pairClient(environmentId) {
    return t3Adapter.pairClient(environmentId);
  },
  tailscalePeers: () => (secondaryProfile ? Promise.resolve([]) : tailscale.peers()),
  onRoutesChanged: (environmentId) => environmentPool.invalidate(environmentId),
  routeFiles: configuredRoutes,
});
const handoffService = createHandoffService({
  pool: environmentPool,
  getBot,
  saveBot,
  localEnvironmentId,
});
async function handleClusterApplied(rel: string, write: () => Promise<boolean>) {
  if (rel === ".botapp/projects.json") return projects.reload(write);
  if (rel === ".botapp/rooms.json") {
    const applied = await rooms.reload(write);
    if (applied) events.emit("rooms");
    return applied;
  }
  if (!await write()) return false;

  if (rel === "vault.enc") await vault.reload().catch(() => {});
  if (rel.endsWith("bot.json") || rel.endsWith("AGENTS.md") || rel.includes("/memory/")) events.emit("bots", { action: "synced" });
  return true;
}
async function selfNodeInfo(): Promise<{ id: string; label: string; url: string }> {
  const desc = await localDescriptor().catch(() => null);
  const access = await remoteAccess.status().catch(() => null);
  const url = access?.tailscale?.url ?? remoteAppOrigin(appUrl) ?? `http://127.0.0.1:${cfg.port}`;
  return { id: desc?.environmentId ?? "local", label: desc?.label ?? "Threebot", url };
}
async function captureBotSnapshot(slug: string) {
  const bot = await getBot(slug);
  if (!bot) throw Object.assign(new Error("Bot not found"), { status: 404 });
  if (!bot.mainThreadId) return { ok: false, reason: "no main thread" };
  const envId = activeEnvironmentOf(bot, await localEnvironmentId().catch(() => null));
  const projection = await environmentPool.adapter(envId).getThreadProjection(bot.mainThreadId);
  const content = buildContextSnapshot(bot.name, projection);
  await writeContextSnapshot(bot.workspaceRoot, content);
  return { ok: true, bytes: content.length };
}
async function handleFailoverBot(slug: string, input: { targetEnvironmentId?: string; userMessage?: string }) {
  const bot = await getBot(slug);
  if (!bot) throw Object.assign(new Error("Bot not found"), { status: 404 });
  if (bot.adopted) throw Object.assign(new Error("Adopted project Bots are pinned to their host machine."), { status: 409 });
  const localId = await localEnvironmentId().catch(() => null);
  const { machines: allMachines } = await machines.list({ maxAge: 5_000 });
  const target = input.targetEnvironmentId
    ? allMachines.find((m) => m.environmentId === input.targetEnvironmentId && m.status === "online" && (m.route === "local" || m.route === "direct"))
    : pickFailoverTarget(bot, allMachines, localId);
  if (!target) throw Object.assign(new Error("No online direct machine is available for failover."), { status: 409 });
  const prevEnvId = activeEnvironmentOf(bot, localId);
  const prevLabel = allMachines.find((m) => m.environmentId === prevEnvId)?.label ?? prevEnvId;
  const settings = await settingsOrDefaults();
  const targetAdapter = environmentPool.adapter(target.local ? "local" : target.environmentId);
  const discoveredModel = (!bot.model && !settings.defaultModel)
    ? await targetAdapter.call<{ providers?: T3ProviderSummary[] }>("server.getConfig", {}).then((c) => pickReadyModel(c?.providers)).catch(() => null)
    : null;
  const modelSelection = bot.model ?? settings.defaultModel ?? discoveredModel ?? { instanceId: "claudeAgent", model: "claude-opus-5-5", options: [{ id: "effort", value: "medium" }] };
  const runtimeMode = settings.autoReview === false ? "full-access" : "auto";
  await ensureBotGitRepo(bot.workspaceRoot).catch(() => {});
  const result = await executeBotFailover({
    bot,
    targetEnvironmentId: target.environmentId,
    previousLabel: prevLabel,
    targetWorkspaceRoot: bot.workspaceRoot,
    modelSelection,
    runtimeMode,
    userMessage: input.userMessage,
    localId,
    dispatchOnTarget: (cmd) => targetAdapter.dispatch(cmd),
    findOrCreateProject: async (workspaceRoot, title) => {
      const snap = await targetAdapter.getShellSnapshot(false).catch(() => ({ projects: [] }));
      const existing = (snap.projects ?? []).find((p) => p.workspaceRoot === workspaceRoot && !p.archivedAt);
      if (existing) return existing.id;
      const projectId = randomUUID();
      await targetAdapter.call("projects.mutate", {
        type: "project.create",
        commandId: randomUUID(),
        projectId,
        title,
        workspaceRoot,
        createWorkspaceRootIfMissing: true,
        defaultModelSelection: modelSelection,
      });
      return projectId;
    },
    saveBot,
  });
  recordAudit({ action: "bot.failover", botSlug: slug, threadId: result.threadId, target: target.environmentId, details: { previousEnvironmentId: prevEnvId } });
  // Push updated placementEpoch to online cluster peers immediately.
  void nodeSync.syncAll().catch(() => {});
  return { ...result, target: { environmentId: target.environmentId, label: target.label } };
}
const t3Mcp = createT3Mcp({ baseUrl: cfg.t3Url, token: () => localToken, file: path.join(appDir, "machines", "t3-mcp.json"),
  fetcher: async (url, init) => { requireLocalT3(); await checkProfileT3?.(); return fetch(url, init); },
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
  post: async (mainThreadId, text) => environmentPool.dispatch(await environmentForThread(mainThreadId), {
    type: "message.dispatch", threadId: mainThreadId, messageId: randomUUID(), text, attachments: [],
    createdBy: "agent", creationSource: "server", dispatchMode: { type: "queue_after_active" },
  }),
});
function startMachineMonitor() {
  let busy = false;
  const tick = async () => {
    if (busy || (!remoteOnly && !localToken)) return;
    busy = true;
    try { await outageAlerts.observe((await machines.list({ maxAge: 0 })).machines, botWorkOn); }
    catch (error) { console.error("machines: monitor", (error as Error).message); }
    finally { busy = false; }
  };
  // THREEBOT_MACHINE_POLL_MS is for the disposable fixture; a minute is plenty for real outages.
  const every = Math.max(500, Number(process.env.THREEBOT_MACHINE_POLL_MS) || 60_000);
  setInterval(tick, every).unref();
  setTimeout(tick, Math.min(every, 5_000)).unref();
  // Auto-upgrade full-access T3 peer links to direct routes when T3 advertises `linkClientPairing`.
  if (!secondaryProfile) {
    setTimeout(() => {
      void machines.autoPairEligible().then((upgraded) => {
        if (upgraded.length) {
          console.log(`machines: auto-paired ${upgraded.map((u) => u.environmentId).join(", ")} via T3 peer links`);
          events.emit("machines", { action: "paired" });
        }
      }).catch(() => {});
    }, 8_000).unref();
    // Periodically snapshot portable Bot context and sync cluster peers for unplanned failover readiness.
    const syncTick = async () => {
      const bots = await listBots().catch(() => []);
      for (const bot of bots) {
        if (bot.adopted || !bot.mainThreadId) continue;
        await captureBotSnapshot(bot.slug).catch(() => {});
      }
      await nodeSync.syncAll().catch(() => {});
    };
    setInterval(() => { void syncTick(); }, 5 * 60_000).unref();
  }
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

const createLocalProvisioner = () => startProvisioner({ t3Url: cfg.t3Url, token: localToken, beforeRequest: checkProfileT3, listBots: async () => (await listBots()).filter(bot => !importingSlugs.has(bot.slug)), saveBot, getSettings: settingsOrDefaults, writeInstructions: writeBotInstructions, localEnvironmentId });
let provisioner: ReturnType<typeof startProvisioner> | null = !remoteOnly && localToken ? createLocalProvisioner() : null;

// T3 settles a thread after a week idle; the threads Threebot owns stay active. A new thread is
// caught within the hour, long before it could settle.
const keepActive = () => {
  if (!remoteOnly && !localToken) return;
  void keepBotThreadsActive().catch((error) => console.error("[auto-settle]", (error as Error).message ?? error));
};
setTimeout(keepActive, 5_000).unref();
setInterval(keepActive, 3_600_000).unref();

// Settings → Labs → "Settle Bot threads in T3 Code": the user reads Bots in Threebot, so their threads
// stay out of T3's active list. Every minute, quiet Bot threads that a message woke are settled again.
let settling = false;
const settleBots = () => {
  if (settling || (!remoteOnly && !localToken)) return;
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
let pushNotifierStarted = false;
function activateLocalT3(nextToken: string) {
  const trimmed = nextToken.trim();
  if (!trimmed) return;
  localToken = trimmed;
  projectsClient.token = trimmed;
  localIdentity = null;
  if (!remoteOnly) {
    provisioner?.stop();
    provisioner = createLocalProvisioner();
  }
  if (!remoteOnly && !pushNotifierStarted) {
    pushNotifierStarted = true;
    pushNotifier.start();
  }
  events.emit("machines", { action: "connected" });
  void scanWatchdog();
}
if (!remoteOnly && localToken) {
  pushNotifierStarted = true;
  pushNotifier.start();
}
const setupRoutes = createSetupRoutes({
  t3Url: cfg.t3Url,
  tokenFile: setupTokenFile,
  hasLocalToken: () => Boolean(localToken),
  remoteOnly,
  secondaryProfile,
  isLocalRequest: (req) => isLocalProfileRequest(req, profileId, cfg.port),
  activateToken: activateLocalT3,
  emitEvent: (data) => events.emit("setup", data),
  send,
});

if (envTailnet) {
  if (!exposure.tailnetUsers.size) throw new Error("TAILNET_PORT needs TAILNET_USERS");
  await openTailnet(exposure.tailnetPort, [...exposure.tailnetUsers]);
}
// Tailscale and Cloudflare links switched on in Settings come back with the gateway.
if (!secondaryProfile) remoteAccess.boot().catch((e) => console.error("remote access", e));
const pidFile = path.join(dataRoot, "gateway.pid");
function stopGateway() {
  managedProfiles?.stop();
  environmentPool.closeAll();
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
const onListening = () => {
  console.log(`bot gateway on http://${cfg.host}:${cfg.port} → T3 ${cfg.t3Url}, bots in ${cfg.botsRoot}`);
  syncProfileGateways().catch((error) => console.error("Could not start Threebot profiles:", error));
  // Windows restarts the gateway by PID (it has no service manager to ask), and `threebot profile`
  // finds it here to send SIGHUP elsewhere. A read-only home only costs those, so a failed write stays quiet.
  if (!secondaryProfile) {
    try { writeFileSync(pidFile, String(process.pid)); } catch { /* best effort */ }
  }
};
if (anyPort) server.listen(anyPort, onListening);
else server.listen(cfg.port, cfg.host, onListening);
// A room turn that was running when the gateway stopped does not resume.
void roomEngine.recover().catch((err) => console.error("[rooms]", (err as Error).message));
