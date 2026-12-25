import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { buildOnce, entryChunk } from "./support.mts";
import { fileURLToPath } from "node:url";

const bundle = await buildOnce({ configFile: false, logLevel: "silent", ssr: { noExternal: true }, build: { ssr: fileURLToPath(new URL("../src/lib/threadCache.ts", import.meta.url)), write: false } });
/** Each `tab` is its own copy of the module, as each browser tab has. */
const openTab = (tab: string) => import(`data:text/javascript;base64,${Buffer.from(`${entryChunk(bundle).code}\n// ${tab}`).toString("base64")}`);
const { clearCache, readRooms, resetCacheForTest, writeRooms } = await openTab("first");

const room = { id: "r1", name: "Launch" };

/** IndexedDB with one store, whose connection a test can lose the way iOS drops one while the app is in the background. */
function fakeIndexedDB() {
  const rows = new Map<string, unknown>();
  let failOpens = 0;
  let opens = 0;
  const connections: { lost: boolean; onclose: (() => void) | null }[] = [];
  const later = (run: () => void) => setTimeout(run, 0);
  const connection = () => {
    const db = {
      lost: false, onclose: null as (() => void) | null, onversionchange: null as (() => void) | null, close() { db.lost = true; },
      objectStoreNames: { contains: () => true },
      transaction() {
        if (db.lost) throw new DOMException("The database connection is closing.", "InvalidStateError");
        const transaction = { oncomplete: null as (() => void) | null, onerror: null, onabort: null, error: null, abort() {}, objectStore: () => objects };
        let open = 0;
        const ask = (work: () => unknown) => {
          const request = { result: undefined as unknown, error: null, onsuccess: null as (() => void) | null, onerror: null };
          open++;
          later(() => { request.result = work(); request.onsuccess?.(); later(() => { if (--open === 0) transaction.oncomplete?.(); }); });
          return request;
        };
        const objects = {
          get: (id: string) => ask(() => rows.get(id)), put: (value: unknown, id: string) => ask(() => void rows.set(id, structuredClone(value))),
          delete: (id: string) => ask(() => void rows.delete(id)), clear: () => ask(() => rows.clear()),
        };
        return transaction;
      },
    };
    connections.push(db);
    return db;
  };
  return {
    open() {
      opens++;
      const request = { result: undefined as unknown, error: null as unknown, onsuccess: null as (() => void) | null, onerror: null as (() => void) | null };
      const fail = failOpens > 0;
      if (fail) failOpens--;
      later(() => {
        if (fail) { request.error = new DOMException("Internal error opening the database", "UnknownError"); request.onerror?.(); return; }
        request.result = connection();
        request.onsuccess?.();
      });
      return request;
    },
    failNextOpen() { failOpens = 1; },
    lose({ quietly = false } = {}) { for (const db of connections) { db.lost = true; if (!quietly) db.onclose?.(); } },
    get opens() { return opens; },
  };
}

function install() {
  const fake = fakeIndexedDB();
  (globalThis as { indexedDB?: unknown }).indexedDB = fake;
  resetCacheForTest();
  return fake;
}
afterEach(() => { delete (globalThis as { indexedDB?: unknown }).indexedDB; resetCacheForTest(); });

for (const quietly of [false, true]) {
  test(`the offline copy still answers after the browser drops its database connection${quietly ? " without saying so" : ""}`, async () => {
    const fake = install();
    await writeRooms([room]);
    assert.deepEqual(await readRooms(), [room]);
    fake.lose({ quietly });
    assert.deepEqual(await readRooms(), [room], "what this device kept must still open offline");
    await writeRooms([room, { ...room, id: "r2" }]);
    assert.equal((await readRooms())?.length, 2, "and new copies are saved again");
    assert.equal(fake.opens, 2, "one reconnect, not one per read");
  });
}

test("one failed open at launch doesn't turn the offline copy off until the next reload", async () => {
  const fake = install();
  fake.failNextOpen();
  assert.equal(await readRooms(), null);
  await writeRooms([room]);
  assert.deepEqual(await readRooms(), [room]);
});

test("signing out after the browser dropped the connection still erases what this device kept", async () => {
  const fake = install();
  await writeRooms([room]);
  fake.lose({ quietly: true });
  await clearCache();
  resetCacheForTest();
  assert.equal(await readRooms(), null);
});

test("a tab that couldn't open the cache before a sign-out elsewhere never saves the old account's data after it", async () => {
  const fake = install();
  await writeRooms([room]);
  const slow = await openTab("slow launch");
  fake.failNextOpen();
  assert.equal(await slow.readRooms(), null);
  await new Promise((resolve) => setTimeout(resolve, 5));
  await clearCache();
  // The first tab's lists arrive only now, and the database opens again.
  await slow.writeRooms([{ ...room, name: "Old account" }]);
  assert.equal(await (await openTab("next sign-in")).readRooms(), null);
});

test("a tab whose first open failed still reads what this sign-in had kept", async () => {
  const fake = install();
  await writeRooms([room]);
  const slow = await openTab("slow launch, same sign-in");
  fake.failNextOpen();
  await slow.readRooms();
  assert.deepEqual(await slow.readRooms(), [room]);
});
