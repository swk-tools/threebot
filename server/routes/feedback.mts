// HTTP routes for Bot-proposed GitHub issue feedback cards.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { FeedbackService } from "../github-feedback.mts";
import type { SendFn } from "./router.mts";

export function createFeedbackRoutes({
  service,
  send,
  readBody,
  requireJson,
}: {
  service: FeedbackService;
  send: SendFn;
  readBody: (req: IncomingMessage, limit?: number) => Promise<any>;
  requireJson: (req: IncomingMessage) => void;
}) {
  async function handle(req: IncomingMessage, res: ServerResponse, url: URL): Promise<boolean> {
    const p = url.pathname;
    if (p === "/api/feedback" && req.method === "GET") {
      const threadId = url.searchParams.get("thread") ?? undefined;
      const freshGh = url.searchParams.get("fresh") === "1";
      send(res, 200, await service.listForThread(threadId, { freshGh }), { "cache-control": "no-store" });
      return true;
    }
    const actionMatch = /^\/api\/feedback\/([a-zA-Z0-9_-]{4,80})\/(send|dismiss)$/.exec(p);
    if (actionMatch && req.method === "POST") {
      requireJson(req);
      const id = actionMatch[1];
      const action = actionMatch[2];
      const body = await readBody(req, 32 * 1024);
      if (action === "send") {
        const result = await service.sendProposal(id, {
          title: body?.title,
          body: body?.body,
          enableBackground: body?.enableBackground === true,
        });
        send(res, 200, result, { "cache-control": "no-store" });
        return true;
      }
      const result = await service.dismissProposal(id, {
        disableForever: body?.disableForever === true,
      });
      send(res, 200, result, { "cache-control": "no-store" });
      return true;
    }
    return false;
  }

  return { handle };
}
