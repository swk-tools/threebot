// Gateway room engine + HTTP routes wrapper (wiring multi-machine RPC, push notifications, and secret masking).
import type { IncomingMessage, ServerResponse } from "node:http";
import { roomIdentity } from "../bot-icons.mts";
import type { EnvironmentPool } from "../environment-pool.mts";
import type { Bot } from "../main-bot.mts";
import type { PushPayload } from "../push.mts";
import { createRoomEngine } from "../room-turn.mts";
import { createRoomRoutes } from "../rooms-routes.mts";
import type { LaunchDefaults } from "../rooms-threads.mts";
import type { RoomsStore } from "../rooms.mts";
import type { SendFn } from "./router.mts";

export function createGatewayRooms({
  rooms,
  environmentPool,
  environmentForRoomPayload,
  listBots,
  getBot,
  launchDefaults,
  freshContext,
  sendPush,
  maskText,
  send,
  readBody,
  requireJson,
  checkOrigin,
  log = (line: string) => console.log(line),
}: {
  rooms: RoomsStore;
  environmentPool: EnvironmentPool;
  environmentForRoomPayload: (payload: Record<string, unknown>) => Promise<string | null>;
  listBots: () => Promise<Bot[]>;
  getBot: (slug: string) => Promise<Bot | null>;
  launchDefaults: () => Promise<LaunchDefaults>;
  freshContext: () => Promise<boolean>;
  sendPush: (payload: PushPayload) => Promise<unknown>;
  maskText?: (text: string) => string;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
  checkOrigin: (req: IncomingMessage) => boolean;
  log?: (line: string) => void;
}) {
  const roomRpc = {
    call: async (tag: string, payload: Record<string, unknown>) =>
      environmentPool.call(await environmentForRoomPayload(payload), tag, payload),
    dispatch: async (command: object) =>
      environmentPool.dispatch(await environmentForRoomPayload(command as Record<string, unknown>), command),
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
      await sendPush({
        ...payload,
        tag: payload.url,
        ...await roomIdentity(bot),
        timestamp: Date.now(),
      });
    },
    maskText,
    log,
  });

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
    freshContext,
    maskText,
    send: (res: ServerResponse, status: number, body: unknown, headers?: Record<string, string>) => send(res, status, body, headers),
    readBody,
    requireJson,
    checkOrigin,
    log,
  });

  return {
    roomRpc,
    roomEngine,
    handle: roomRoutes.handle,
    recover: () => roomEngine.recover(),
  };
}
