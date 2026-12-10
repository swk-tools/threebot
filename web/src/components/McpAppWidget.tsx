// An MCP App's interactive widget: the server's HTML in a sandboxed frame (scripts only: no same origin, no
// top navigation, no popups), talking to T3 Code over JSON-RPC postMessage. The widget may call the
// server's tools (`mcpApps.callTool`), read its resources (`mcpApps.readResource`) and update what the
// model sees (`mcpApps.updateModelContext`); nothing else is passed through.
import { useEffect, useMemo, useRef, useState } from "react";
import { t3Extensions, useT3Features } from "../lib/t3Extensions";
import { BOT_PAGE_CSP_META, BOT_PAGE_SANDBOX, injectBotPageHead } from "../lib/workspacePage";

type WidgetMessage = { jsonrpc?: unknown; id?: unknown; method?: unknown; params?: unknown };
export type WidgetReply = { jsonrpc: "2.0"; id: string | number; result?: unknown; error?: { code: number; message: string } };
export type WidgetCall = (action: "call-tool" | "read-resource" | "update-model-context", input: Record<string, unknown>) => Promise<{ result: unknown }>;

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** Answer one message from the widget. Notifications (no id) get no answer; unknown methods get -32601. */
export async function handleWidgetRequest(message: unknown, target: { threadId: string; server: string }, call: WidgetCall): Promise<WidgetReply | null> {
  if (!isRecord(message)) return null;
  const { id, method, params } = message as WidgetMessage;
  if (typeof id !== "string" && typeof id !== "number") return null;
  const args = isRecord(params) ? params : {};
  const reply = (result: unknown): WidgetReply => ({ jsonrpc: "2.0", id, result });
  const fail = (code: number, text: string): WidgetReply => ({ jsonrpc: "2.0", id, error: { code, message: text } });
  try {
    if (method === "ui/initialize") return reply({ host: "threebot", capabilities: { tools: true, resources: true, modelContext: true } });
    if (method === "tools/call") {
      if (typeof args.name !== "string" || !args.name) return fail(-32602, "tools/call needs a tool name");
      return reply((await call("call-tool", { ...target, tool: args.name, arguments: isRecord(args.arguments) ? args.arguments : {} })).result);
    }
    if (method === "resources/read") {
      if (typeof args.uri !== "string" || !args.uri) return fail(-32602, "resources/read needs a uri");
      return reply((await call("read-resource", { ...target, uri: args.uri })).result);
    }
    if (method === "ui/update-model-context") return reply((await call("update-model-context", { ...target, context: args.context ?? args })).result ?? {});
    return fail(-32601, `Method not found: ${String(method)}`);
  } catch (error) {
    return fail(-32000, error instanceof Error ? error.message : "The request failed");
  }
}

/** The HTML text in a `resources/read` result (`{ contents: [{ text, mimeType }] }`). */
export function widgetHtml(result: unknown): string | null {
  const contents = isRecord(result) && Array.isArray(result.contents) ? result.contents : [];
  const html = contents.find((item) => isRecord(item) && typeof item.text === "string" && (typeof item.mimeType !== "string" || /html/.test(item.mimeType)));
  return isRecord(html) && typeof html.text === "string" ? html.text : null;
}

export function McpAppWidget({ threadId, server, html, resourceUri, title = "App", height = 360, call = t3Extensions.mcpApp }: {
  threadId: string;
  server: string;
  html?: string;
  resourceUri?: string;
  title?: string;
  height?: number;
  call?: WidgetCall;
}) {
  const { features } = useT3Features();
  const supported = features.mcpApps === "supported";
  const frame = useRef<HTMLIFrameElement>(null);
  const [source, setSource] = useState<string | null>(html ?? null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!supported) return;
    if (html !== undefined) { setSource(html); return; }
    if (!resourceUri) return;
    let live = true;
    call("read-resource", { threadId, server, uri: resourceUri })
      .then(({ result }) => { if (live) { const text = widgetHtml(result); if (text) setSource(text); else setError("This app has nothing to show."); } },
        (failure: unknown) => { if (live) setError(failure instanceof Error ? failure.message : "Couldn't load the app."); });
    return () => { live = false; };
  }, [supported, html, resourceUri, threadId, server, call]);

  useEffect(() => {
    if (!supported) return;
    const onMessage = (event: MessageEvent) => {
      // Only this widget's own frame is answered; its origin is opaque ("null") by design.
      const target = frame.current?.contentWindow;
      if (!target || event.source !== target) return;
      void handleWidgetRequest(event.data, { threadId, server }, call).then((reply) => { if (reply) target.postMessage(reply, "*"); });
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [supported, threadId, server, call]);

  const safeSrcDoc = useMemo(() => (source === null ? null : injectBotPageHead(source, BOT_PAGE_CSP_META)), [source]);

  if (!supported) return null;
  if (error) return <p className="text-[12.5px] text-muted" role="note">{error}</p>;
  if (safeSrcDoc === null) return null;
  return (
    <iframe ref={frame} title={title} srcDoc={safeSrcDoc} sandbox={BOT_PAGE_SANDBOX} referrerPolicy="no-referrer"
      className="w-full rounded-xl border border-line bg-white" style={{ height }} />
  );
}
