import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { createEmbedAuth, normalizeThreebotAddress } from "../src/embed-auth.mts";
import { EMBED_MAX_MESSAGE_BYTES, parseThreebotMessage, postToThreebot } from "../src/embed-bridge.mts";

describe("embed-bridge", () => {
  test("parses all 4 allowed message types and rejects unknown or off-contract payloads", () => {
    assert.deepEqual(
      parseThreebotMessage({ v: 1, type: "threebot:ready", appVersion: "1.0.0", protocol: 1 }),
      { v: 1, type: "threebot:ready", appVersion: "1.0.0", protocol: 1 },
    );
    assert.deepEqual(
      parseThreebotMessage({
        v: 1,
        type: "threebot:context",
        bot: { slug: "bolt", name: "Bolt", color: "#5865f2" },
        threadId: "t-1",
        mcp: "registered",
        locale: "en",
        theme: { dark: true, bg: "#0b0b0d", fg: "rgb(245, 245, 247)", border: "rgba(255, 255, 255, 0.1)" },
      }),
      {
        v: 1,
        type: "threebot:context",
        bot: { slug: "bolt", name: "Bolt", color: "#5865f2" },
        threadId: "t-1",
        mcp: "registered",
        locale: "en",
        theme: { dark: true, bg: "#0b0b0d", fg: "rgb(245, 245, 247)", border: "rgba(255, 255, 255, 0.1)" },
      },
    );
    assert.deepEqual(
      parseThreebotMessage({
        v: 1,
        type: "threebot:share-request",
        id: "r1",
        bot: "bolt",
        threadId: "t-1",
        tabId: 42,
        expectedOrigin: "https://example.com",
        clientMessageId: "m1",
      }),
      {
        v: 1,
        type: "threebot:share-request",
        id: "r1",
        bot: "bolt",
        threadId: "t-1",
        tabId: 42,
        expectedOrigin: "https://example.com",
        clientMessageId: "m1",
      },
    );
    assert.deepEqual(
      parseThreebotMessage({ v: 1, type: "threebot:share-cancel", taskId: "lease-1" }),
      { v: 1, type: "threebot:share-cancel", taskId: "lease-1" },
    );

    assert.equal(parseThreebotMessage(null), null);
    assert.equal(parseThreebotMessage({ v: 2, type: "threebot:ready" }), null);
    assert.equal(parseThreebotMessage({ v: 1, type: "threebot:eval", code: "1+1" }), null);
    assert.equal(parseThreebotMessage({ v: 1, type: "threebot:ready", appVersion: "x".repeat(EMBED_MAX_MESSAGE_BYTES) }), null);
  });

  test("sanitizes invalid bot slugs, unsafe bot.color, and unsafe CSS theme colors", () => {
    const badSlug = parseThreebotMessage({
      v: 1,
      type: "threebot:context",
      bot: { slug: "../evil", name: "Evil", color: null },
      threadId: null,
      mcp: "missing",
      theme: {
        dark: false,
        bg: "#ffffff",
        fg: "url(javascript:alert(1))",
        border: "red; position:fixed",
      },
    });
    assert.ok(badSlug && badSlug.type === "threebot:context");
    assert.equal(badSlug.bot, null);
    assert.deepEqual(badSlug.theme, { dark: false, bg: "#ffffff" });

    const badBotColor = parseThreebotMessage({
      v: 1,
      type: "threebot:context",
      bot: { slug: "bolt", name: "Bolt", color: "url(evil)" },
      threadId: null,
      mcp: "registered",
    });
    assert.ok(badBotColor && badBotColor.type === "threebot:context");
    assert.equal(badBotColor.bot?.color, null);
  });

  test("postToThreebot always targets exact origin and rejects wildcard, empty, or oversized payloads", () => {
    const sent: Array<{ msg: unknown; origin: string }> = [];
    const target = { postMessage: (msg: unknown, origin: string) => sent.push({ msg, origin }) };
    assert.equal(postToThreebot(target, "https://bots.example", { v: 1, type: "ext:hello" }), true);
    assert.deepEqual(sent, [{ msg: { v: 1, type: "ext:hello" }, origin: "https://bots.example" }]);
    assert.equal(postToThreebot(target, "*", { v: 1, type: "ext:hello" }), false);
    assert.equal(postToThreebot(target, "", { v: 1, type: "ext:hello" }), false);
    assert.equal(postToThreebot(null, "https://bots.example", { v: 1, type: "ext:hello" }), false);
    assert.equal(postToThreebot(target, "https://bots.example", { big: "a".repeat(EMBED_MAX_MESSAGE_BYTES) }), false);
  });
});

describe("embed-auth", () => {
  const VALID_DEVICE_ID = "0123456789abcdef";
  const VALID_CRED = `tbd1.${VALID_DEVICE_ID}.${"A".repeat(43)}`;

  function installFakeChrome() {
    const localStore = new Map<string, unknown>();
    const sessionStore = new Map<string, unknown>();
    const dnrCalls: Array<{ removeRuleIds?: number[]; addRules?: unknown[] }> = [];
    const area = (map: Map<string, unknown>) => ({
      get: async (key: string) => (map.has(key) ? { [key]: map.get(key) } : {}),
      set: async (items: Record<string, unknown>) => {
        for (const [k, v] of Object.entries(items)) map.set(k, v);
      },
      remove: async (key: string) => { map.delete(key); },
    });
    (globalThis as any).chrome = {
      runtime: { id: "ext-id-123" },
      storage: { local: area(localStore), session: area(sessionStore) },
      declarativeNetRequest: {
        updateSessionRules: async (opts: { removeRuleIds?: number[]; addRules?: unknown[] }) => {
          dnrCalls.push(opts);
        },
      },
    };
    return { localStore, sessionStore, dnrCalls };
  }

  test("normalizeThreebotAddress enforces https or loopback 127.0.0.1/localhost", () => {
    assert.deepEqual(normalizeThreebotAddress("https://bots.ts.net:10005/"), { address: "https://bots.ts.net:10005", origin: "https://bots.ts.net:10005" });
    assert.deepEqual(normalizeThreebotAddress("http://127.0.0.1:3780"), { address: "http://127.0.0.1:3780", origin: "http://127.0.0.1:3780" });
    assert.deepEqual(normalizeThreebotAddress("http://localhost:3780/foo"), { address: "http://localhost:3780", origin: "http://localhost:3780" });
    assert.equal(normalizeThreebotAddress("http://[::1]:3780"), null);
    assert.equal(normalizeThreebotAddress("http://remote.example:3780"), null);
    assert.equal(normalizeThreebotAddress("javascript:alert(1)"), null);
    assert.equal(normalizeThreebotAddress("file:///etc/passwd"), null);
  });

  test("ARGUS-01 & ARGUS-03: anchored HTTP+WS DNR rules, initiatorDomains, SW-restart pending persistence, and no secret leak", async () => {
    const { localStore, sessionStore, dnrCalls } = installFakeChrome();
    const bridgeCalls: Array<{ address: string; code: string }> = [];
    let changes = 0;
    const auth1 = createEmbedAuth({
      onChange: () => { changes++; },
      onBridgeCode: async (address, code) => { bridgeCalls.push({ address, code }); },
    });

    const started = await auth1.startPair("https://bots.ts.net:10005");
    assert.equal(started.ok, true);
    if (!started.ok) return;
    const params = new URLSearchParams(new URL(started.url).hash.slice(1));
    assert.equal(params.get("ext"), "ext-id-123");
    const nonce = params.get("n")!;
    assert.equal(params.get("c"), started.code);

    // Simulate MV3 Service Worker restart: new createEmbedAuth instance recovers pending from chrome.storage.session
    const auth2 = createEmbedAuth({
      onChange: () => { changes++; },
      onBridgeCode: async (address, code) => { bridgeCalls.push({ address, code }); },
    });
    const pendingPublic = await auth2.publicState();
    assert.deepEqual(pendingPublic, {
      address: "https://bots.ts.net:10005",
      origin: "https://bots.ts.net:10005",
      paired: false,
      pendingCode: started.code,
    });
    assert.equal("nonce" in (pendingPublic as Record<string, unknown>), false);

    // Wrong origin, wrong nonce, and mismatched deviceId/credential prefix rejected
    assert.deepEqual(
      await auth2.handleExternalMessage(
        { v: 1, type: "threebot:device-credential", nonce, deviceId: VALID_DEVICE_ID, credential: VALID_CRED },
        { origin: "https://evil.example" },
      ),
      { ok: false, error: "bad_sender" },
    );
    assert.deepEqual(
      await auth2.handleExternalMessage(
        { v: 1, type: "threebot:device-credential", nonce: "wrong", deviceId: VALID_DEVICE_ID, credential: VALID_CRED },
        { origin: "https://bots.ts.net:10005" },
      ),
      { ok: false, error: "bad_nonce" },
    );
    assert.deepEqual(
      await auth2.handleExternalMessage(
        { v: 1, type: "threebot:device-credential", nonce, deviceId: "fedcba9876543210", credential: VALID_CRED },
        { origin: "https://bots.ts.net:10005" },
      ),
      { ok: false, error: "bad_credential" },
    );

    // Valid external message succeeds, installs anchored HTTP (9001) + WS (9002) DNR rules, and triggers bridge pairing
    assert.deepEqual(
      await auth2.handleExternalMessage(
        { v: 1, type: "threebot:device-credential", nonce, deviceId: VALID_DEVICE_ID, credential: VALID_CRED, bridgeCode: "ABCDE-FGHJ2" },
        { origin: "https://bots.ts.net:10005" },
      ),
      { ok: true },
    );
    assert.deepEqual(bridgeCalls, [{ address: "https://bots.ts.net:10005", code: "ABCDE-FGHJ2" }]);
    assert.equal(sessionStore.size, 0, "pending cleared from session storage");
    assert.equal(dnrCalls.length, 1);
    const rules = dnrCalls[0]!.addRules as Array<any>;
    assert.equal(rules.length, 2);
    assert.equal(rules[0].id, 9001);
    assert.equal(rules[0].condition.urlFilter, "|https://bots.ts.net:10005/");
    assert.deepEqual(rules[0].condition.initiatorDomains, ["bots.ts.net", "ext-id-123"]);
    assert.equal(rules[0].action.requestHeaders[0].header, "X-Threebot-Device");
    assert.equal(rules[0].action.requestHeaders[0].value, VALID_CRED);
    assert.equal(rules[1].id, 9002);
    assert.equal(rules[1].condition.urlFilter, "|wss://bots.ts.net:10005/");
    assert.deepEqual(rules[1].condition.resourceTypes, ["websocket"]);
    assert.deepEqual(rules[1].condition.initiatorDomains, ["bots.ts.net", "ext-id-123"]);

    const pairedPublic = await auth2.publicState();
    assert.deepEqual(pairedPublic, {
      address: "https://bots.ts.net:10005",
      origin: "https://bots.ts.net:10005",
      paired: true,
      pendingCode: null,
    });
    assert.equal(JSON.stringify(pairedPublic).includes(VALID_CRED), false);

    // Clear removes storage and BOTH DNR rules
    await auth2.clear();
    assert.equal(localStore.size, 0);
    assert.deepEqual(dnrCalls.at(-1), { removeRuleIds: [9001, 9002] });
    assert.equal(await auth2.publicState(), null);
    assert.ok(changes >= 3);
  });

  test("ARGUS-05: redeemManualToken rejects JSON null safely and accepts valid tbpair1 token", async () => {
    const { dnrCalls } = installFakeChrome();
    const bridgeCalls: Array<{ address: string; code: string }> = [];
    const auth = createEmbedAuth({
      onChange: () => {},
      onBridgeCode: async (address, code) => { bridgeCalls.push({ address, code }); },
    });
    const started = await auth.startPair("http://127.0.0.1:3780");
    assert.equal(started.ok, true);
    if (!started.ok) return;
    const nonce = new URLSearchParams(new URL(started.url).hash.slice(1)).get("n")!;

    assert.deepEqual(await auth.redeemManualToken("not-a-token"), { ok: false, error: "bad_token" });
    assert.deepEqual(await auth.redeemManualToken("tbpair1.bnVsbA"), { ok: false, error: "bad_token" });

    const payload = { v: 1, nonce, deviceId: VALID_DEVICE_ID, credential: VALID_CRED, bridgeCode: "ZZZZZ-22222" };
    const b64url = Buffer.from(JSON.stringify(payload)).toString("base64url");
    assert.deepEqual(await auth.redeemManualToken(`tbpair1.${b64url}`), { ok: true });
    assert.deepEqual(bridgeCalls, [{ address: "http://127.0.0.1:3780", code: "ZZZZZ-22222" }]);
    const rules = dnrCalls.at(-1)!.addRules as Array<any>;
    assert.equal(rules[0].condition.urlFilter, "|http://127.0.0.1:3780/");
    assert.equal(rules[1].condition.urlFilter, "|ws://127.0.0.1:3780/");
  });
});
