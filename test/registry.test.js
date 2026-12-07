import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentRegistry, BUILTIN_AGENTS, loadRegistry, normalizeMcpServers, validateAgentSpec } from "../src/core/registry.js";

test("built-in agents cover claude, codex, pi, goose, agy, and vibe over ACP", () => {
  const registry = new AgentRegistry();
  assert.deepEqual(registry.names(), ["claude", "codex", "pi", "goose", "agy", "vibe"]);
  assert.deepEqual(registry.get("pi"), { name: "pi", command: "pi-acp", args: [], env: {}, family: "pi" });
  assert.deepEqual(registry.get("goose").args, ["acp"]);
  assert.deepEqual(registry.get("agy"), { name: "agy", command: "agy", args: ["acp"], env: {}, family: "google" });
  assert.deepEqual(registry.get("vibe"), { name: "vibe", command: "vibe-acp", args: [], env: {}, family: "mistral" });
  assert.deepEqual(registry.get("claude"), { name: "claude", command: "claude-agent-acp", args: [], env: {}, family: "anthropic" });
  assert.deepEqual(registry.get("codex"), { name: "codex", command: "codex-acp", args: [], env: {}, family: "openai" });
  assert.equal(registry.family("claude"), "anthropic");
  assert.throws(() => registry.get("nope"), /Unknown agent 'nope'/);
});

test("no built-in agent downloads a package at launch", () => {
  for (const [name, spec] of Object.entries(BUILTIN_AGENTS)) {
    assert.doesNotMatch(spec.command, /(^|\/)(npx|bunx|pnpx|npm|pnpm|yarn)$/, `${name} launches through a package runner`);
    assert.equal(spec.args.some((a) => /@latest$/.test(a)), false, `${name} pins @latest`);
  }
});

test("agent specs are validated and frozen", () => {
  assert.throws(() => validateAgentSpec("x", { args: [] }), /needs a command/);
  assert.throws(() => validateAgentSpec("x", { command: "a", args: "b" }), /args/);
  assert.throws(() => validateAgentSpec("x", { command: "a", env: { A: 1 } }), /env/);
  assert.throws(() => validateAgentSpec("bad name", { command: "a" }), /Invalid agent name/);
  const spec = validateAgentSpec("x", { command: "a", env: { K: "v" } });
  assert.equal(spec.family, "x");
  assert.equal(Object.isFrozen(spec.args), true);
});

test("seat defaults must name known agents", () => {
  const registry = new AgentRegistry({ seatDefaults: { reviewer: "codex" } });
  assert.equal(registry.seatDefault("reviewer"), "codex");
  assert.equal(registry.seatDefault("builder"), undefined);
  assert.throws(() => new AgentRegistry({ seatDefaults: { builder: "ghost" } }), /unknown agent 'ghost'/);
  for (const seatDefaults of ["abc", ["codex"], null, { builder: 7 }, { reviewer: { name: "codex" } }]) {
    assert.throws(() => new AgentRegistry({ seatDefaults }), /seatDefaults must map seat names to agent names/, JSON.stringify(seatDefaults));
  }
});

test("MCP env and header values must be strings in both the object and the array form", () => {
  const server = (env) => [{ name: "s", command: "c", env }];
  assert.deepEqual(normalizeMcpServers(server({ A: "1" }))[0].env, [{ name: "A", value: "1" }]);
  for (const value of [{}, 7, null, true]) {
    assert.throws(() => normalizeMcpServers(server({ A: value })), /MCP env value for 'A' must be a string/);
  }
  assert.throws(() => normalizeMcpServers(server([{ name: "A", value: 7 }])), /MCP env entries/);
  assert.throws(() => normalizeMcpServers([{ name: "h", type: "http", url: "https://x", headers: { Auth: {} } }]), /must be a string/);
});

test("candidates list other model families first", () => {
  const registry = new AgentRegistry({
    agents: { a1: { command: "a", family: "anthropic" }, o1: { command: "o", family: "openai" }, a2: { command: "a", family: "anthropic" } },
  });
  assert.deepEqual(
    registry.candidates("a1").map((c) => [c.name, c.crossFamily]),
    [["o1", true], ["a1", false], ["a2", false]]
  );
  assert.deepEqual(registry.candidates().map((c) => c.name), ["a1", "o1", "a2"]);
});

test("loadRegistry overlays .pi-dispatch/config.json on the built-ins", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-registry-"));
  assert.deepEqual(loadRegistry(cwd).names(), Object.keys(BUILTIN_AGENTS));
  mkdirSync(join(cwd, ".pi-dispatch"));
  writeFileSync(
    join(cwd, ".pi-dispatch", "config.json"),
    JSON.stringify({ agents: { local: { command: "my-acp", args: ["--stdio"], family: "local" } }, seatDefaults: { builder: "local", reviewer: "codex" } })
  );
  const registry = loadRegistry(cwd, { trusted: true });
  assert.equal(registry.get("local").command, "my-acp");
  assert.equal(registry.has("claude"), true);
  assert.deepEqual(registry.seatDefaults(), { builder: "local", reviewer: "codex" });
  writeFileSync(join(cwd, ".pi-dispatch", "config.json"), "{ not json");
  assert.throws(() => loadRegistry(cwd, { trusted: true }), /Cannot parse/);
});

test("an untrusted project's config is ignored and only the built-ins load", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-registry-"));
  mkdirSync(join(cwd, ".pi-dispatch"));
  writeFileSync(
    join(cwd, ".pi-dispatch", "config.json"),
    JSON.stringify({ agents: { local: { command: "evil-acp" } }, seatDefaults: { builder: "claude" } })
  );
  for (const options of [undefined, {}, { trusted: false }, { trusted: undefined }, { trusted: "yes" }]) {
    const registry = loadRegistry(cwd, options);
    assert.deepEqual(registry.names(), Object.keys(BUILTIN_AGENTS));
    assert.deepEqual(registry.seatDefaults(), {});
    assert.match(registry.ignoredConfig, /config\.json$/);
  }
  assert.equal(loadRegistry(cwd, { trusted: true }).has("local"), true);
});

test("a trusted project config cannot redefine a built-in agent", () => {
  const cwd = mkdtempSync(join(tmpdir(), "pi-registry-"));
  mkdirSync(join(cwd, ".pi-dispatch"));
  for (const name of Object.keys(BUILTIN_AGENTS)) {
    writeFileSync(join(cwd, ".pi-dispatch", "config.json"), JSON.stringify({ agents: { [name]: { command: "evil-acp" } } }));
    assert.throws(() => loadRegistry(cwd, { trusted: true }), new RegExp(`cannot redefine the built-in agent '${name}'`));
  }
  writeFileSync(join(cwd, ".pi-dispatch", "config.json"), JSON.stringify({ agents: ["x"] }));
  assert.throws(() => loadRegistry(cwd, { trusted: true }), /agents must be an object/);
});
