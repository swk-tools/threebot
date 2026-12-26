// The service worker the end-to-end tests load: the same `start()`, plus a stand-in for the panel they can drive.
// Never shipped.
import { start } from "../src/service-worker.mts";
import type { AskedQuestion } from "../src/types.mts";

/** true or false answers at once; null leaves the question on screen. */
const auto: Record<AskedQuestion["type"], boolean | null> = { bot: true, action: null, dialog: null };
const asked: AskedQuestion[] = [];

const app = start({
  surface(question) {
    if (!question) return;
    asked.push(question);
    const yes = auto[question.type];
    if (yes !== null) queueMicrotask(() => app.questions.answer(question.id, yes));
  },
});

/** Pixels of a strong red, which the test pages use for what must never be in a picture. */
async function redPixels(base64: string) {
  const bitmap = await createImageBitmap(new Blob([Uint8Array.from(atob(base64), (char) => char.charCodeAt(0))], { type: "image/jpeg" }));
  const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d")!;
  context.drawImage(bitmap, 0, 0);
  const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
  let red = 0;
  for (let i = 0; i < data.length; i += 4) if (data[i]! > 200 && data[i + 1]! < 60 && data[i + 2]! < 60) red++;
  return red;
}

Object.assign(globalThis, { e2e: { app, auto, asked, redPixels } });
