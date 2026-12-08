#!/usr/bin/env bash
set -euo pipefail

dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
tarball="$dir/$(npm pack --silent --pack-destination "$dir")"

pkg_dir="$dir/pkg"
mkdir -p "$pkg_dir"
cd "$pkg_dir"
npm init -y >/dev/null
npm install --legacy-peer-deps --no-audit --no-fund "$tarball"

# Install Pi's host packages in a separate directory from the launcher so process.argv[1]
# cannot accidentally satisfy typebox resolution.
host_dir="$dir/host"
mkdir -p "$host_dir"
(
  cd "$host_dir"
  npm init -y >/dev/null
  npm install --no-audit --no-fund "typebox@^1.1.33" "jiti@^2.7.0"
)

launcher_dir="$dir/launcher"
mkdir -p "$launcher_dir"
cat > "$launcher_dir/smoke.mjs" <<'EOF'
import { createRequire } from "node:module";
import { join } from "node:path";

const [entryPath, hostDir] = process.argv.slice(2);
const hostReq = createRequire(join(hostDir, "package.json"));
const { createJiti } = hostReq("jiti");
const typeboxMod = hostReq("typebox");

async function verifyMode(mode, makeJiti, expectedLoads) {
  for (const expectedLoad of expectedLoads) {
    const hostJiti = makeJiti();
    const entry = await hostJiti.import(entryPath);
    const tools = [];
    entry.default({ registerTool: (t) => tools.push(t.name), registerCommand() {}, on() {}, sendMessage() {} });
    const expected = ["dispatch", "pair", "dispatch_status", "steer", "cancel", "board"];
    if (JSON.stringify(tools) !== JSON.stringify(expected)) throw new Error(`${mode}: registered ${tools.join(", ")}`);
    if (typeof entry.createPiDispatch !== "function") throw new Error(`${mode}: named exports missing`);
    const rev = entry.loadedRevision();
    if (rev?.load !== expectedLoad) throw new Error(`${mode}: expected load ${expectedLoad}, got ${rev?.load}`);
  }
  console.log(`${mode}: OK (loads ${expectedLoads.join(" -> ")})`);
}

await verifyMode("alias", () => createJiti(join(hostDir, "package.json"), {
  moduleCache: false,
  alias: {
    typebox: hostReq.resolve("typebox"),
    "typebox/compile": hostReq.resolve("typebox/compile"),
    "typebox/value": hostReq.resolve("typebox/value"),
  },
}), [1, 2]);

await verifyMode("embedded", () => createJiti(join(hostDir, "package.json"), {
  moduleCache: false,
  tryNative: false,
  virtualModules: { typebox: typeboxMod },
}), [3, 4]);
EOF

node "$launcher_dir/smoke.mjs" "$pkg_dir/node_modules/@sirmacik/pi-acp-harness/index.js" "$host_dir"
