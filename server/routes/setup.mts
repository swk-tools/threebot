// Local-only guided setup endpoints for installing/starting T3 Code and activating the local bridge.
import type { IncomingMessage, ServerResponse } from "node:http";
import { findT3, isHeadless, probeT3, setupT3, type T3SetupDeps, type T3SetupStep } from "../t3-setup.mts";
import type { SendFn } from "./router.mts";

export type SetupTaskState = {
  state: "idle" | "running" | "done" | "error";
  step: T3SetupStep | null;
  message: string | null;
  error: string | null;
  /** Setup finished and saved the token, but T3 Code isn't running yet. */
  warning: string | null;
};

export type SetupStatus = {
  needsT3: boolean;
  remoteOnly: boolean;
  localAllowed: boolean;
  t3Url: string;
  t3Installed: boolean;
  t3Reachable: boolean;
  t3Version: string | null;
  platform: NodeJS.Platform;
  /** No graphical desktop on the Threebot machine: provider sign-in has to happen from a terminal. */
  headless: boolean;
  task: SetupTaskState;
};

export function createSetupRoutes({
  t3Url,
  tokenFile,
  hasLocalToken,
  remoteOnly,
  secondaryProfile,
  isLocalRequest,
  activateToken,
  emitEvent,
  send,
  platform = process.platform,
  deps = {},
}: {
  t3Url: string;
  tokenFile: string;
  hasLocalToken: () => boolean;
  remoteOnly: boolean;
  secondaryProfile: boolean;
  isLocalRequest: (req: IncomingMessage) => boolean;
  activateToken: (token: string) => Promise<void> | void;
  emitEvent?: (data: { needsT3: boolean; task: SetupTaskState }) => void;
  send: SendFn;
  platform?: NodeJS.Platform;
  deps?: T3SetupDeps;
}) {
  let task: SetupTaskState = { state: "idle", step: null, message: null, error: null, warning: null };
  let running: Promise<void> | null = null;

  function notify() {
    emitEvent?.({ needsT3: !remoteOnly && !hasLocalToken(), task: { ...task } });
  }

  async function statusFor(req: IncomingMessage): Promise<SetupStatus> {
    const localAllowed = !secondaryProfile && isLocalRequest(req);
    const t3Installed = Boolean(findT3({ platform, ...deps }));
    const probed = remoteOnly ? { reachable: false, version: null } : await probeT3(t3Url, { fetchImpl: deps.fetchImpl });
    return {
      needsT3: !remoteOnly && !hasLocalToken(),
      remoteOnly,
      localAllowed,
      t3Url,
      t3Installed,
      t3Reachable: probed.reachable,
      t3Version: probed.version,
      platform,
      headless: deps.headless ?? isHeadless({ platform, env: deps.env }),
      task: { ...task },
    };
  }

  function startSetup() {
    if (running) return running;
    task = { state: "running", step: "checking", message: "Checking for T3 Code…", error: null, warning: null };
    notify();
    const job = (async () => {
      try {
        const result = await setupT3({
          t3Url,
          tokenFile,
          installIfMissing: true,
          deps: { platform, ...deps },
          onProgress: (step, message) => {
            task = { state: "running", step, message, error: null, warning: null };
            notify();
          },
        });
        await activateToken(result.token);
        task = result.warning
          ? { state: "done", step: "ready", message: "Saved the T3 token. T3 Code isn't running yet.", error: null, warning: result.warning }
          : { state: "done", step: "ready", message: "Connected to T3 Code.", error: null, warning: null };
        notify();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        task = { state: "error", step: task.step, message: null, error: message, warning: null };
        notify();
      }
    })().finally(() => {
      if (running === job) running = null;
    });
    running = job;
    return job;
  }

  async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const p = url.pathname;
    if (p === "/api/setup" && req.method === "GET") {
      send(res, 200, await statusFor(req), { "cache-control": "no-store" });
      return true;
    }
    if (p === "/api/setup/t3" && req.method === "POST") {
      if (secondaryProfile || !isLocalRequest(req)) {
        send(res, 403, { error: "Install and connect T3 Code from the machine running Threebot." });
        return true;
      }
      if (remoteOnly) {
        send(res, 409, { error: "Local T3 Code is disabled in remote-only mode." });
        return true;
      }
      if (hasLocalToken() && (await probeT3(t3Url, { fetchImpl: deps.fetchImpl })).reachable) {
        task = { state: "done", step: "ready", message: "Connected to T3 Code.", error: null, warning: null };
        send(res, 200, await statusFor(req), { "cache-control": "no-store" });
        return true;
      }
      void startSetup();
      send(res, 202, await statusFor(req), { "cache-control": "no-store" });
      return true;
    }
    return false;
  }

  return { handle, startSetup, wait: () => running };
}
