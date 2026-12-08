#!/usr/bin/env bash
set -euo pipefail

dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
tarball="$dir/$(npm pack --silent --pack-destination "$dir")"

cd "$dir"
npm init -y >/dev/null
npm install --legacy-peer-deps --no-audit --no-fund "$tarball"

# Simulate Pi's host-provided typebox and jiti extension loader.
host_dir="$dir/host"
mkdir -p "$host_dir"
(
  cd "$host_dir"
  npm init -y >/dev/null
  npm install --no-audit --no-fund "typebox@^1.1.33" "jiti@^2.7.0"
)
cat > "$host_dir/smoke.mjs" <<'EOF'
import { createRequire } from "node:module";
import { createJiti } from "jiti";

const req = createRequire(import.meta.url);
const hostJiti = createJiti(import.meta.url, {
  moduleCache: false,
  alias: {
    typebox: req.resolve("typebox"),
    "typebox/compile": req.resolve("typebox/compile"),
    "typebox/value": req.resolve("typebox/value"),
  },
});
const entry = await hostJiti.import(process.argv[2]);
const tools = [];
entry.default({ registerTool: (t) => tools.push(t.name), registerCommand() {}, on() {}, sendMessage() {} });
const expected = ["dispatch", "pair", "dispatch_status", "steer", "cancel", "board"];
if (JSON.stringify(tools) !== JSON.stringify(expected)) throw new Error(`registered ${tools.join(", ")}`);
if (typeof entry.createPiDispatch !== "function") throw new Error("named exports missing");
console.log(`packed package registers: ${tools.join(", ")}`);
EOF
node "$host_dir/smoke.mjs" "$dir/node_modules/@sirmacik/pi-acp-harness/index.js"
