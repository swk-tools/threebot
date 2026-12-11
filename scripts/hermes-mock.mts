#!/usr/bin/env node
// A pretend `hermes gateway` API server for trying Threebot's Hermes client without Hermes.
//   node scripts/hermes-mock.mts            prints its URL and key; add it in Settings → Hermes
// Messages with "approve", "clarify", "mystery", "subagent", "drop" or "fail" in them show each card.
// HERMES_MOCK_KEY sets the key; HERMES_MOCK_PACE the milliseconds between streamed words.
import { startMockHermes } from "../server/hermes/mock-gateway.mts";

const mock = await startMockHermes({
  key: process.env.HERMES_MOCK_KEY || undefined,
  pace: Number(process.env.HERMES_MOCK_PACE ?? 40),
  promptTimeoutMs: 600_000,
});
mock.finishJob("demo-digest", "Morning digest", "ok");
console.log(`mock hermes gateway on ${mock.url}\nAPI key: ${mock.key}`);
process.once("SIGINT", () => void mock.close().then(() => process.exit(0)));
process.once("SIGTERM", () => void mock.close().then(() => process.exit(0)));
