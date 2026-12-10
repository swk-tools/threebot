import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { Window } from "happy-dom";
import { buildOnce, domWindow, entryChunk } from "./support.mts";

const channels: MessageChannel[] = [];
globalThis.MessageChannel = class extends MessageChannel {
  constructor() { super(); channels.push(this); }
};
const win = domWindow(new Window({ url: "http://whats-new.test" }));
for (const key of ["window", "document", "navigator", "localStorage", "HTMLElement", "Event", "KeyboardEvent", "Node", "getComputedStyle"]) {
  Object.defineProperty(globalThis, key, { configurable: true, value: win[key] });
}
globalThis.IS_REACT_ACT_ENVIRONMENT = true;

const src = fileURLToPath(new URL("../src/", import.meta.url));
const bundle = await buildOnce({
  configFile: false,
  logLevel: "silent",
  define: { "process.env.NODE_ENV": '"development"' },
  plugins: [{
    name: "whats-new-test",
    resolveId: (id) => id.endsWith("virtual:whats-new") ? "\0whats-new" : undefined,
    load: (id) => id === "\0whats-new" ? `
      export { createElement, act } from "react";
      export { createRoot } from "react-dom/client";
      export * from ${JSON.stringify(join(src, "components/WhatsNewDialog.tsx"))};` : undefined,
  }],
  ssr: { noExternal: true },
  build: { ssr: "virtual:whats-new", write: false },
});

const dir = await mkdtemp(join(tmpdir(), "whats-new-test-"));
const file = join(dir, "entry.mjs");
await writeFile(file, entryChunk(bundle).code);
const mod = await import(pathToFileURL(file).href);
const {
  createElement: h,
  act,
  createRoot,
  WhatsNewDialog,
  WHATS_NEW_STORAGE_KEY,
  compareAppVersions,
  isNewerVersion,
  normalizeVersion,
  readLastSeenVersion,
  writeLastSeenVersion,
} = mod;

after(async () => {
  for (const channel of channels) { channel.port1.close(); channel.port2.close(); }
  await win.happyDOM.close();
  await rm(dir, { recursive: true, force: true });
});

beforeEach(() => {
  localStorage.clear();
});

const RELEASE_020 = {
  version: "0.2.0",
  url: "https://github.com/swk-tools/threebot/releases/tag/v0.2.0",
  publishedAt: "2026-12-09T12:00:00Z",
  notes: `**v0.2.0** · 3 changes from 2 contributors

- **Context ring.** See context window usage and compact in one click.
- **Request receipts.** Resolved approvals collapse to one tidy line.

### Plus 1 more improvement.

<details>
<summary>Full changelog</summary>

## What's Changed
* High-craft UX components by @RokaSwK in https://github.com/swk-tools/threebot/pull/300

</details>
`,
};

async function render(node: unknown) {
  const container = document.body.appendChild(document.createElement("div"));
  const root = createRoot(container);
  await act(async () => { root.render(node); });
  return {
    container,
    rerender: async (next: unknown) => {
      await act(async () => { root.render(next); });
    },
    unmount: async () => {
      await act(async () => { root.unmount(); });
      container.remove();
    },
  };
}

test("semver comparison and localStorage version helpers handle upgrades, equal versions, prereleases, and downgrades", () => {
  assert.equal(normalizeVersion("v0.2.0"), "0.2.0");
  assert.equal(normalizeVersion("not-a-version"), null);

  assert.ok(compareAppVersions("0.2.0", "0.1.40") > 0);
  assert.ok(compareAppVersions("0.10.0", "0.2.0") > 0);
  assert.ok(compareAppVersions("0.2.0", "0.2.0-rc.1") > 0);
  assert.equal(compareAppVersions("v0.2.0", "0.2.0"), 0);
  assert.ok(compareAppVersions("0.1.40", "0.2.0") < 0);
  assert.equal(compareAppVersions("bad", "0.2.0"), null);

  assert.equal(isNewerVersion("0.2.0", "0.1.40"), true);
  assert.equal(isNewerVersion("0.2.0", "0.2.0"), false);
  assert.equal(isNewerVersion("0.2.0", "0.2.1"), false);
  assert.equal(isNewerVersion("0.2.0", null), true);
  assert.equal(isNewerVersion("0.2.0", null, { showOnFirstRun: false }), false);
  assert.equal(isNewerVersion("0.0.0", null), false);

  assert.equal(readLastSeenVersion(), null);
  assert.equal(writeLastSeenVersion("v0.1.40"), true);
  assert.equal(readLastSeenVersion(), "0.1.40");
});

test("WhatsNewDialog shows corner badge for newer running version, opens changelog modal, and persists seen version", async () => {
  localStorage.setItem(WHATS_NEW_STORAGE_KEY, "0.1.40");
  const seenEvents: string[] = [];

  const view = await render(
    h(WhatsNewDialog, {
      runningVersion: "0.2.0",
      release: RELEASE_020,
      onMarkSeen: (version: string) => { seenEvents.push(version); },
    }),
  );
  try {
    const badge = view.container.querySelector("[data-whats-new-badge]");
    assert.ok(badge, "corner badge renders when running version > last-seen");
    assert.equal(badge.getAttribute("data-version"), "0.2.0");
    assert.match(badge.textContent ?? "", /What's new/);
    assert.match(badge.textContent ?? "", /v0\.2\.0/);

    const openBtn = badge.querySelector<HTMLButtonElement>("[data-whats-new-open]")!;
    await act(async () => { openBtn.click(); });

    // Modal portals into document.body
    const modal = document.body.querySelector("[data-whats-new-modal]");
    assert.ok(modal, "changelog modal opens on badge click");
    const dialog = document.body.querySelector("[role='dialog']");
    assert.ok(dialog);
    assert.match(dialog.textContent ?? "", /What's new in v0\.2\.0/);
    assert.match(modal.textContent ?? "", /Context ring\./);
    assert.match(modal.textContent ?? "", /Request receipts\./);
    assert.equal(localStorage.getItem(WHATS_NEW_STORAGE_KEY), "0.2.0");
    assert.deepEqual(seenEvents, ["0.2.0"]);

    const closeBtn = document.body.querySelector<HTMLButtonElement>("[data-whats-new-close]")!;
    await act(async () => { closeBtn.click(); });
    assert.equal(document.body.querySelector("[data-whats-new-modal]"), null);
    assert.equal(view.container.querySelector("[data-whats-new-badge]"), null, "badge stays hidden once seen");
  } finally {
    await view.unmount();
  }
});

test("WhatsNewDialog dismisses via corner × button without opening modal and hides on reload until next release", async () => {
  localStorage.setItem(WHATS_NEW_STORAGE_KEY, "0.1.40");

  const view = await render(
    h(WhatsNewDialog, {
      runningVersion: "0.2.0",
      release: RELEASE_020,
    }),
  );
  try {
    const dismissBtn = view.container.querySelector<HTMLButtonElement>("[data-whats-new-dismiss]");
    assert.ok(dismissBtn);
    await act(async () => { dismissBtn.click(); });

    assert.equal(view.container.querySelector("[data-whats-new-badge]"), null);
    assert.equal(document.body.querySelector("[data-whats-new-modal]"), null);
    assert.equal(localStorage.getItem(WHATS_NEW_STORAGE_KEY), "0.2.0");

    // Re-rendering with a newer release shows the badge again.
    await view.rerender(
      h(WhatsNewDialog, {
        runningVersion: "0.2.1",
        release: { ...RELEASE_020, version: "0.2.1" },
      }),
    );
    const nextBadge = view.container.querySelector("[data-whats-new-badge]");
    assert.ok(nextBadge, "badge reappears on subsequent version bump");
    assert.equal(nextBadge.getAttribute("data-version"), "0.2.1");
  } finally {
    await view.unmount();
  }
});

test("WhatsNewDialog stays hidden when running version matches or is older than last-seen, or showOnFirstRun=false", async () => {
  // First run with showOnFirstRun=false seeds localStorage silently
  const first = await render(
    h(WhatsNewDialog, {
      runningVersion: "0.2.0",
      release: RELEASE_020,
      showOnFirstRun: false,
    }),
  );
  try {
    assert.equal(first.container.querySelector("[data-whats-new-badge]"), null);
    assert.equal(localStorage.getItem(WHATS_NEW_STORAGE_KEY), "0.2.0");
  } finally {
    await first.unmount();
  }

  // Older running version (rollback) stays hidden
  localStorage.setItem(WHATS_NEW_STORAGE_KEY, "0.3.0");
  const rollback = await render(
    h(WhatsNewDialog, {
      runningVersion: "0.2.0",
      release: RELEASE_020,
    }),
  );
  try {
    assert.equal(rollback.container.querySelector("[data-whats-new-badge]"), null);
  } finally {
    await rollback.unmount();
  }
});
