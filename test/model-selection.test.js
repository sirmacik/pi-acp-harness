import assert from "node:assert/strict";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { describeModels, modelNote, RunManager } from "../src/core/run-manager.js";
import { AgentSession, matchModel, modelOption, selectChoices } from "../src/core/session-pool.js";
import { until } from "./helpers.js";

const agentPath = join(import.meta.dirname, "fixture-agent.js");
const tempDir = () => realpathSync(mkdtempSync(join(tmpdir(), "pi-model-")));

// The model option of claude-agent-acp 0.100: aliases as values, the concrete model in name or description.
const CLAUDE_OPTION = {
  id: "model",
  name: "Model",
  category: "model",
  type: "select",
  currentValue: "default",
  options: [
    { value: "default", name: "Default (recommended)", description: "Opus 5.5" },
    { value: "opus", name: "Opus 5.5", description: "Opus 5.5 · Most capable for complex work" },
    { value: "opus[1m]", name: "Opus 5.5 (1M context)", description: "Opus 5.5 with 1M context" },
    { value: "sonnet", name: "Sonnet 5.5", description: "Sonnet 5.5 · Best for everyday tasks" },
    { value: "haiku", name: "Haiku 5.5", description: "Haiku 5.5 · Fastest" },
  ],
};

// codex-acp 2.5: concrete ids as values.
const CODEX_OPTION = {
  id: "model",
  name: "Model",
  category: "model",
  type: "select",
  currentValue: "gpt-6.1-sol",
  options: [
    { value: "gpt-6.1-sol", name: "GPT-6.1 Sol", description: "Frontier model" },
    { value: "gpt-6.1-sol-mini", name: "GPT-6.1 Sol Mini", description: "Smaller model" },
  ],
};

function agent(env = {}) {
  return { name: "fx", spec: { command: process.execPath, args: [agentPath], env } };
}

const claudeEnv = (extra = {}) => ({ FIXTURE_MODEL_OPTION: JSON.stringify(CLAUDE_OPTION), ...extra });

test("full model ids resolve to the alias whose name is that model, not to default", () => {
  const choices = selectChoices(CLAUDE_OPTION);
  assert.equal(matchModel(choices, "claude-opus-5-5", "default").match.value, "opus");
  assert.equal(matchModel(choices, "claude-opus-5-5", "default").via, "normalized_name");
  assert.equal(matchModel(choices, "claude-sonnet-5-5", "default").match.value, "sonnet");
  // A namespace names a route the unnamespaced aliases do not state.
  assert.deepEqual(matchModel(choices, "anthropic/claude-haiku-5.5", "default"), {});
  assert.equal(matchModel(choices, "opus", "default").match.value, "opus");
  assert.equal(matchModel(choices, "Opus 5.5 (1M context)", "default").match.value, "opus[1m]");
});

test("a model of another version or family does not match", () => {
  const choices = selectChoices(CLAUDE_OPTION);
  assert.deepEqual(matchModel(choices, "claude-opus-4-6", "default"), {});
  assert.deepEqual(matchModel(choices, "claude-sonnet-4-6", "default"), {});
  assert.deepEqual(matchModel(choices, "gpt-6.1-sol", "default"), {});
});

test("several matching values are ambiguous unless one of them is current", () => {
  const choices = [...selectChoices(CODEX_OPTION), { value: "gpt-5.6-sol", name: "GPT-5.6 Sol" }];
  assert.equal(matchModel(choices, "gpt-6.1-sol", "x").match.value, "gpt-6.1-sol");
  const loose = matchModel(choices, "sol", "x");
  assert.deepEqual(loose.ambiguous.map((c) => c.value), ["gpt-6.1-sol", "gpt-5.6-sol"]);
  const current = matchModel(choices, "sol", "gpt-5.6-sol");
  assert.equal(current.match.value, "gpt-5.6-sol");
  assert.deepEqual(current.alsoMatched, ["gpt-6.1-sol"]);
});

test("a request never selects a value that adds a version, size or variant segment", () => {
  const only = (value) => [{ value, name: value }];
  assert.deepEqual(matchModel(only("gpt-6.1-sol-mini"), "gpt-6.1-sol", "x"), {});
  assert.deepEqual(matchModel(only("claude-opus-4-5"), "claude-opus-4", "x"), {});
  assert.deepEqual(matchModel(only("gpt-6.1-sol"), "gpt-6", "x"), {});
  assert.deepEqual(matchModel(only("gemini-4-hydrogen-preview"), "hydrogen", "x"), {});
  // Inside a segment is not a boundary.
  assert.deepEqual(matchModel(only("gpt-6.1-solar"), "sol", "x"), {});
  // A partial trailing segment is not a suffix match either.
  assert.deepEqual(matchModel(only("gemini"), "mini", "x"), {});
  assert.deepEqual(matchModel(only("gpt-6.1-sol-mini"), "ini", "x"), {});
  assert.deepEqual(matchModel(only("gemini-4-hydrogen"), "rogen", "x"), {});
  // `sol` is mini's middle segment, not its tail: only the full model matches.
  assert.deepEqual(matchModel(selectChoices(CODEX_OPTION), "sol", "x"), { match: CODEX_OPTION.options[0], via: "suffix" });
});

test("sol 6.2 never falls back to 6.1, and legacy choices are discarded only by whole word", () => {
  const choicesWithLegacy = [
    { value: "gpt-6.1-sol", name: "gpt-6.1-sol", description: "Frontier model" },
    { value: "gpt-5.6-sol", name: "GPT-5.6-Sol", description: "Legacy model for coding and everyday work." },
  ];
  for (const requested of ["sol-6-2", "sol 6.2", "gpt-6.2-sol", "sol-6-1"]) assert.deepEqual(matchModel(choicesWithLegacy, requested, "x"), {}, requested);
  const sol = matchModel(choicesWithLegacy, "sol", "x");
  assert.equal(sol.match.value, "gpt-6.1-sol");
  assert.equal(sol.via, "suffix_active");
  assert.deepEqual(sol.alsoMatched, ["gpt-5.6-sol"]);
  const notLegacy = [choicesWithLegacy[0], { ...choicesWithLegacy[1], description: "Supersedes the legacyless line" }];
  assert.equal(matchModel(notLegacy, "sol", "x").ambiguous?.length, 2);
});

test("the current choice settles a tie before the legacy filter", () => {
  const choices = [
    { value: "a", name: "Model", description: "legacy" },
    { value: "b", name: "Model" },
  ];
  assert.deepEqual(matchModel(choices, "Model", "a"), { match: choices[0], via: "name", alsoMatched: ["b"] });
  assert.deepEqual(matchModel(choices, "Model", "x"), { match: choices[1], via: "name_active", alsoMatched: ["a"] });
});

test("a [1M] display name matches the [1m] id in both directions", () => {
  assert.equal(matchModel([{ value: "claude-opus-5-5[1m]" }], "Opus 5.5 [1M]").match.value, "claude-opus-5-5[1m]");
  assert.equal(matchModel([{ value: "big", name: "Opus 5.5 [1M]" }], "claude-opus-5-5[1m]").match.value, "big");
  assert.deepEqual(matchModel([{ value: "claude-opus-5-5" }], "Opus 5.5 [1M]"), {});
});

test("a namespaced request never selects another gateway's route", () => {
  const only = (value) => [{ value, name: value }];
  assert.deepEqual(matchModel(only("openrouter/anthropic/claude-opus-5-5"), "bedrock/anthropic/claude-opus-5-5"), {});
  assert.deepEqual(matchModel(only("openrouter/anthropic/claude-opus-5-5"), "openai/claude-opus-5-5"), {});
  assert.deepEqual(matchModel(only("gateway-a/gemini/gemini-4-hydrogen"), "gateway-b/hydrogen"), {});
  assert.equal(matchModel(only("openrouter/anthropic/claude-opus-5-5"), "anthropic/claude-opus-5-5").match.value, "openrouter/anthropic/claude-opus-5-5");

  // An unnamespaced value does not state the requested route.
  for (const value of ["claude-opus-5-5", "anthropic.claude-opus-5-5-v1:0", "opus"]) {
    assert.deepEqual(matchModel([{ value, name: "Opus 5.5" }], "bedrock/anthropic/claude-opus-5-5"), {}, value);
  }
  // A display name or description equal to the requested path does not move it to another route.
  const bedrockPath = "bedrock/anthropic/claude-opus-5-5";
  assert.deepEqual(matchModel([{ value: "openrouter/anthropic/claude-opus-5-5", name: bedrockPath }], bedrockPath), {});
  assert.deepEqual(matchModel([{ value: "openrouter/anthropic/claude-opus-5-5", description: bedrockPath }], bedrockPath), {});
  assert.deepEqual(matchModel([{ value: "claude-opus-5-5", name: bedrockPath }], bedrockPath), {});
  // Within the requested namespace, the value's own model must be the requested one.
  const mini = "bedrock/anthropic/claude-opus-5-5-mini";
  assert.deepEqual(matchModel([{ value: mini, name: bedrockPath }], bedrockPath), {});
  assert.deepEqual(matchModel([{ value: mini, description: bedrockPath }], bedrockPath), {});
  assert.deepEqual(matchModel([{ value: mini, name: "Opus 5.5" }], bedrockPath), {});
  assert.deepEqual(matchModel(only("provider/gemini-4-hydrogen"), "provider/hydrogen"), {});
  assert.deepEqual(matchModel(only("gateway-a/provider/gemini-4-hydrogen"), "provider/hydrogen"), {});
  const sameRoute = [{ value: bedrockPath, name: "Opus" }, { value: mini, name: bedrockPath }];
  assert.equal(matchModel(sameRoute, bedrockPath).match.value, bedrockPath);
  assert.equal(matchModel(sameRoute, "bedrock/anthropic/Claude-Opus-5.5").match.value, bedrockPath);
  // Blanks around the separators still make a path.
  const spaced = "bedrock / anthropic / claude-opus-5-5";
  assert.deepEqual(matchModel(only("openrouter/anthropic/claude-opus-5-5"), spaced), {});
  assert.deepEqual(matchModel(only("claude-opus-5-5"), spaced), {});
  assert.deepEqual(matchModel(only("bedrock/anthropic/claude-opus-5-5"), spaced), { match: { value: bedrockPath, name: bedrockPath }, via: "value" });
});

test("a blank in the model segment alone keeps the request's namespace", () => {
  const bedrock1m = "bedrock/anthropic/claude-opus-5-5[1m]";
  const spoofed = { value: "openrouter/anthropic/claude-opus-5-5[1m]", name: "bedrock/anthropic/Opus 5.5 [1M]" };
  assert.equal(matchModel([spoofed, { value: bedrock1m }], "bedrock/anthropic/Opus 5.5 [1M]").match.value, bedrock1m);
  assert.equal(matchModel([{ value: bedrock1m }, spoofed], "bedrock/anthropic/Opus 5.5 [1M]").match.value, bedrock1m);
  assert.deepEqual(matchModel([spoofed], "bedrock/anthropic/Opus 5.5 [1M]"), {});
});

test("grouped select options are flattened, and an uncategorized option with id model counts", () => {
  const grouped = { id: "model", type: "select", currentValue: "b", options: [{ group: "g1", name: "G1", options: [{ value: "a", name: "A" }] }, { group: "g2", name: "G2", options: [{ value: "b", name: "B" }] }] };
  assert.deepEqual(selectChoices(grouped).map((c) => c.value), ["a", "b"]);
  assert.equal(modelOption([grouped]), grouped);
  assert.equal(modelOption([{ id: "mode", type: "select", options: [] }]), null);
});

test("selecting a full Claude model id switches the alias and reports what the agent runs", async () => {
  const session = await AgentSession.open(agent(claudeEnv({ FIXTURE_REPORT_MODEL: "claude-opus-5-5" })).spec, process.cwd());
  try {
    const outcome = await session.configureModel("claude-opus-5-5");
    assert.equal(outcome.status, "selected");
    assert.equal(outcome.target.value, "opus");
    assert.equal(outcome.current.value, "opus");
    assert.equal(outcome.observed, null);
    await session.prompt("hello");
    assert.equal(session.modelState().observed, "claude-opus-5-5");
  } finally {
    session.close();
  }
});

test("a request already in effect sends nothing and says so", async () => {
  const session = await AgentSession.open(agent({ FIXTURE_MODEL_OPTION: JSON.stringify(CODEX_OPTION) }).spec, process.cwd());
  try {
    const outcome = await session.configureModel("GPT-6.1 Sol");
    assert.equal(outcome.status, "already_current");
    assert.equal(outcome.via, "name");
  } finally {
    session.close();
  }
});

// A solo run whose model request fails must stop before its prompt and close the session it opened.
async function failedSolo(env, model) {
  const manager = new RunManager();
  const run = manager.startSolo({ cwd: tempDir(), agent: agent(env), task: "hi", model });
  try {
  await run.promise;
  assert.equal(run.status, "failed");
  assert.equal(run.stopReason, "model_unavailable");
  assert.equal(run.errorCode, "model_unavailable");
  assert.equal(run.output, "", "no prompt reached the agent");
  assert.equal(run.result, null);
  assert.equal(manager.pool.get(run.sessionKeys[0]), undefined, "the session is closed");
  assert.match(run.error, /The run stopped before sending any prompt\.$/);
  assert.deepEqual(run.notes, [], "the failure is the run error, not a note");
  } finally {
    manager.closeAll();
  }
  return run;
}

test("an agent refusal fails the run with its message, not reported as no match", async () => {
  const run = await failedSolo(claudeEnv({ FIXTURE_REJECT_MODEL: "opus" }), "claude-opus-5-5");
  const m = run.models.worker;
  assert.equal(m.status, "failed");
  assert.equal(m.target.value, "opus");
  assert.match(m.error, /not available to this account/);
  assert.equal(m.current.value, "default");
  assert.match(run.error, /Selecting model 'claude-opus-5-5' \(opus \(Opus 5.5; .*\)\) on fx \(worker\) failed: .*not available to this account/);
  assert.match(run.error, /reports default \(Default \(recommended\); Opus 5.5\) as its current model/);
});

test("an agent that accepts a change but keeps its old model fails the run", async () => {
  const run = await failedSolo(claudeEnv({ FIXTURE_STICKY_MODEL: "1" }), "sonnet");
  assert.equal(run.models.worker.status, "not_applied");
  assert.match(run.error, /resolved to sonnet .* still reports default/);
});

test("no match fails the run, lists the advertised choices, and no turn runs", async () => {
  const run = await failedSolo(claudeEnv({ FIXTURE_REPORT_MODEL: "claude-opus-5-5" }), "claude-opus-4-6");
  assert.equal(run.models.worker.status, "no_match");
  assert.match(run.error, /matches none of the advertised model choices \(default .*opus .*haiku/);
  assert.match(run.error, /reports default .* as its current model/);
  // The fixture reports its model only from a turn: none ran.
  assert.equal(run.models.worker.observed, null);
});

test("an ambiguous request fails the run instead of picking one", async () => {
  const options = [{ value: "gateway-a/gpt-6.1-sol" }, { value: "gateway-b/gpt-6.1-sol" }];
  const run = await failedSolo({ FIXTURE_MODEL_OPTION: JSON.stringify({ ...CODEX_OPTION, currentValue: "other", options }) }, "gpt-6.1-sol");
  assert.equal(run.models.worker.status, "ambiguous");
  assert.deepEqual(run.models.worker.candidates.map((c) => c.value), ["gateway-a/gpt-6.1-sol", "gateway-b/gpt-6.1-sol"]);
  assert.match(run.error, /matches several advertised choices/);
});

test("a legacy model list is never claimed as selected: another legacy model fails, the current one runs", async () => {
  const legacy = JSON.stringify({ availableModels: [{ modelId: "m-large", name: "Large" }, { modelId: "m-small", name: "Small" }], currentModelId: "m-large" });
  const run = await failedSolo({ FIXTURE_LEGACY_MODELS: legacy }, "m-small");
  assert.equal(run.models.worker.status, "unsupported");
  assert.equal(run.models.worker.reason, "legacy_models_only");
  assert.match(run.error, /matches m-small \(Small\), but fx \(worker\) lists models only in the legacy session\/new 'models' field/);
  assert.match(run.error, /reports m-large \(Large\) as its current model/);

  const manager = new RunManager();
  try {
    const current = manager.startSolo({ cwd: tempDir(), agent: agent({ FIXTURE_LEGACY_MODELS: legacy }), task: "hi", model: "Large" });
    await current.promise;
    assert.equal(current.status, "finished");
    assert.equal(current.models.worker.status, "already_current");
    assert.equal(current.output, "progress:hi");
  } finally {
    manager.closeAll();
  }
});

// A scripted session that records prompts and closes, for checks the fixture agent cannot observe.
function fakeSession(configureModel) {
  const session = {
    sessionId: "s",
    alive: true,
    prompts: [],
    closed: 0,
    setPermissionPolicy() {},
    configureModel,
    prompt: async (text) => {
      session.prompts.push(text);
      return { stopReason: "end_turn", text: "", thoughts: "", toolCalls: [], edits: [] };
    },
    close() {
      session.closed++;
    },
  };
  return session;
}

function fakePool(make) {
  const sessions = new Map();
  const released = [];
  return {
    sessions,
    released,
    acquire: async (key) => {
      if (!sessions.has(key)) sessions.set(key, make());
      return sessions.get(key);
    },
    get: (key) => sessions.get(key),
    release(key) {
      released.push(key);
      sessions.get(key)?.close();
      sessions.delete(key);
    },
    closeAll() {},
  };
}

test("a session without a model API, or a configureModel error, fails before any prompt and is closed", async () => {
  for (const [configure, status, pattern] of [
    [undefined, "unsupported", /advertises no model option/],
    [async () => {
      throw new Error("connection reset");
    }, "failed", /failed: connection reset/],
  ]) {
    let made;
    const pool = fakePool(() => (made = fakeSession(configure)));
    const manager = new RunManager({ pool });
    const run = manager.startSolo({ cwd: tempDir(), agent: agent(), task: "hi", model: "x" });
    await run.promise;
    assert.equal(run.models.worker.status, status);
    assert.equal(run.stopReason, "model_unavailable");
    assert.match(run.error, pattern);
    assert.deepEqual(made.prompts, []);
    assert.equal(made.closed, 1);
  }
});

test("a reused solo session is kept when nothing was changed, and closed when a change was attempted", async () => {
  const option = { ...CODEX_OPTION };
  for (const [outcome, keep] of [
    [{ status: "no_match" }, true],
    [{ status: "ambiguous", candidates: [] }, true],
    [{ status: "not_applied", target: { value: "b" }, current: { value: "a" } }, false],
    [{ status: "failed", error: "refused" }, false],
  ]) {
    const pool = fakePool(() => fakeSession(async (requested) => ({ requested, advertised: option.options, ...outcome })));
    const manager = new RunManager({ pool });
    const cwd = tempDir();
    const first = manager.startSolo({ cwd, agent: agent(), task: "hi" });
    await first.promise;
    const session = pool.sessions.get(first.sessionKeys[0]);
    const second = manager.startSolo({ cwd, agent: agent(), task: "hi", model: "x" });
    await second.promise;
    assert.equal(second.stopReason, "model_unavailable", outcome.status);
    assert.equal(session.prompts.length, 1, "only the first run prompted");
    assert.equal(pool.sessions.has(first.sessionKeys[0]), keep, outcome.status);
  }
});

test("a pair whose seat model fails prompts neither seat, closes both sessions, and reports every failed seat", async (t) => {
  const manager = new RunManager();
  t.after(() => manager.closeAll());
  const run = manager.startPair({
    cwd: tempDir(),
    task: "<task>",
    builder: agent(claudeEnv({ FIXTURE_REPORT_MODEL: "claude-opus-5-5" })),
    reviewer: agent(claudeEnv()),
    builderModel: "claude-opus-5-5",
    reviewerModel: "claude-opus-4-6",
    maxRounds: 1,
  });
  await run.promise;
  assert.equal(run.status, "failed");
  assert.equal(run.stopReason, "model_unavailable");
  assert.equal(run.models.builder.status, "selected");
  assert.equal(run.models.reviewer.status, "no_match");
  assert.equal(run.result, null);
  assert.equal(run.models.builder.observed, null, "the builder never ran a turn");
  for (const key of run.sessionKeys) assert.equal(manager.pool.get(key), undefined);
  assert.match(run.error, /fx \(reviewer\)/);

  const both = manager.startPair({
    cwd: tempDir(),
    task: "<task>",
    builder: agent(claudeEnv()),
    reviewer: agent(claudeEnv()),
    builderModel: "gpt-6.1-sol",
    reviewerModel: "claude-opus-4-6",
    maxRounds: 1,
  });
  await both.promise;
  assert.equal(both.stopReason, "model_unavailable");
  assert.match(both.error, /fx \(builder\)[\s\S]*fx \(reviewer\)|fx \(reviewer\)[\s\S]*fx \(builder\)/);
  assert.equal((both.error.match(/The run stopped before sending any prompt/g) ?? []).length, 1);
  manager.closeAll();
});

test("pair seats keep separate model records even when both use one agent", async () => {
  const manager = new RunManager();
  const run = manager.startPair({
    cwd: tempDir(),
    task: "<task>",
    builder: agent(claudeEnv()),
    reviewer: agent(claudeEnv()),
    builderModel: "claude-opus-5-5",
    reviewerModel: "sonnet",
    maxRounds: 1,
  });
  await run.promise;
  assert.equal(run.models.builder.target.value, "opus");
  assert.equal(run.models.reviewer.target.value, "sonnet");
  assert.deepEqual(run.notes, []);
  const lines = describeModels(run.models, ["builder", "reviewer"]);
  assert.match(lines[0], /^builder=fx: requested claude-opus-5-5: selected opus \(Opus 5.5; .*\); agent reports opus/);
  assert.match(lines[1], /^reviewer=fx: requested sonnet: selected sonnet/);
  manager.closeAll();
});

test("without a request the record shows the agent's current model and no note", async () => {
  const manager = new RunManager();
  const run = manager.startSolo({ cwd: tempDir(), agent: agent(claudeEnv()), task: "hi" });
  await run.promise;
  assert.equal(run.models.worker.status, "not_requested");
  assert.equal(run.models.worker.current.value, "default");
  assert.deepEqual(run.notes, []);
  assert.equal(describeModels(run.models)[0], "worker=fx: agent reports default (Default (recommended); Opus 5.5)");
  manager.closeAll();
});

test("a model request the agent never answers neither blocks cancel nor outlives its deadline", { timeout: 15000 }, async (t) => {
  const stalled = agent(claudeEnv({ FIXTURE_STALL_CONFIG: "model" }));
  const manager = new RunManager({ configTimeoutMs: 60_000 });
  t.after(() => manager.closeAll());
  const run = manager.startSolo({ cwd: tempDir(), agent: stalled, task: "hi", model: "sonnet" });
  await until(() => manager.pool.get(run.sessionKeys[0]), { label: "the session to open" });
  const session = manager.pool.get(run.sessionKeys[0]);
  await new Promise((r) => setTimeout(r, 100));
  const started = Date.now();
  await manager.cancel(run.id);
  assert.ok(Date.now() - started < 2000, "cancel returned promptly");
  assert.equal(run.stopReason, "cancelled");
  assert.equal(run.output, "", "no prompt was sent");
  assert.equal(session.alive, false, "a session whose model is unknown is closed");

  const timed = new RunManager({ configTimeoutMs: 200 });
  t.after(() => timed.closeAll());
  const late = timed.startSolo({ cwd: tempDir(), agent: stalled, task: "hi", model: "sonnet" });
  await late.promise;
  assert.equal(late.stopReason, "model_unavailable");
  assert.equal(late.models.worker.status, "failed");
  assert.match(late.error, /Selecting model sonnet got no answer within 200ms/);
  assert.equal(late.output, "");
  assert.equal(timed.pool.get(late.sessionKeys[0]), undefined);
});

test("modelNote is silent for selected and already-current outcomes", () => {
  assert.equal(modelNote("worker", "claude", { requested: "opus", status: "selected" }), null);
  assert.equal(modelNote("worker", "claude", { requested: "opus", status: "already_current" }), null);
  assert.match(
    modelNote("worker", "codex", { requested: "sol", status: "ambiguous", candidates: [{ value: "a" }, { value: "b" }], current: { value: "c" } }),
    /matches several advertised choices \(a, b\); pass one of their values\. .*reports c/
  );
});

test("a model_unavailable run cannot be steered onto the session's other model", async () => {
  const pool = fakePool(() => fakeSession(async (requested) => ({ requested, advertised: [], ...(requested === "bad" ? { status: "no_match" } : { status: "already_current" }) })));
  const manager = new RunManager({ pool });
  const cwd = tempDir();
  const first = manager.startSolo({ cwd, agent: agent(), task: "hi" });
  await first.promise;
  const session = pool.sessions.get(first.sessionKeys[0]);
  const second = manager.startSolo({ cwd, agent: agent(), task: "hi", model: "bad" });
  await second.promise;
  assert.equal(second.stopReason, "model_unavailable");
  assert.ok(pool.sessions.has(first.sessionKeys[0]), "the first run's session stays open");
  await assert.rejects(manager.steer(second.id, "do it anyway"), { code: "model_unavailable", message: /cannot be steered/ });
  assert.equal(second.status, "failed");
  assert.equal(session.prompts.length, 1, "only the first run prompted");
});

test("steering a finished run selects its explicit model again before the prompt", async (t) => {
  const manager = new RunManager();
  t.after(() => manager.closeAll());
  const cwd = tempDir();
  const spec = agent(claudeEnv());
  const first = manager.startSolo({ cwd, agent: spec, task: "hi", model: "sonnet" });
  await first.promise;
  const second = manager.startSolo({ cwd, agent: spec, task: "hi", model: "claude-opus-5-5" });
  await second.promise;
  const session = manager.pool.get(first.sessionKeys[0]);
  assert.equal(session.modelState().current.value, "opus", "the later run switched the shared session");
  await manager.steer(first.id, "again");
  await first.promise;
  assert.equal(first.status, "finished");
  assert.equal(first.models.worker.status, "selected");
  assert.equal(session.modelState().current.value, "sonnet");
  assert.match(first.output, /\[steer\]\nprogress:again/);
  manager.closeAll();
});

test("a steered run whose model cannot be selected again fails before the prompt", async () => {
  let calls = 0;
  const pool = fakePool(() => fakeSession(async (requested) => ({ requested, advertised: [], status: ++calls === 1 ? "selected" : "no_match" })));
  const manager = new RunManager({ pool });
  const run = manager.startSolo({ cwd: tempDir(), agent: agent(), task: "hi", model: "m" });
  await run.promise;
  const session = pool.sessions.get(run.sessionKeys[0]);
  assert.equal(run.status, "finished");
  await manager.steer(run.id, "again");
  await run.promise;
  assert.equal(run.status, "failed");
  assert.equal(run.stopReason, "model_unavailable");
  assert.equal(run.models.worker.status, "no_match");
  assert.equal(session.prompts.length, 1, "the steering prompt was not sent");
  await assert.rejects(manager.steer(run.id, "again"), /cannot be steered/);
});

test("gemini gateway model names and short aliases resolve cleanly for agy", () => {
  const agyChoices = [
    { value: "gemini/gemini-flash-latest", name: "gemini/gemini-flash-latest" },
    { value: "gemini/gemini-4-hydrogen", name: "gemini/gemini-4-hydrogen" },
    { value: "gemini/gemini-4-neon", name: "gemini/gemini-4-neon" },
    { value: "gemini/gemini-4-carbon", name: "gemini/gemini-4-carbon" },
    { value: "gemini/antigravity-preview-latest", name: "gemini/antigravity-preview-latest" },
  ];
  assert.equal(matchModel(agyChoices, "gemini/gemini-4-hydrogen", "gemini/gemini-flash-latest").match.value, "gemini/gemini-4-hydrogen");
  assert.equal(matchModel(agyChoices, "gemini-4-hydrogen", "gemini/gemini-flash-latest").match.value, "gemini/gemini-4-hydrogen");
  assert.equal(matchModel(agyChoices, "gemini-4-hydrogen", "gemini/gemini-flash-latest").via, "normalized_name");
  assert.equal(matchModel(agyChoices, "hydrogen", "gemini/gemini-flash-latest").match.value, "gemini/gemini-4-hydrogen");
  assert.equal(matchModel(agyChoices, "gemini-4-neon", "gemini/gemini-flash-latest").match.value, "gemini/gemini-4-neon");
  assert.equal(matchModel(agyChoices, "neon", "gemini/gemini-flash-latest").match.value, "gemini/gemini-4-neon");
  assert.equal(matchModel(agyChoices, "gemini-4-carbon", "gemini/gemini-flash-latest").match.value, "gemini/gemini-4-carbon");
  assert.equal(matchModel(agyChoices, "carbon", "gemini/gemini-flash-latest").match.value, "gemini/gemini-4-carbon");
});

test("a provider prefix never silently picks one of two spellings of a model", () => {
  const choices = (...values) => values.map((value) => ({ value, name: value }));
  const sol = choices("openai/gpt-6.1-sol", "gpt-6.1-sol");
  assert.equal(matchModel(sol, "gpt-6.1-sol").match.value, "gpt-6.1-sol");
  assert.equal(matchModel(sol, "openai/gpt-6.1-sol").match.value, "openai/gpt-6.1-sol");
  assert.equal(matchModel(sol, "GPT 6.1 Sol").ambiguous?.length, 2);
  assert.equal(matchModel(sol, "GPT 6.1 Sol", "gpt-6.1-sol").match.value, "gpt-6.1-sol");

  const hydrogen = choices("gemini/gemini-4-hydrogen", "gemini-4-hydrogen-preview");
  assert.equal(matchModel(hydrogen, "gemini-4-hydrogen").match.value, "gemini/gemini-4-hydrogen");
  assert.equal(matchModel(hydrogen, "gemini-4-hydrogen-preview").match.value, "gemini-4-hydrogen-preview");
  assert.equal(matchModel(hydrogen, "hydrogen").match.value, "gemini/gemini-4-hydrogen");

  assert.deepEqual(matchModel(choices("default", "opus", "sonnet"), "anthropic/claude-opus"), {});
});

test("multi-hop gateway namespaces normalize to the trailing model id", () => {
  const choices = (...values) => values.map((value) => ({ value, name: value }));
  const opus = choices("openrouter/anthropic/claude-opus-5-5", "openrouter/anthropic/claude-sonnet-5-5");
  assert.equal(matchModel(opus, "claude-opus-5-5").match.value, "openrouter/anthropic/claude-opus-5-5");
  assert.equal(matchModel(opus, "claude-opus-5-5").via, "normalized_name");
  assert.equal(matchModel(opus, "anthropic/claude-opus-5-5").match.value, "openrouter/anthropic/claude-opus-5-5");
  assert.equal(matchModel(opus, "Opus 5.5").match.value, "openrouter/anthropic/claude-opus-5-5");
  assert.equal(matchModel(opus, "openrouter/anthropic/claude-opus-5-5").via, "value");

  const sol = choices("litellm/openai/gpt-6.2-sol", "litellm/openai/gpt-6.2-sol-mini");
  assert.equal(matchModel(sol, "gpt-6.2-sol").match.value, "litellm/openai/gpt-6.2-sol");
  assert.equal(matchModel(sol, "openai/gpt-6.2-sol").match.value, "litellm/openai/gpt-6.2-sol");

  const hydrogen = choices("gateway-a/gemini/gemini-4-hydrogen", "gateway-a/gemini/gemini-4-neon");
  assert.equal(matchModel(hydrogen, "gemini-4-hydrogen").match.value, "gateway-a/gemini/gemini-4-hydrogen");
  assert.equal(matchModel(hydrogen, "gemini/gemini-4-hydrogen").match.value, "gateway-a/gemini/gemini-4-hydrogen");
});

test("full gateway ids match verbatim at tier 1 when several gateways advertise one model", () => {
  const choices = (...values) => values.map((value) => ({ value, name: value }));
  const twoGateways = choices("gateway-a/anthropic/claude-opus-5-5", "gateway-b/anthropic/claude-opus-5-5");
  assert.deepEqual(matchModel(twoGateways, "gateway-a/anthropic/claude-opus-5-5"), { match: twoGateways[0], via: "value" });
  assert.deepEqual(matchModel(twoGateways, "gateway-b/anthropic/claude-opus-5-5"), { match: twoGateways[1], via: "value" });
  assert.equal(matchModel(twoGateways, "claude-opus-5-5").ambiguous?.length, 2);
  assert.equal(matchModel(twoGateways, "anthropic/claude-opus-5-5").ambiguous?.length, 2);

  const twoProxies = choices("gateway-a/claude-opus-5-5", "gateway-b/claude-opus-5-5");
  const bare = matchModel(twoProxies, "claude-opus-5-5", "something-else");
  assert.equal(bare.via, "normalized_name");
  assert.deepEqual(bare.ambiguous.map((c) => c.value), ["gateway-a/claude-opus-5-5", "gateway-b/claude-opus-5-5"]);
  assert.deepEqual(matchModel(twoProxies, "gateway-a/claude-opus-5-5"), { match: twoProxies[0], via: "value" });
  // An unadvertised gateway does not pick one of the advertised ones.
  assert.deepEqual(matchModel(twoProxies, "gateway-c/claude-opus-5-5"), {});
  // The current model still settles a loose match.
  assert.equal(matchModel(twoProxies, "claude-opus-5-5", "gateway-b/claude-opus-5-5").match.value, "gateway-b/claude-opus-5-5");
});

test("namespace normalization guards trailing slashes, empty segments, Bedrock ids and [1m] suffixes", () => {
  const choices = (...values) => values.map((value) => ({ value, name: value }));
  const opus = choices("claude-opus-5-5", "claude-opus-5-5[1m]");
  const routed = choices("gateway-a/anthropic/claude-opus-5-5", "gateway-a/anthropic/claude-opus-5-5[1m]");
  assert.equal(matchModel(routed, "gateway-a/anthropic/claude-opus-5-5/").match.value, "gateway-a/anthropic/claude-opus-5-5");
  assert.equal(matchModel(routed, "gateway-a//anthropic//claude-opus-5-5").match.value, "gateway-a/anthropic/claude-opus-5-5");
  assert.equal(matchModel(routed, " Gateway-A / Anthropic / Claude-Opus-5.5 ").match.value, "gateway-a/anthropic/claude-opus-5-5");
  assert.equal(matchModel(routed, "anthropic/claude-opus-5-5[1m]").match.value, "gateway-a/anthropic/claude-opus-5-5[1m]");
  assert.equal(matchModel(routed, "anthropic/us.anthropic.claude-opus-5-5-v1:0[1m]").match.value, "gateway-a/anthropic/claude-opus-5-5[1m]");
  // The request's namespace must end the value's: gateway-a is not the segment before the id.
  assert.deepEqual(matchModel(routed, "gateway-a/claude-opus-5-5"), {});
  assert.equal(matchModel(opus, "anthropic.claude-opus-5-5").match.value, "claude-opus-5-5");
  assert.equal(matchModel(opus, "us.anthropic.claude-opus-5-5-v1:0").match.value, "claude-opus-5-5");

  const bedrock = choices("us.anthropic.claude-opus-5-5-v1:0", "anthropic.claude-sonnet-5-5-v1:0");
  assert.equal(matchModel(bedrock, "claude-opus-5-5").match.value, "us.anthropic.claude-opus-5-5-v1:0");
  assert.equal(matchModel(bedrock, "claude-sonnet-5-5").match.value, "anthropic.claude-sonnet-5-5-v1:0");

  // Only slashes and empty segments: no loose key, so nothing matches.
  assert.deepEqual(matchModel(opus, "/"), {});
  assert.deepEqual(matchModel(opus, "///"), {});
  // A display name with a slash keeps its whole text: "Opus 5.5 / 1M" is not the model "1m".
  const named = [{ value: "big", name: "Opus 5.5 / 1M" }, { value: "one", name: "1M" }];
  assert.equal(matchModel(named, "opus 5.5 / 1m").match.value, "big");
  assert.equal(matchModel(named, "1m").match.value, "one");
});
