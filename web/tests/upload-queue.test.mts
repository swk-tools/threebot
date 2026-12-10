import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, afterEach, beforeEach, test } from "node:test";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";
import {
  UploadError,
  computeRetryDelayMs,
  createUploadQueue,
  createXhrAttachmentUploader,
  uploadFileWithProgress,
  type XhrLike,
  type XhrProgressEvent,
} from "../src/lib/uploadQueue.ts";

// ---------- Fake XHR for deterministic progress, network errors, and aborts ----------

class FakeXhr implements XhrLike {
  method = "";
  url = "";
  headers: Record<string, string> = {};
  sentBody: unknown = null;
  status = 0;
  statusText = "";
  responseText = "";
  withCredentials = false;
  timeout = 0;
  aborted = false;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onabort: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  upload: { onprogress: ((event: XhrProgressEvent) => void) | null } = { onprogress: null };

  open(method: string, url: string) {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(name: string, value: string) {
    this.headers[name.toLowerCase()] = value;
  }
  send(body?: unknown) {
    this.sentBody = body;
  }
  abort() {
    this.aborted = true;
    this.onabort?.();
  }
  emitProgress(loaded: number, total: number, lengthComputable = true) {
    this.upload.onprogress?.({ loaded, total, lengthComputable });
  }
  succeed(status = 200, responseText = '{"ok":true}') {
    this.status = status;
    this.responseText = responseText;
    this.onload?.();
  }
  failHttp(status: number, responseText = "") {
    this.status = status;
    this.responseText = responseText;
    this.onload?.();
  }
  failNetwork() {
    this.onerror?.();
  }
}

function makeFile(name: string, size = 100, type = "image/png"): File {
  return new File([new Uint8Array(size)], name, { type });
}

// ---------- Upload queue & XHR unit tests ----------

test("uploadFileWithProgress emits real 0-100% progress percentages and handles cancellation", async () => {
  const xhr = new FakeXhr();
  const seen: number[] = [];
  const promise = uploadFileWithProgress({
    url: "/t3/upload/photo.png",
    file: makeFile("photo.png", 1000, "image/png"),
    onProgress: (pct) => seen.push(pct),
    createXhr: () => xhr,
  });

  assert.equal(xhr.method, "POST");
  assert.equal(xhr.url, "/t3/upload/photo.png");
  assert.equal(xhr.headers["content-type"], "image/png");
  assert.deepEqual(seen, [0]);

  xhr.emitProgress(250, 1000);
  xhr.emitProgress(500, 1000);
  xhr.emitProgress(500, 1000); // duplicate value deduplicated
  xhr.emitProgress(1000, 1000);
  xhr.succeed(200, '{"id":"att-1"}');

  const res = await promise;
  assert.equal(res.status, 200);
  assert.deepEqual(seen, [0, 25, 50, 100]);

  // AbortSignal cleanly aborts the XHR and marks error non-retryable.
  const xhr2 = new FakeXhr();
  const controller = new AbortController();
  const abortedPromise = uploadFileWithProgress({
    url: "/t3/upload/cancel.png",
    file: makeFile("cancel.png", 500),
    signal: controller.signal,
    createXhr: () => xhr2,
  });
  controller.abort();
  await assert.rejects(
    abortedPromise,
    (error: unknown) => error instanceof UploadError && error.aborted && !error.retryable,
  );
  assert.equal(xhr2.aborted, true);
});

test("computeRetryDelayMs doubles exponentially up to maxDelayMs", () => {
  assert.equal(computeRetryDelayMs(1, { baseDelayMs: 500, maxDelayMs: 5000 }), 500);
  assert.equal(computeRetryDelayMs(2, { baseDelayMs: 500, maxDelayMs: 5000 }), 1000);
  assert.equal(computeRetryDelayMs(3, { baseDelayMs: 500, maxDelayMs: 5000 }), 2000);
  assert.equal(computeRetryDelayMs(4, { baseDelayMs: 500, maxDelayMs: 5000 }), 4000);
  assert.equal(computeRetryDelayMs(5, { baseDelayMs: 500, maxDelayMs: 5000 }), 5000);
});

test("createUploadQueue retries transient failures with exponential backoff and supports manual Retry after failure", async () => {
  const scheduled: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  let attempts = 0;
  let clock = 1_000_000;
  const progressTrail: number[] = [];

  const queue = createUploadQueue<string>({
    maxAttempts: 3,
    baseDelayMs: 1_000,
    maxDelayMs: 10_000,
    isOnline: () => true,
    now: () => clock,
    bindOnlineEvents: false,
    schedule: (fn, ms) => {
      const entry = { fn, ms, cleared: false };
      scheduled.push(entry);
      return entry;
    },
    clearSchedule: (handle) => {
      (handle as { cleared: boolean }).cleared = true;
    },
    upload: async (_file, { onProgress }) => {
      attempts++;
      onProgress(40);
      progressTrail.push(40);
      if (attempts <= 3) {
        throw new UploadError("Temporary 503", { status: 503, retryable: true });
      }
      onProgress(100);
      progressTrail.push(100);
      return "uploaded-id";
    },
  });

  const [item] = queue.enqueue(makeFile("doc.pdf", 2048, "application/pdf"));
  // Wait for initial failure + backoff scheduling.
  await new Promise((r) => setImmediate(r));
  assert.equal(attempts, 1);
  assert.equal(queue.getSnapshot().items[0]!.status, "waiting-retry");
  assert.equal(scheduled.length, 1);
  assert.equal(scheduled[0]!.ms, 1_000);

  // Fire 1st retry (attempt 2) -> fails -> schedules 2_000ms backoff.
  clock += 1_000;
  scheduled[0]!.fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(attempts, 2);
  assert.equal(queue.getSnapshot().items[0]!.status, "waiting-retry");
  assert.equal(scheduled.length, 2);
  assert.equal(scheduled[1]!.ms, 2_000);

  // Fire 2nd retry (attempt 3, maxAttempts reached) -> settles into "failed".
  clock += 2_000;
  scheduled[1]!.fn();
  await new Promise((r) => setImmediate(r));
  assert.equal(attempts, 3);
  assert.equal(queue.getSnapshot().items[0]!.status, "failed");
  assert.equal(queue.getSnapshot().hasFailed, true);

  // Manual "Retry" trigger resets retry budget and succeeds on attempt 4.
  assert.equal(queue.retry(item!.id), true);
  await queue.waitForIdle();
  const final = queue.getSnapshot();
  assert.equal(final.items[0]!.status, "completed");
  assert.equal(final.items[0]!.progress, 100);
  assert.equal(final.items[0]!.result, "uploaded-id");
  assert.equal(final.overallProgress, 100);
  assert.equal(final.hasFailed, false);
  assert.ok(progressTrail.includes(40) && progressTrail.includes(100));
  queue.dispose();
});

test("createUploadQueue holds items while offline and auto-resumes when back online", async () => {
  let online = false;
  const xhrs: FakeXhr[] = [];
  const uploader = createXhrAttachmentUploader({
    resolveTarget: async (file) => ({ url: `/t3/upload/${file.name}`, meta: { id: `att-${file.name}` } }),
    createXhr: () => {
      const xhr = new FakeXhr();
      xhrs.push(xhr);
      return xhr;
    },
  });

  const queue = createUploadQueue({
    upload: uploader,
    isOnline: () => online,
    bindOnlineEvents: false,
  });

  queue.enqueue([makeFile("a.png", 100), makeFile("b.png", 300)]);
  assert.equal(queue.getSnapshot().isOffline, true);
  assert.deepEqual(
    queue.getSnapshot().items.map((item) => item.status),
    ["offline", "offline"],
  );
  assert.equal(xhrs.length, 0);

  // Coming online automatically pumps both items and tracks byte-weighted progress.
  online = true;
  queue.setOnline(true);
  await new Promise((r) => setImmediate(r));
  assert.equal(xhrs.length, 2);

  xhrs[0]!.emitProgress(100, 100);
  xhrs[0]!.succeed(200);
  xhrs[1]!.emitProgress(150, 300);
  await new Promise((r) => setImmediate(r));
  // 100 bytes at 100% + 300 bytes at 50% = 250 / 400 = 63%
  assert.equal(queue.getSnapshot().overallProgress, 63);

  xhrs[1]!.emitProgress(300, 300);
  xhrs[1]!.succeed(200);
  await queue.waitForIdle();
  assert.equal(queue.getSnapshot().overallProgress, 100);
  assert.deepEqual(
    queue.getSnapshot().items.map((item) => item.result),
    [{ id: "att-a.png" }, { id: "att-b.png" }],
  );
  queue.dispose();
});

// ---------- FannedThumbnails React component tests ----------

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() {
    super();
    channels.push(this);
  }
} as unknown as typeof MessageChannel;

const window = domWindow(new Window({ url: "http://upload.test/", width: 390, height: 844 }));
for (const key of ["window", "document", "navigator", "HTMLElement", "Element", "Node", "Event", "MouseEvent", "KeyboardEvent"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: window[key] });
}
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [
    {
      name: "fanned-thumbnails-test",
      resolveId: (id) => (id.endsWith("virtual:fanned-thumbnails") ? "\0fanned-thumbnails" : undefined),
      load: (id) =>
        id === "\0fanned-thumbnails"
          ? `
            export { createElement as h, act } from "react";
            export { createRoot } from "react-dom/client";
            export { FannedThumbnails } from ${JSON.stringify(`${src}components/FannedThumbnails.tsx`)};
          `
          : undefined,
    },
  ],
  ssr: { noExternal: true },
  build: { ssr: "virtual:fanned-thumbnails", write: false },
});

const entry = entryChunk(bundle);
const directory = await mkdtemp(join(tmpdir(), "bot-fanned-thumbs-"));
const filename = join(directory, "entry.mjs");
await writeFile(filename, entry.code);
const { h, act, createRoot, FannedThumbnails } = await import(pathToFileURL(filename).href);

let host: HTMLElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});
after(async () => {
  for (const channel of channels) {
    channel.port1.close();
    channel.port2.close();
  }
  await window.happyDOM.close();
  await rm(directory, { recursive: true, force: true });
});

test("FannedThumbnails renders 1-3 fanned items without overflow badge and shows +N badge for 4+ items", async () => {
  // 1 item
  await act(async () => {
    root.render(
      h(FannedThumbnails, {
        items: [{ id: "1", name: "photo.png", mimeType: "image/png", previewUrl: "blob:one" }],
      }),
    );
  });
  assert.equal(host.querySelectorAll("[data-fanned-card]").length, 1);
  assert.equal(host.querySelector("[data-overflow-badge]"), null);
  assert.equal(host.querySelector("img")?.getAttribute("src"), "blob:one");

  // 5 items -> 3 visible fanned cards + "+2" overflow badge, plus progress and manual Retry trigger
  let retried = 0;
  await act(async () => {
    root.render(
      h(FannedThumbnails, {
        items: [
          { id: "1", name: "one.png", mimeType: "image/png", previewUrl: "blob:one", status: "completed", progress: 100 },
          { id: "2", name: "report.pdf", mimeType: "application/pdf", status: "uploading", progress: 50 },
          { id: "3", name: "notes.txt", mimeType: "text/plain", previewUrl: "javascript:alert(1)", status: "failed", progress: 0 },
          { id: "4", name: "four.jpg", mimeType: "image/jpeg", status: "queued", progress: 0 },
          { id: "5", name: "five.jpg", mimeType: "image/jpeg", status: "queued", progress: 0 },
        ],
        onRetry: () => {
          retried++;
        },
      }),
    );
  });

  assert.equal(host.querySelectorAll("[data-fanned-card]").length, 3);
  const badge = host.querySelector("[data-overflow-badge]");
  assert.ok(badge);
  assert.equal(badge.textContent?.trim(), "+2");
  // Unsafe javascript: preview URL is never placed into an <img> tag.
  assert.equal(host.querySelectorAll("img").length, 1);
  // Progress bar and Retry button work cleanly.
  const bar = host.querySelector('[role="progressbar"]');
  assert.ok(bar);
  assert.equal(bar.getAttribute("aria-valuenow"), "30");
  const retryButton = [...host.querySelectorAll("button")].find((btn) => btn.textContent?.includes("Retry"));
  assert.ok(retryButton);
  await act(async () => retryButton.click());
  assert.equal(retried, 1);
});
