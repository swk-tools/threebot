// System update & channel management routes:
//   GET    /api/system
//   PUT    /api/system/auto-update
//   DELETE /api/system/update-notice
//   POST   /api/system/update
//   GET    /api/updates
//   PUT    /api/updates/channel
import type { IncomingMessage } from "node:http";
import path from "node:path";
import { createAutoUpdater, createAutoUpdateStore, versionInstalled } from "../auto-update.mts";
import {
  channelFor,
  createUpdateChecker,
  DEFAULT_UPDATE_INTERVAL_MS,
  DEFAULT_UPDATE_JITTER_RATIO,
  installedRuntime,
  runtimePaths,
  startUpdateChecks,
  startUpdater,
  updateLogger,
  type ReleaseChannel,
} from "../release.mts";
import { createRouter, type SendFn } from "./router.mts";

export function createUpdateRoutes({
  appDir,
  dataRoot,
  version,
  selfUpdating,
  secondaryProfile,
  getUpdateChannel,
  setUpdateChannel,
  busyThreads,
  send,
  readBody,
  requireJson,
}: {
  appDir: string;
  dataRoot: string;
  version: string;
  selfUpdating: boolean;
  secondaryProfile: boolean;
  getUpdateChannel: () => ReleaseChannel;
  setUpdateChannel: (channel: unknown) => Promise<ReleaseChannel>;
  busyThreads: () => Promise<unknown[]>;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
}) {
  const checkUpdates = createUpdateChecker({
    version,
    ttlMs: DEFAULT_UPDATE_INTERVAL_MS,
    jitterRatio: DEFAULT_UPDATE_JITTER_RATIO,
    channel: getUpdateChannel,
  });

  let updating: { version: string; startedAt: number } | null = null;

  /**
   * Settings → Updates, and the automatic update: hand the update to `threebot update`, which swaps versions
   * and restarts this service. The automatic update passes the `target` it decided on, and `onExit` to hear
   * about an updater that ended while this gateway still runs (macOS: on Linux systemd-run returns at once).
   */
  async function startSelfUpdate({ target, onExit }: { target?: string; onExit?: (version: string, code: number | null) => void } = {}) {
    if (!selfUpdating) {
      throw Object.assign(
        new Error("This copy can't update itself. Install Threebot with the installer and run it as a service, or update it with `git pull` and `npm run setup`."),
        { status: 409 },
      );
    }
    const channel = getUpdateChannel();
    const { updateAvailable, latest, error } = target
      ? { updateAvailable: true, latest: { version: target }, error: null }
      : await checkUpdates({ force: true });
    if (error) throw Object.assign(new Error(error), { status: 502 });
    if (!updateAvailable) return { started: false, version };
    // An available update always names its release.
    if (updating) return { started: true, version: latest!.version };
    const allowDowngrade = channel !== channelFor(version);
    const child = startUpdater(latest!.version, { channel, allowDowngrade });
    updating = { version: latest!.version, startedAt: Date.now() };
    child.on("exit", (code) => {
      updating = null;
      if (process.platform !== "linux") onExit?.(latest!.version, code);
    });
    return { started: true, version: latest!.version };
  }

  const updateLog = updateLogger(dataRoot, { print: null });
  const autoUpdate = createAutoUpdater({
    store: createAutoUpdateStore(path.join(appDir, "auto-update.json")),
    // Its lines go to gateway.log and, with the updater's own, to logs/update.log.
    version,
    isBusy: busyThreads,
    installed: versionInstalled(runtimePaths(dataRoot).versions),
    log: (line) => {
      console.log(line);
      updateLog(line);
    },
    install: async (target) => {
      await startSelfUpdate({
        target,
        onExit: (v, code) => void autoUpdate.failed(v, new Error(`the updater exited (${code}) without switching`)),
      });
    },
  });

  async function buildStatus(force: boolean) {
    const updates = await checkUpdates({ force });
    const updateChannel = getUpdateChannel();
    return {
      version,
      installed: installedRuntime(),
      service: process.env.THREEBOT_SERVICE === "1",
      updateChannel,
      ...updates,
      channel: updateChannel,
      ...(await autoUpdate.status()),
    };
  }

  const router = createRouter();

  router.get("/api/system", async ({ res, url }) => {
    return send(res, 200, await buildStatus(url.searchParams.get("check") === "1"));
  });

  router.put("/api/system/auto-update", async ({ req, res }) => {
    const { auto } = await readBody(req, 4096);
    if (typeof auto !== "boolean") return send(res, 400, { error: "auto must be true or false" });
    await autoUpdate.setAuto(auto);
    return send(res, 200, await autoUpdate.status());
  });

  router.delete("/api/system/update-notice", async ({ res, url }) => {
    await autoUpdate.dismiss(url.searchParams.get("at"));
    return send(res, 200, await autoUpdate.status());
  });

  router.post("/api/system/update", async ({ res }) => {
    return send(res, 202, await startSelfUpdate());
  });

  router.get("/api/updates", async ({ res, url }) => {
    const force = url.searchParams.get("check") === "1" || url.searchParams.get("force") === "1";
    return send(res, 200, await buildStatus(force), { "cache-control": "no-store" });
  });

  router.put("/api/updates/channel", async ({ req, res }) => {
    requireJson(req);
    const body = await readBody(req, 4096);
    const requested = body && typeof body === "object"
      ? (body.channel ?? body.updateChannel)
      : undefined;
    const channel = await setUpdateChannel(requested);
    return send(res, 200, { ok: true, channel, updateChannel: channel, version }, { "cache-control": "no-store" });
  });

  async function boot() {
    if (secondaryProfile) return;
    // An update this gateway's predecessor started either worked or rolled back; record which for the app.
    await autoUpdate.settle().catch((error) => console.error("auto-update: couldn't read its state", error));
    // Copies that can update themselves check on their own, so the sidebar's update button shows without
    // anyone opening Settings, and an automatic update can start. The checker answers from its stored
    // result until a check is due; the automatic update acts once per new answer.
    if (selfUpdating) {
      startUpdateChecks(() =>
        checkUpdates().then(autoUpdate.consider).catch((error) => console.error("auto-update failed", error)),
      );
    }
  }

  return {
    handle: router.handle,
    checkUpdates,
    startSelfUpdate,
    autoUpdate,
    boot,
  };
}
