// End to end, as a person gets it: the released zip, unpacked and loaded, paired and answered from its own panel.
// Needs a display (xvfb-run) and CHROME. EVIDENCE=<dir> also saves pictures of the panel there.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { BOT, launch, sleep, until, type Harness } from "./harness.mts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const dir = mkdtempSync(path.join(tmpdir(), "threebot-extension-zip-e2e-"));

let h: Harness;
let id: string;
before(async () => {
  const packaged = path.join(dir, "unzipped");
  const built = spawnSync(process.execPath, [path.join(root, "scripts", "build-extension.mts"), "--out", path.join(dir, "build"), "--zip", dir], { encoding: "utf8" });
  assert.equal(built.status, 0, built.stderr);
  const unzipped = spawnSync("unzip", ["-q", path.join(dir, "threebot-browser-extension.zip"), "-d", packaged], { encoding: "utf8" });
  assert.equal(unzipped.status, 0, unzipped.stderr);
  // Chrome on Linux takes its language from these, and the texts below are the English ones.
  Object.assign(process.env, { LANGUAGE: "en", LANG: "en_US.UTF-8" });
  h = await launch({
    "/pay": () => `<form method=post action=/pay onsubmit="event.preventDefault();window.paid=(window.paid||0)+1"><button>Pay now</button></form>`,
  }, { packaged });
  const worker = await until(async () => (await h.targets()).find((target) => target.type === "service_worker" && target.url.endsWith("/sw.js")), "the service worker", 45_000);
  id = new URL(worker.url).host;
});
after(async () => {
  await h?.close();
  rmSync(dir, { recursive: true, force: true });
});

/** A page of the extension, as a person sees and clicks it. */
async function page(url: string) {
  const target = await until(async () => (await h.targets()).find((entry) => entry.type === "page" && entry.url === url), url);
  const socket = await h.connectTo(target.webSocketDebuggerUrl);
  const read = <T,>(expression: string) => socket.evaluate<T>(expression);
  // A page just opened has no body yet.
  const text = () => read<string>("document.body?.innerText ?? ''");
  const see = (words: string) => until(async () => (await text()).includes(words), `“${words}” in the panel`, 20_000);
  const find = (label: string) => `[...document.querySelectorAll("button")].find((b) => b.textContent === ${JSON.stringify(label)})`;
  const click = async (label: string) => {
    await until(() => read<boolean>(`!!${find(label)} && !${find(label)}.disabled`), `the button ${label}`, 20_000);
    await read(`${find(label)}.click()`);
  };
  const fill = async (index: number, value: string) => {
    await read(`document.querySelectorAll("input")[${index}].select()`);
    await socket.send("Input.insertText", { text: value });
  };
  /** At the width of a side panel, in both themes. */
  async function picture(name: string) {
    if (!process.env.EVIDENCE) return;
    await socket.send("Emulation.setDeviceMetricsOverride", { width: 360, height: 640, deviceScaleFactor: 1, mobile: false });
    for (const scheme of ["light", "dark"]) {
      await socket.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: scheme }] });
      await sleep(200);
      const { data } = await socket.send("Page.captureScreenshot", { format: "png" });
      writeFileSync(path.join(process.env.EVIDENCE, `${name}-${scheme}.png`), Buffer.from(data, "base64"));
    }
    await socket.send("Emulation.clearDeviceMetricsOverride");
  }
  return { targetId: target.id, read, text, see, click, fill, picture, close: socket.close };
}

test("E13: the zip pairs from its panel, asks there or in a window, and takes over and stops", async () => {
  const url = `chrome-extension://${id}/panel.html`;
  await h.root.send("Target.createTarget", { url });
  const panel = await page(url);
  await panel.see("Pair a browser. Copy the address");
  assert.deepEqual(await panel.read("chrome.sidePanel.getPanelBehavior()"), { openPanelOnActionClick: true });
  assert.equal(await panel.read("chrome.runtime.getManifest().name"), "Threebot: My Browser");

  await panel.fill(0, h.origins.gateway);
  await panel.click("Manual setup with code (advanced)");
  await panel.fill(1, "AAAAAAAAAA");
  await panel.picture("panel-pairing");
  await panel.click("Pair");
  await panel.see("That code is wrong");
  const { code } = h.bridge.createPairingCode();
  await panel.fill(1, code.toLowerCase().replace("-", " "));
  await panel.click("Pair");
  await panel.see("Connected");
  await h.bridge.setBotAllowed(h.bridge.overview().devices[0]!.id, BOT, true);

  // The first time a Bot comes: asked in the panel, with the focus on the no.
  const opening = h.open(`${h.origins.a}/pay`);
  await panel.see("Let Ada use this browser?");
  assert.equal(await panel.read("document.activeElement.textContent"), "Don't allow");
  await panel.picture("panel-question");
  await panel.click("Allow");
  const lease = await opening;
  await panel.see("Ada has control");
  await panel.picture("panel-group");

  // Paying, with the panel closed: a window asks instead, and Escape there is a no.
  const snapshot = await h.snapshot(lease);
  const pay = h.ref(snapshot, /button "Pay now"/);
  panel.close();
  await h.root.send("Target.closeTarget", { targetId: panel.targetId });
  const acting = h.act(lease, { type: "click", ref: pay });
  const popup = await page(`${url}#popup`);
  await popup.see("Ada wants to pay or buy on");
  await popup.picture("popup-question");
  await popup.read(`document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }))`);
  popup.close();
  assert.equal(h.code(await acting), "refused_by_user");
  assert.equal(await h.inPage("/pay", "window.paid || 0"), 0);
  await until(async () => !(await h.targets()).some((target) => target.url.endsWith("#popup")), "the window to close");

  await h.root.send("Target.createTarget", { url });
  const again = await page(url);
  await again.click("Take over");
  await again.see("You have control");
  assert.equal(h.code(await h.act(lease, { type: "click", ref: pay })), "human_in_control");
  await again.click("Hand back");
  await again.see("Ada has control");
  const fresh = await h.snapshot(lease);
  const paying = h.act(lease, { type: "click", ref: h.ref(fresh, /button "Pay now"/) });
  await again.click("Allow once");
  assert.equal(h.code(await paying), "ok");
  assert.equal(await h.inPage("/pay", "window.paid"), 1);

  await again.click("Stop");
  await again.see("No Bot is using this browser.");
  assert.equal(h.code(await h.act(lease, { type: "click", ref: pay })), "lease_ended");
  await again.click("Unpair");
  await again.see("Pair a browser. Copy the address");
  again.close();
});
