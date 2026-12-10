// Shared typing for the web tests: they build the app with Vite and drive it through happy-dom.
import assert from "node:assert/strict";
import type { Window as HappyWindow } from "happy-dom";
import { build, type InlineConfig } from "vite";

/** One finished Vite build: the tests never pass several outputs or `watch`. */
export type BuildOutput = Extract<Awaited<ReturnType<typeof build>>, { output: unknown }>;

/** Run a single, non-watching Vite build and return its bundle. */
export async function buildOnce(config: InlineConfig): Promise<BuildOutput> {
  let effective = config;
  if (config.build?.ssr && config.build.write === false) {
    const rollupOptions = config.build.rollupOptions ?? {};
    const existingOutput = rollupOptions.output;
    if (!Array.isArray(existingOutput) && existingOutput?.codeSplitting === undefined) {
      effective = {
        ...config,
        build: {
          ...config.build,
          rollupOptions: { ...rollupOptions, output: { ...existingOutput, codeSplitting: false } },
        },
      };
    }
  }
  const result = await build(effective);
  assert.ok(!Array.isArray(result) && "output" in result, "Vite returned one finished build");
  return result;
}

/**
 * happy-dom's window, typed as the DOM one. happy-dom implements the DOM, but declares it as its own
 * parallel class tree, which TypeScript won't accept where DOM types are expected (and the app's code
 * the tests drive expects DOM types). `happyDOM` stays reachable for closing the window.
 */
export type TestWindow = Window & typeof globalThis & { happyDOM: HappyWindow["happyDOM"] };
export const domWindow = (window: HappyWindow): TestWindow => window as unknown as TestWindow;

/**
 * Whether a plugin's module id is the file at `expected`. Vite reports ids with the platform's
 * separators, so Windows gives `C:\app\web\src\x.tsx` where Linux gives `/app/web/src/x.tsx`.
 */
export function isModule(id: string, expected: string): boolean {
  return id === expected || id.replaceAll("\\", "/") === expected.replaceAll("\\", "/");
}

/** The entry chunk of an SSR test bundle: the module the test imports. */
export function entryChunk(bundle: BuildOutput) {
  const entry = bundle.output.find((output) => output.type === "chunk" && output.isEntry);
  assert.ok(entry?.type === "chunk", "the bundle has an entry chunk");
  return entry;
}
