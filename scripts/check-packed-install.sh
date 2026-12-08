#!/usr/bin/env bash
set -euo pipefail

dir="$(mktemp -d)"
trap 'rm -rf "$dir"' EXIT
tarball="$dir/$(npm pack --silent --pack-destination "$dir")"

cd "$dir"
npm init -y >/dev/null
npm install --legacy-peer-deps --no-audit --no-fund "$tarball"
node --input-type=module -e '
  const entry = await import("@sirmacik/pi-acp-harness");
  const tools = [];
  entry.default({ registerTool: (t) => tools.push(t.name), registerCommand() {}, on() {}, sendMessage() {} });
  const expected = ["dispatch", "pair", "dispatch_status", "steer", "cancel", "board"];
  if (JSON.stringify(tools) !== JSON.stringify(expected)) throw new Error(`registered ${tools.join(", ")}`);
  if (typeof entry.createPiDispatch !== "function") throw new Error("named exports missing");
  console.log(`packed package registers: ${tools.join(", ")}`);
'
