// Gateway authentication, session cookies, Cloudflare Access, Tailnet listener lifecycle,
// exponential login backoff limiter, and THREEBOT_TRUST_LOCAL helpers.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { existsSync, promises as fs, readFileSync } from "node:fs";
import { TLSSocket } from "node:tls";
import http, { type IncomingMessage } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import path from "node:path";
import { accessTokenFrom, createAccessVerifier } from "./access.mts";
import { createBrowserDevices, DEVICE_HEADER, type DeviceVerifyStatus } from "./browser-devices.mts";
import {
  createLoginLimiter,
  isDirectLocalRequest,
  isTrustedLocalRequest,
  trustLocalEnabled,
  type LoginLimiter,
} from "./auth-limiter.mts";
import { exposureConfig, onTailnet, tailnetUserAllowed } from "./exposure.mts";
import { createAccessStore, createRemoteAccess, createTailscale, hashPassword, passwordKey, remoteAppOrigin, verifyPassword, type StoredPassword } from "./remote-access.mts";
import { writeTextAtomic } from "./memory.mts";
import { hostnameOf, trustedHost, trustedHosts } from "./request-host.mts";
import { allowedOrigins } from "./request-origin.mts";
import { safeEqual } from "./safe-equal.mts";
import { createTailnetPeerVerifier } from "./tailnet-peer.mts";

export { createLoginLimiter, isDirectLocalRequest, isTrustedLocalRequest, trustLocalEnabled };

export const COOKIE = "bot_session";

export function cookies(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const [k, ...rest] = part.trim().split("=");
    if (!k) continue;
    const value = rest.join("=");
    // Cookies are shared by every port of a host, so another app's `100%` arrives here too. Keep it as it is.
    try { out[k] = decodeURIComponent(value); } catch { out[k] = value; }
  }
  return out;
}

export function isHttps(req: IncomingMessage): boolean {
  return req.headers["x-forwarded-proto"] === "https";
}

export interface GatewayAuthOptions {
  appDir: string;
  dataRoot: string;
  localPort: number;
  envPassword: string;
  appUrl: string;
  secondaryProfile: boolean;
  env?: Readonly<Record<string, string | undefined>>;
  onSessionRotated?: () => void;
  /** One app session ended: close the event streams too, which aren't among the sockets kept here. */
  onSessionEnded?: () => void;
  /** My Browser Labs switch: while false, device credentials are never accepted or reported. */
  browserLabOn?: () => Promise<boolean>;
}

export async function createGatewayAuth({
  appDir,
  dataRoot,
  localPort,
  envPassword,
  appUrl,
  secondaryProfile,
  env = process.env,
  onSessionRotated,
  onSessionEnded,
  browserLabOn = async () => false,
}: GatewayAuthOptions) {
  const secretPath = path.join(appDir, "session-secret");
  let sessionSecret = existsSync(secretPath) ? readFileSync(secretPath, "utf8").trim() : "";
  // An empty file is what a crash while writing it leaves behind, and anyone can sign with an empty secret.
  if (!sessionSecret) await writeTextAtomic(secretPath, sessionSecret = randomBytes(32).toString("hex"), 0o600);

  // Paired-browser device credentials (Phase 2a, behind Settings -> Labs -> My Browser).
  // Stored in its own 0600 file separate from browser-bridge's browser-devices.json and outside node-sync.
  const browserDevices = createBrowserDevices({ file: path.join(appDir, "browser-embed-devices.json") });
  browserDevices.setOnRevoke((deviceId) => closeDeviceSockets(deviceId));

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
    const v = raw.slice(0, i);
    const sig = raw.slice(i + 1);
    const expected = sign(v);
    if (!safeEqual(sig, expected)) return false;
    const [, exp, id] = v.split(".");
    return Number(exp) > Date.now() && !(id && revoked.has(id));
  }

  // Sessions handed to the phone app carry an id, so one can be ended without signing everyone out.
  const revokedPath = path.join(appDir, "revoked-sessions.json");
  const revoked = new Map<string, number>();
  try {
    for (const [id, exp] of Object.entries(JSON.parse(readFileSync(revokedPath, "utf8")) ?? {})) if (Number(exp) > Date.now()) revoked.set(id, Number(exp));
  } catch { /* none yet */ }

  /** A session for the phone app, ending with the browser's own. Null when this request has no password session. */
  function makeAppSession(req: IncomingMessage) {
    const own = cookies(req)[COOKIE];
    if (!validSession(own)) return null;
    const exp = Number(own.split(".")[1]);
    const v = `v1.${exp}.${randomBytes(16).toString("hex")}`;
    return { value: `${v}.${sign(v)}`, expires: Math.floor(exp / 1000) };
  }

  /** Ends the phone app's session this request carries. A browser's own has no id and isn't touched. */
  async function revokeAppSession(req: IncomingMessage) {
    const raw = cookies(req)[COOKIE];
    const [, exp, id, sig] = raw?.split(".") ?? [];
    if (!sig || !validSession(raw)) return;
    for (const [old, until] of revoked) if (until <= Date.now()) revoked.delete(old);
    revoked.set(id, Number(exp));
    // Its open connections were let in by it; the others come back by themselves.
    dropUpgraded();
    onSessionEnded?.();
    // Signing out goes on without the disk; the session then ends for good when it can be written, or expires.
    await writeTextAtomic(revokedPath, JSON.stringify(Object.fromEntries(revoked)), 0o600)
      .catch((error) => console.error(`Couldn't save an ended app session: ${(error as Error).message}`));
  }

  /** A new password signs everyone out: sessions from before it stop working. */
  async function rotateSessionSecret() {
    sessionSecret = randomBytes(32).toString("hex");
    await writeTextAtomic(secretPath, sessionSecret, 0o600);
    // Changing the password revokes every paired browser too (reloadSessionSecret does not).
    // Even if persisting the device file fails, revokeAll cuts live connections in finally; never block session teardown.
    await browserDevices.revokeAll().catch((error) => console.warn("browser devices: revokeAll failed after password change:", (error as Error).message));
    onSessionRotated?.();
  }

  // BOT_PASSWORD changes with a restart, not through Settings, so sessions from before it are ended here. The file
  // holds a salted hash of the password the last start had, or null when the environment set none.
  const lastPasswordPath = path.join(appDir, "last-env-password.json");
  /** Undefined when the file is missing or damaged: there is nothing to compare with, and nobody is signed out. */
  async function readLastPassword(): Promise<StoredPassword | null | undefined> {
    try {
      const last = JSON.parse(await fs.readFile(lastPasswordPath, "utf8")) as Partial<StoredPassword> | null;
      const whole = last === null || (typeof last.salt === "string" && typeof last.hash === "string" && Buffer.from(last.hash, "base64").length === 32);
      return whole ? last as StoredPassword | null : undefined;
    } catch {
      return undefined;
    }
  }
  const lastPassword = await readLastPassword();
  const passwordKept = envPassword ? await verifyPassword(envPassword, lastPassword) : lastPassword === null;
  if (!passwordKept) {
    try {
      if (lastPassword !== undefined) {
        // Linked machines share this secret. Working the new one out from the old one and the password keeps them the
        // same once both have the new password. Nothing reads the secret yet, so there is nobody to tell.
        sessionSecret = await passwordKey(sessionSecret, envPassword ?? "");
        await writeTextAtomic(secretPath, sessionSecret, 0o600);
        await browserDevices.revokeAll();
      }
      await writeTextAtomic(lastPasswordPath, JSON.stringify(envPassword ? await hashPassword(envPassword) : null), 0o600);
    } catch (error) {
      // A folder that can't be written must not stop the gateway from starting.
      console.warn("couldn't save the new sign-in secret after BOT_PASSWORD changed:", (error as Error).message);
    }
  }

  async function reloadSessionSecret() {
    sessionSecret = (await fs.readFile(secretPath, "utf8")).trim();
    onSessionRotated?.();
  }

  // Requests that came through Cloudflare Access with a valid token for an allowed email skip the password.
  const accessEmails = (env.CF_ACCESS_EMAILS ?? "").split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
  const verifyAccess = createAccessVerifier({
    teamDomain: env.CF_ACCESS_TEAM_DOMAIN,
    aud: env.CF_ACCESS_AUD,
    emails: accessEmails,
  });

  const originPolicy = { allowed: allowedOrigins(env as NodeJS.ProcessEnv), allowLoopback: !verifyAccess && !secondaryProfile };
  const exposure = exposureConfig(env as NodeJS.ProcessEnv);
  // Ways in that carry no per-host credential also need a Host that DNS rebinding can't fake (request-host.mts).
  const hostsTrusted = trustedHosts(env);
  const refusedHosts = new Set<string>();
  function hostAllowed(req: IncomingMessage, tailnet = false): boolean {
    if (trustedHost(req, hostsTrusted, { tailnet })) return true;
    const name = hostnameOf(req.headers.host).slice(0, 120) || "(none)";
    if (refusedHosts.size < 50 && !refusedHosts.has(name)) {
      refusedHosts.add(name);
      console.warn(`refused sign-in-free access for host ${name}: add it to ALLOWED_HOSTS in .env if that's this machine`);
    }
    return false;
  }
  const tailnetPeer = createTailnetPeerVerifier({ env });
  const refusedTailnetReasons = new Set<string>();
  let warnedTailnetPassword = false;
  function tailnetRequestAllowed(req: IncomingMessage): boolean {
    if (!hostAllowed(req, true)) return false;
    if (!tailnetUserAllowed(req, exposure)) return false;
    const peer = tailnetPeer.verifyPeer(req);
    if (!peer.ok) {
      if (!refusedTailnetReasons.has(peer.reason)) {
        refusedTailnetReasons.add(peer.reason);
        console.warn(`refused tailnet request (${peer.reason}): requests on the tailnet listener must arrive through tailscale serve from another tailnet device`);
      }
      return false;
    }
    return true;
  }
  // TAILNET_PORT=0 with TAILNET_USERS takes any free port, as PORT=0 does; the startup line prints it.
  const envTailnet = exposure.tailnetPort > 0 || (env.TAILNET_PORT === "0" && exposure.tailnetUsers.size > 0);
  const loginLimiter: LoginLimiter = createLoginLimiter();

  let mainServer: http.Server | null = null;
  let tailnetServer: http.Server | null = null;

  // Open WebSockets outlive the cookie or listener that let them in, so access changes close them.
  // Upgrade requests arrive on the server's TCP sockets, so these are net.Sockets (closeTailnet reads localPort).
  const upgraded = new Set<Socket>();
  function dropUpgraded(match: (socket: Socket) => boolean = () => true) {
    for (const socket of upgraded) if (match(socket)) socket.destroy();
  }

  // Upgraded sockets are tagged with the device id they authenticated with (gateway.mts),
  // so revoking one browser drops only its own live WebSockets. Registered hooks (e.g. SSE)
  // close their per-device transports the same way.
  const deviceRevokeHooks = new Set<(deviceId: string) => void>();
  const deviceCloseAllHooks = new Set<() => void>();
  function closeDeviceSockets(deviceId: string) {
    dropUpgraded((socket) => (socket as Socket & { threebotDeviceId?: string }).threebotDeviceId === deviceId);
    for (const hook of deviceRevokeHooks) hook(deviceId);
  }
  function closeAllDeviceConnections() {
    dropUpgraded((socket) => Boolean((socket as Socket & { threebotDeviceId?: string }).threebotDeviceId));
    for (const hook of deviceCloseAllHooks) hook();
  }
  function onDeviceRevoked(hook: (deviceId: string) => void): void {
    deviceRevokeHooks.add(hook);
  }
  function onAllDevicesClosed(hook: () => void): void {
    deviceCloseAllHooks.add(hook);
  }
  async function deviceIdFromRequest(req: IncomingMessage): Promise<string | null> {
    if (!(await browserLabOn())) return null;
    const { status, device } = browserDevices.verifyHeader(req.headers[DEVICE_HEADER]);
    return status === "valid" ? device!.id : null;
  }
  async function deviceStatusFromRequest(req: IncomingMessage): Promise<DeviceVerifyStatus | undefined> {
    if (!(await browserLabOn())) return undefined;
    return browserDevices.verifyHeader(req.headers[DEVICE_HEADER]).status;
  }

  async function openTailnet(port: number, users: string[]) {
    // This port trusts the Tailscale-User-Login header, so only a local `tailscale serve` may reach it.
    if (!users.length) throw new Error("The Tailscale listener needs at least one allowed user");
    exposure.tailnetUsers = new Set(users.map((user) => String(user).toLowerCase()));
    if (tailnetServer && exposure.tailnetPort === port) return;
    await closeTailnet();
    const listener = http.createServer((req, res) => mainServer?.emit("request", req, res));
    listener.on("upgrade", (req, socket, head) => mainServer?.emit("upgrade", req, socket, head));
    await new Promise<void>((resolve, reject) => {
      listener.once("error", reject);
      listener.listen(port, "127.0.0.1", resolve);
    });
    tailnetServer = listener;
    exposure.tailnetPort = (listener.address() as AddressInfo).port;
    console.log(`tailnet listener on 127.0.0.1:${exposure.tailnetPort}`);
    if (!tailnetPeer.enforcesPeerUid && !warnedTailnetPassword && !(await passwordRequired())) {
      warnedTailnetPassword = true;
      console.warn("tailnet listener: set a Threebot password (threebot password or Settings -> Remote access) to prevent other local processes from spoofing Tailscale headers on this OS");
    }
  }

  async function closeTailnet() {
    const listener = tailnetServer;
    const port = exposure.tailnetPort;
    tailnetServer = null;
    exposure.tailnetPort = 0;
    if (!listener) return;
    // closeAllConnections leaves upgraded sockets alone, and close() waits for them.
    dropUpgraded((socket) => socket.localPort === port);
    await new Promise<void>((resolve) => {
      listener.close(() => resolve());
      listener.closeAllConnections?.();
    });
  }

  const tailscale = createTailscale();
  const remoteAccess = createRemoteAccess({
    store: createAccessStore(path.join(appDir, "access.json")),
    home: dataRoot,
    localPort,
    urlFile: path.join(appDir, "tunnel-url"),
    exposure,
    envPassword,
    envTailnet,
    openTailnet,
    closeTailnet,
    tailscale,
  });

  const cloudflareAccess = verifyAccess
    ? { emails: accessEmails, url: exposure.landingOnly ? null : remoteAppOrigin(appUrl) }
    : null;
  const accessStatus = async () => ({
    ...(await remoteAccess.status()),
    cloudflareAccess,
    landingOnly: exposure.landingOnly,
    localOnly: secondaryProfile,
  });

  const passwordRequired = async () => Boolean(envPassword) || (await remoteAccess.hasPassword());
  async function passwordMatches(password: string) {
    if (envPassword) return safeEqual(password, envPassword);
    return remoteAccess.verify(password);
  }

  const publicPortClosed = (req: IncomingMessage) => exposure.landingOnly && !onTailnet(req, exposure);

  type RequestAuth = { kind: "cookie" } | { kind: "device"; deviceId: string } | { kind: "none" };

  /** Single atomic auth decision shared by authed(), hasCookieSession(), and gateway routing (eliminates TOCTOU and precedence drift). */
  async function authenticateRequest(req: IncomingMessage, allowDevice = true): Promise<RequestAuth> {
    const checkDevice = async (): Promise<RequestAuth> => {
      if (!allowDevice || !(await browserLabOn())) return { kind: "none" };
      const { status, device } = browserDevices.verifyHeader(req.headers[DEVICE_HEADER]);
      return status === "valid" && device ? { kind: "device", deviceId: device.id } : { kind: "none" };
    };
    const jar = cookies(req);
    const hasCookie = validSession(jar[COOKIE]);

    // A direct Wi-Fi client must always have a current password session, even during a settings change.
    if (req.socket instanceof TLSSocket) {
      if (!(await passwordRequired())) return { kind: "none" };
      return hasCookie ? { kind: "cookie" } : await checkDevice();
    }
    // Tailscale identity is the only way in on this port, and it counts nowhere else.
    if (onTailnet(req, exposure)) {
      if (!tailnetRequestAllowed(req)) return { kind: "none" };
      if (await passwordRequired()) return hasCookie ? { kind: "cookie" } : await checkDevice();
      return { kind: "cookie" };
    }
    // Explicit THREEBOT_TRUST_LOCAL opt-in: only unproxied direct loopback requests with a loopback Host.
    if (isTrustedLocalRequest(req, { env })) return { kind: "cookie" };
    if (verifyAccess) {
      const accessToken = accessTokenFrom(req, jar);
      if (accessToken && (await verifyAccess(accessToken))) return { kind: "cookie" };
    }
    if (await passwordRequired()) return hasCookie ? { kind: "cookie" } : await checkDevice();
    // No password: Cloudflare Access is the only way in. Without Access configured either, it's an open dev setup.
    return !verifyAccess && hostAllowed(req) ? { kind: "cookie" } : { kind: "none" };
  }

  /** Session WITHOUT a device credential: exact same precedence as authed(), minus X-Threebot-Device. */
  async function hasCookieSession(req: IncomingMessage): Promise<boolean> {
    return (await authenticateRequest(req, false)).kind === "cookie";
  }

  async function authed(req: IncomingMessage): Promise<boolean> {
    return (await authenticateRequest(req, true)).kind !== "none";
  }

  function canLogin(req: IncomingMessage): boolean {
    if (onTailnet(req, exposure)) return tailnetRequestAllowed(req);
    return true;
  }

  /** Stable non-secret identifier for the authenticated browser/user session (e.g. OAuth PKCE callback binding). */
  function sessionIdFromRequest(req: IncomingMessage): string | null {
    if (onTailnet(req, exposure)) {
      const user = String(req.headers["tailscale-user-login"] ?? "").trim().toLowerCase();
      return user ? `tailnet:${user}` : null;
    }
    const jar = cookies(req);
    if (jar[COOKIE] && validSession(jar[COOKIE])) {
      return `session:${createHash("sha256").update(jar[COOKIE]).digest("hex").slice(0, 24)}`;
    }
    const accessToken = accessTokenFrom(req, jar);
    const tokenValue = Array.isArray(accessToken) ? accessToken[0] : accessToken;
    if (tokenValue) {
      return `access:${createHash("sha256").update(tokenValue).digest("hex").slice(0, 24)}`;
    }
    return null;
  }

  return {
    cookieName: COOKIE,
    secretPath,
    sign,
    makeSession,
    validSession,
    makeAppSession,
    revokeAppSession,
    sessionIdFromRequest,
    rotateSessionSecret,
    reloadSessionSecret,
    loginLimiter,
    verifyAccess,
    hasAccess: Boolean(verifyAccess),
    accessEmails,
    cloudflareAccess,
    originPolicy,
    exposure,
    envTailnet,
    publicPortClosed,
    upgraded,
    dropUpgraded,
    browserDevices,
    closeDeviceSockets,
    closeAllDeviceConnections,
    onDeviceRevoked,
    onAllDevicesClosed,
    deviceIdFromRequest,
    deviceStatusFromRequest,
    authenticateRequest,
    hasCookieSession,
    openTailnet,
    closeTailnet,
    tailscale,
    remoteAccess,
    accessStatus,
    passwordRequired,
    passwordMatches,
    authed,
    canLogin,
    isOnTailnet: (req: IncomingMessage) => onTailnet(req, exposure),
    isTrustedLocal: (req: IncomingMessage) => isTrustedLocalRequest(req, { env }),
    attachServer(server: http.Server) {
      mainServer = server;
    },
    async bootTailnet() {
      if (envTailnet) {
        if (!exposure.tailnetUsers.size) throw new Error("TAILNET_PORT needs TAILNET_USERS");
        await openTailnet(exposure.tailnetPort, [...exposure.tailnetUsers]);
      }
    },
  };
}

export type GatewayAuth = Awaited<ReturnType<typeof createGatewayAuth>>;
