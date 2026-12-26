import assert from "node:assert/strict";
import { test } from "node:test";
import { createQuestions } from "../src/questions.mts";
import type { AskedQuestion } from "../src/types.mts";

const bot = { slug: "ada", instance: "i", name: "Ada" };
const question = { type: "bot", host: "site.example" } as const;

test("yes, no, no answer, nowhere to ask, and cancelled", async () => {
  const shown: Array<AskedQuestion | null> = [];
  const questions = createQuestions({ timeoutMs: 30 });
  assert.equal(await questions.ask(question, bot, "a"), "cancelled", "no surface");
  questions.setSurface((entry) => shown.push(entry));
  const first = questions.ask(question, bot, "a"), second = questions.ask(question, bot, "b");
  assert.equal(shown.length, 1, "one at a time");
  questions.answer("nope", true);
  questions.answer(shown[0]!.id, true);
  assert.equal(await first, "yes");
  questions.answer(shown[1]!.id, false);
  assert.equal(await second, "no");
  assert.equal(await questions.ask(question, bot, "a"), "timeout");
  const kept = questions.ask(question, bot, "a"), gone = questions.ask(question, bot, "b");
  questions.cancel("b");
  assert.equal(await gone, "cancelled");
  questions.cancel();
  assert.equal(await kept, "cancelled");
  const last = questions.ask(question, bot, "a");
  questions.setSurface(null);
  assert.equal(await last, "cancelled", "the surface went away");
});
