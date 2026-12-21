import assert from "node:assert/strict";
import test from "node:test";
import { botBadge, notificationContent, notificationTarget, threadRoute } from "../src/lib/notification.ts";

test("a waiting notification carries the Bot icon, badge, vibration and timestamp", () => {
  const { title, options } = notificationContent({
    title: "Alpha",
    body: "Waiting for you",
    tag: "waiting:alpha:thread-1",
    url: "/?bot=alpha&thread=thread-1",
    icon: "/api/bots/alpha/avatar.png",
    badge: "/api/bots/alpha/badge.png",
    timestamp: 1_700_000_000_000,
  });
  assert.equal(title, "Alpha");
  assert.equal(options.body, "Waiting for you");
  assert.equal(options.tag, "waiting:alpha:thread-1");
  assert.equal(options.icon, "/api/bots/alpha/avatar.png");
  assert.equal(options.badge, "/api/bots/alpha/badge.png");
  assert.equal(options.timestamp, 1_700_000_000_000);
  assert.deepEqual(options.data, { url: "/?bot=alpha&thread=thread-1" });
  assert.equal("renotify" in options, false, "a replacement stays quiet");
});

test("malformed extras are dropped instead of reaching the browser", () => {
  const { title, options } = notificationContent({
    tag: "",
    timestamp: Number.NaN,
    badge: 42,
  });
  assert.equal(title, "Threebot");
  assert.equal(options.tag, "threebot", "the tag is never empty");
  assert.equal(options.timestamp, undefined);
  assert.equal(options.badge, undefined);
  assert.equal(options.icon, "/icon-192.png");
});

test("one tag per waiting conversation, one per Bot for a completion", () => {
  assert.deepEqual(notificationTarget("alpha", "waiting", "thread-1"), {
    tag: "waiting:alpha:thread-1",
    url: "/?bot=alpha&thread=thread-1",
  });
  assert.deepEqual(notificationTarget("alpha", "finished", "thread-1"), {
    tag: "alpha",
    url: "/?bot=alpha",
  });
});

test("a waiting notice links to its request card, on another machine too", () => {
  assert.deepEqual(notificationTarget("alpha", "waiting", "side-1", "request-9"), {
    tag: "waiting:alpha:side-1",
    url: "/?bot=alpha&thread=side-1&request=request-9",
  });
  // The tag keeps the store's key, so answering closes it; the link names thread and machine apart.
  assert.deepEqual(notificationTarget("alpha", "waiting", "environment:mac%2Dmini:thread-2", "request-3"), {
    tag: "waiting:alpha:environment:mac%2Dmini:thread-2",
    url: "/?bot=alpha&thread=thread-2&environment=mac-mini&request=request-3",
  });
});

test("a drawn avatar has its own badge; a photo has Threebot's", () => {
  assert.equal(botBadge({ slug: "alpha" }), "/api/bots/alpha/badge.png");
  assert.equal(botBadge({ slug: "alpha", avatarImage: "/api/bots/alpha/avatar/abc.png" }), "/api/push/badge.png", "a photo falls back to Threebot's own badge");
});

test("a waiting tag names its thread; other tags name none", async () => {
  const { waitingThread, waitingTag } = await import("../src/lib/notification.ts");
  assert.equal(waitingThread(waitingTag("alpha", "thread-1")), "thread-1");
  assert.equal(waitingThread(waitingTag("alpha", "a:b")), "a:b");
  assert.equal(waitingThread("alpha"), null);
  assert.equal(waitingThread("test:notification"), null);
});

test("a routine's thread on another machine keeps its machine in the link", () => {
  assert.deepEqual(threadRoute("environment:env%202:t%3A1"), { thread: "t:1", environment: "env 2" });
  assert.deepEqual(threadRoute("thread-1"), { thread: "thread-1" });
});
test("a second request while the first is still pending is new; a repeat of the same one is not", async () => {
  const { newlyPending, pendingRequestId } = await import("../src/lib/notification.ts");
  const waiting = (id) => ({ pendingRuntimeRequest: { id, kind: "user_input", blocking: false } });
  const idle = { pendingRuntimeRequest: null };
  assert.equal(pendingRequestId(waiting("request-1")), "request-1");
  assert.equal(pendingRequestId(idle), null);
  assert.equal(pendingRequestId(undefined), null);
  assert.equal(newlyPending(idle, waiting("request-1")), true, "the first request of a shell");
  assert.equal(newlyPending(waiting("request-1"), waiting("request-2")), true, "asked again while waiting");
  assert.equal(newlyPending(waiting("request-1"), waiting("request-1")), false, "a poll of the same request stays quiet");
  assert.equal(newlyPending(undefined, waiting("request-1")), true);
  assert.equal(newlyPending(waiting("request-1"), idle), false, "an answered request is not a new one");
  assert.equal(newlyPending(idle, idle), false);
});
