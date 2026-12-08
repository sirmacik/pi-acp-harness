import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { advertisedValues, collaboration, optionByCategory, tools } from "../src/collaboration.js";
import { STOP } from "../src/core/pair-loop.js";

const root = join(import.meta.dirname, "..");

test("the file map names the v0.2.0 tools, agents, seats, and team log", () => {
  const map = collaboration();
  assert.deepEqual(map.tools, ["dispatch", "pair", "dispatch_status", "steer", "cancel", "board"]);
  assert.deepEqual(map.agents, ["claude", "codex", "pi", "goose", "agy", "vibe"]);
  assert.deepEqual(map.seats, ["worker", "builder", "reviewer"]);
  assert.equal(map.livePipe, "acp-session");
  assert.equal(map.record, "team-jsonl");
  assert.deepEqual(map.boardCommands, ["claim", "status", "review", "read"]);
  assert.deepEqual(map.stopReasons, ["approved", "max_rounds", "checks_failing", "handoff_incomplete", "oscillation_detected", "cancelled"]);
  assert.deepEqual([...map.stopReasons].sort(), Object.values(STOP).sort(), "every pair-loop stop reason is listed");
});

test("legacy files are gone and the core engine is in place", () => {
  for (const legacy of ["src/extension/index.js", "src/acp/session.js", "src/board/store.js"]) assert.equal(existsSync(join(root, legacy)), false, legacy);
  for (const core of ["registry", "session-pool", "change-tracker", "checks", "anti-thrashing", "team-store", "pair-loop", "run-manager"]) {
    assert.equal(existsSync(join(root, "src", "core", `${core}.js`)), true, core);
  }
});

test("model and effort come from advertised config options", () => {
  const options = [
    { category: "model", options: [{ value: "from-agent" }] },
    { category: "thought_level", options: [{ value: "high" }] },
  ];
  assert.deepEqual(advertisedValues(optionByCategory(options, "model")), ["from-agent"]);
  assert.deepEqual(advertisedValues(optionByCategory(options, "thought_level")), ["high"]);
  assert.equal(tools.includes("claude-opus-5-5"), false);
});

test("package.json declares only dependency ranges the code and the ACP SDK support", () => {
  const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const sdk = JSON.parse(readFileSync(join(root, "node_modules", "@agentclientprotocol", "sdk", "package.json"), "utf8"));
  // zod is only there for the SDK, so its range is the SDK's peer range.
  assert.equal(manifest.dependencies.zod, sdk.peerDependencies.zod);
  // src/ imports typebox 1.x (`import { Type } from "typebox"`), which Pi provides at runtime.
  assert.equal(manifest.dependencies.typebox, undefined);
  assert.equal(manifest.peerDependencies.typebox, ">=1.1.33 <2");
  assert.equal(manifest.devDependencies.typebox, manifest.peerDependencies.typebox);
  assert.equal(manifest.peerDependencies["@earendil-works/pi-coding-agent"], ">=1.4.0 <2");
  for (const range of Object.values(manifest.peerDependencies)) assert.notEqual(range, "*");
});
