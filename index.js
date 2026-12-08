// Package entry point that Pi loads. Named exports are the library API.
//
// In dev/CI (where typebox is in node_modules), Pi imports this file with native ESM and Node
// caches it for the process, so `/reload` reruns the default factory while reusing earlier imports.
// In peer-less Pi installs (no node_modules/typebox), Pi falls back to jiti for this file on each
// reload. Either way, the factory loads src/ through a fresh synchronous `jiti(path)` with
// `moduleCache: false` and hands it the host's `typebox` namespace via `virtualModules` so `/reload`
// always reads src/ from disk without duplicating typebox.
// WARN: the named exports below (`export *`) are bound to the outer load; `/reload` refreshes only
// the default factory's tools.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { createJiti } from "jiti";
import * as typebox from "typebox";

export * from "./src/extension/pi-dispatch-extension.js";

const SRC = fileURLToPath(new URL("./src/", import.meta.url));
const IMPLEMENTATION = join(SRC, "extension", "pi-dispatch-extension.js");
const manifest = createRequire(import.meta.url)("./package.json");
const PACKAGES = Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies });
const LOAD_COUNTS = (globalThis[Symbol.for("pi-acp-harness.loadCount")] ??= new Map());

let loaded; // what the latest factory call loaded

// A short hash of every file under src/: it changes with any edit to the implementation.
export function sourceRevision(dir = SRC) {
  const hash = createHash("sha256");
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".js"))
    .map((entry) => join(entry.parentPath, entry.name))
    .sort();
  for (const file of files) hash.update(`${relative(dir, file)}\0`).update(readFileSync(file)).update("\0");
  return hash.digest("hex").slice(0, 12);
}

// Loads the implementation from disk, never from a module cache.
export function loadImplementation() {
  const revision = sourceRevision();
  const jiti = createJiti(import.meta.url, {
    moduleCache: false,
    tryNative: false,
    nativeModules: PACKAGES,
    virtualModules: { typebox },
  });
  // Synchronous on purpose: jiti 2 marks it deprecated in favour of jiti.import(), but only the
  // synchronous path transpiles ESM instead of importing it natively.
  const implementation = jiti(IMPLEMENTATION);
  return { implementation, revision };
}

// What the latest load of the default factory runs: its source revision and load number.
export function loadedRevision() {
  return loaded;
}

export default function piDispatch(pi) {
  const { implementation, revision } = loadImplementation();
  const count = (LOAD_COUNTS.get(import.meta.url) ?? 0) + 1;
  LOAD_COUNTS.set(import.meta.url, count);
  const current = { revision, load: count };
  loaded = current;
  pi.registerCommand?.("dispatch-revision", {
    description: "Show the pi-acp-harness code revision this Pi process is running",
    handler: async (_args, ctx) => {
      ctx.ui.notify(`pi-acp-harness revision ${current.revision} (load ${current.load} in this Pi process)`, "info");
    },
  });
  return implementation.default(pi);
}
