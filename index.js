// Package entry point that Pi loads. Named exports are the library API.
//
// Pi imports this file with native ESM: jiti imports an ESM `.js` file (this package is
// "type": "module") natively even with `tryNative: false`, and Node caches native imports for the
// life of the process. So `/reload` reruns this file's default factory but reuses the src/ modules
// it first imported, and code changes needed a full Pi restart. The factory therefore loads the
// implementation through a new jiti instance with synchronous `jiti(path)`, which transpiles ESM to
// CommonJS and, with `moduleCache: false`, reads every src/ module from disk again. Dependencies in
// node_modules stay native and shared. Edits to this file itself still need a restart.
// WARN: the named exports below (`export *`) are the library API, bound to the natively imported
// modules of the first load. `/reload` does not refresh them; only the default factory's tools are.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "jiti";

export * from "./src/extension/pi-dispatch-extension.js";

const SRC = fileURLToPath(new URL("./src/", import.meta.url));
const IMPLEMENTATION = join(SRC, "extension", "pi-dispatch-extension.js");
const manifest = createRequire(import.meta.url)("./package.json");
const PACKAGES = Object.keys({ ...manifest.dependencies, ...manifest.peerDependencies });

let loads = 0;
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

// Resolve host-provided peer packages (typebox) from the extension's own tree in dev/CI,
// falling back to the host process entrypoint (e.g. Pi) when installed without peers.
function hostAliases() {
  const bases = [import.meta.url];
  if (process.argv[1]) {
    try { bases.push(pathToFileURL(realpathSync(process.argv[1])).href); } catch {}
  }
  for (const base of bases) {
    try {
      const req = createRequire(base);
      return {
        typebox: req.resolve("typebox"),
        "typebox/compile": req.resolve("typebox/compile"),
        "typebox/value": req.resolve("typebox/value"),
      };
    } catch {}
  }
  return undefined;
}

// Loads the implementation from disk, never from a module cache.
export function loadImplementation() {
  const revision = sourceRevision();
  const alias = hostAliases();
  const jiti = createJiti(import.meta.url, {
    moduleCache: false,
    tryNative: false,
    nativeModules: PACKAGES,
    ...(alias ? { alias } : {}),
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
  const current = { revision, load: ++loads };
  loaded = current;
  pi.registerCommand?.("dispatch-revision", {
    description: "Show the pi-acp-harness code revision this Pi process is running",
    handler: async (_args, ctx) => {
      ctx.ui.notify(`pi-acp-harness revision ${current.revision} (load ${current.load} in this Pi process)`, "info");
    },
  });
  return implementation.default(pi);
}
