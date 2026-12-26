#!/usr/bin/env node
// Builds the My Browser extension into extensions/browser/dist, as ESM and unminified so it can be read. It uses the
// bundler web/ already installs, so it adds no dependency.
//   node scripts/build-extension.mts [--entry <service-worker.mts>] [--out <dir>]
import { cpSync, mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = path.join(root, "extensions", "browser");
const option = (name: string) => {
  const at = process.argv.indexOf(name);
  return at < 0 ? undefined : process.argv[at + 1];
};
const entry = path.resolve(option("--entry") ?? path.join(source, "src", "sw.mts"));
const out = path.resolve(option("--out") ?? path.join(source, "dist"));

const web = createRequire(path.join(root, "web", "package.json"));
const { rolldown } = await import(pathToFileURL(web.resolve("rolldown")).href);

rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
const bundle = await rolldown({ input: entry, platform: "browser" });
await bundle.write({ file: path.join(out, "sw.js"), format: "esm", minify: false });
await bundle.close();
cpSync(path.join(source, "manifest.json"), path.join(out, "manifest.json"));
console.log(`My Browser extension built in ${path.relative(root, out) || out}.`);
