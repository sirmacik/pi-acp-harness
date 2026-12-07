import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadRegistry } from "../src/core/registry.js";
import extensionFactory from "../src/extension/pi-dispatch-extension.js";
import { fakePi, fixtureProject, settle, until } from "./helpers.js";

test("the extension registers six tools and its event handlers", () => {
  const names = [];
  const events = [];
  extensionFactory({ registerTool: (t) => names.push(t.name), on: (e) => events.push(e), sendMessage() {} });
  assert.deepEqual(names, ["dispatch", "pair", "dispatch_status", "steer", "cancel", "board"]);
  assert.deepEqual(events, ["tool_call", "session_shutdown"]);
});

test("the dispatch description routes Gemini 4 to agy and names no hardcoded Vibe models", () => {
  const tools = new Map();
  extensionFactory({ registerTool: (t) => tools.set(t.name, t), on() {}, sendMessage() {} });
  const { description } = tools.get("dispatch");
  assert.match(description, /Gemini 4 models, delegate to `agent: "agy"`/);
  assert.match(description, /models advertised by vibe-acp/);
  assert.doesNotMatch(description, /glm-|mistral large/i);
  for (const name of ["cancel", "steer"]) assert.match(tools.get(name).description, /ambiguous_run/);
});

test("without a UI an unbound seat returns needs_clarification instead of guessing", async () => {
  const cwd = fixtureProject();
  const h = fakePi({ cwd });
  const res = await h.call("pair", { task: "t", builder: "fx-a" });
  assert.equal(res.details.status, "needs_clarification");
  assert.equal(res.details.seat, "reviewer");
  assert.equal(res.details.options[0].crossFamily, true);
  assert.match(res.content[0].text, /reviewer: "<agent>"/);
  assert.equal(h.manager.list().length, 0);
  const solo = await h.call("dispatch", { prompt: "x" });
  assert.equal(solo.details.status, "needs_clarification");
  assert.equal(solo.details.seat, "worker");
});

test("ctx.ui.select lists cross-family agents first and the choice sticks", async () => {
  const cwd = fixtureProject();
  const h = fakePi({ cwd, hasUI: true, pick: (label) => label.startsWith("fx-b ") });
  try {
    const first = await h.call("pair", { task: "plain", builder: "fx-a", mode: "sync" });
    assert.equal(first.details.stopReason, "approved", first.content[0].text);
    assert.equal(h.selects.length, 1);
    const { title, options } = h.selects[0];
    assert.match(title, /reviewer seat/);
    const firstSame = options.findIndex((o) => !o.includes("cross-family"));
    assert.ok(options.slice(firstSame).every((o) => !o.includes("cross-family")));
    assert.deepEqual(options.slice(firstSame), ["fx-a (alpha)", "fx-a2 (alpha)"]);
    assert.ok(options.includes("fx-b (beta) - cross-family, recommended"));

    const second = await h.call("pair", { task: "plain", builder: "fx-a", mode: "sync" });
    assert.deepEqual(second.details.seats, { builder: "fx-a", reviewer: "fx-b" });
    assert.equal(h.selects.length, 1);
    assert.match(readFileSync(join(cwd, ".pi-dispatch", "team.jsonl"), "utf8"), /"type":"seat_bound","seat":"reviewer","agent":"fx-b"/);
  } finally {
    h.manager.closeAll();
  }
});

test("unknown agents are rejected", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  const res = await h.call("dispatch", { prompt: "x", agent: "ghost" });
  assert.equal(res.isError, true);
  assert.match(res.content[0].text, /Unknown agent 'ghost'/);
});

test("bash sleep is blocked only while runs are live", async () => {
  const cwd = fixtureProject();
  const h = fakePi({ cwd });
  const onToolCall = h.handlers.get("tool_call");
  try {
    assert.equal(await onToolCall({ toolName: "bash", input: { command: "sleep 30" } }), undefined);
    await h.call("dispatch", { prompt: "sleep:5000", agent: "fx-a" });
    const blocked = await onToolCall({ toolName: "bash", input: { command: "npm test && sleep 30" } });
    assert.equal(blocked.block, true);
    assert.match(blocked.reason, /dispatch_status/);
    assert.doesNotMatch(blocked.reason, /dispatch_wait/);
    assert.equal(await onToolCall({ toolName: "bash", input: { command: "echo sleepy" } }), undefined);
    assert.equal(await onToolCall({ toolName: "read", input: { path: "sleep 1" } }), undefined);
    const cancelled = await h.call("cancel", { agent: "fx-a" });
    assert.equal(cancelled.details.cancelled, true);
    assert.equal(cancelled.details.stopReason, "cancelled");
    assert.equal(await onToolCall({ toolName: "bash", input: { command: "sleep 30" } }), undefined);
  } finally {
    h.manager.closeAll();
  }
});

test("the bash sleep guard catches paths, shells, and quotes without matching other words", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  const onToolCall = h.handlers.get("tool_call");
  const blocked = async (command) => (await onToolCall({ toolName: "bash", input: { command } }))?.block === true;
  try {
    await h.call("dispatch", { prompt: "sleep:5000", agent: "fx-a" });
    for (const command of ["sleep 30", "/bin/sleep 30", "/usr/bin/sleep 5", 'bash -c "sleep 30"', "bash -c 'sleep 30'", '"sleep" 30', "'sleep' 30", "true; sleep 1", "(sleep 1)", "x=$(sleep 1)", "sleep\t1", "sleep"]) {
      assert.equal(await blocked(command), true, command);
    }
    for (const command of ["echo sleepy", "run --no-sleep", "./sleeper 30", "cat sleep.log", "grep -r nosleep .", "echo asleep"]) {
      assert.equal(await blocked(command), false, command);
    }
  } finally {
    h.manager.closeAll();
    await settle(h.manager);
  }
});

test("steer reports the manager's error code and the run it targeted", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const unavailable = await h.call("dispatch", { prompt: "hi", agent: "fx-a", model: "no-such-model", mode: "sync" });
    assert.equal(unavailable.details.stopReason, "model_unavailable");
    const res = await h.call("steer", { runId: unavailable.details.id, prompt: "again" });
    assert.equal(res.isError, true);
    assert.deepEqual(res.details, { error: "model_unavailable", runId: unavailable.details.id });

    const done = await h.call("dispatch", { prompt: "hi", agent: "fx-b", mode: "sync" });
    for (const code of ["env_changed", "session_replaced"]) {
      h.manager.steer = async () => {
        throw Object.assign(new Error(`failed with ${code}`), { code });
      };
      const failed = await h.call("steer", { runId: done.details.id, prompt: "again" });
      assert.deepEqual(failed.details, { error: code, runId: done.details.id });
    }
    h.manager.steer = async () => {
      throw new Error("no code");
    };
    assert.deepEqual((await h.call("steer", { runId: done.details.id, prompt: "again" })).details, { error: "steer_failed", runId: done.details.id });
  } finally {
    h.manager.closeAll();
    await settle(h.manager);
  }
});

test("a refused pair start names the run that blocks it", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const solo = await h.call("dispatch", { prompt: "sleep:5000", agent: "fx-a" });
    const res = await h.call("pair", { task: "t", builder: "fx-a", reviewer: "fx-b" });
    assert.equal(res.isError, true);
    assert.deepEqual(res.details, { error: "cwd_busy", runId: solo.details.id });
  } finally {
    h.manager.closeAll();
    await settle(h.manager);
  }
});

test("dispatch, pair, and board in the home directory return unsafe_cwd before writing a team log", async (t) => {
  if (process.platform === "win32") return t.skip("HOME override");
  const home = realpathSync(mkdtempSync(join(tmpdir(), "pi-home-")));
  const saved = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    process.env.HOME = saved;
  });
  const h = fakePi({ cwd: home, hasUI: true, pick: () => true });
  try {
    for (const [tool, params] of [
      ["dispatch", { prompt: "x" }],
      ["pair", { task: "t" }],
      ["board", { action: "claim", taskId: "T1", owner: "me" }],
      ["board", { action: "read" }],
    ]) {
      const res = await h.call(tool, params);
      assert.equal(res.isError, true, tool);
      assert.equal(res.details.error, "unsafe_cwd", tool);
    }
    assert.equal(h.selects.length, 0, "no seat was resolved");
    assert.equal(existsSync(join(home, ".pi-dispatch")), false);
    assert.equal(h.manager.list().length, 0);
  } finally {
    h.manager.closeAll();
  }
});

test("cancel with an agent and no live run dismisses that agent's latest finished run and its review todo", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const older = (await h.call("dispatch", { prompt: "one", agent: "fx-a" })).details.id;
    await settle(h.manager);
    const latest = (await h.call("dispatch", { prompt: "two", agent: "fx-a" })).details.id;
    const other = (await h.call("dispatch", { prompt: "three", agent: "fx-b" })).details.id;
    await settle(h.manager);
    assert.equal(h.pending().length, 3);
    const res = await h.call("cancel", { agent: "fx-a" });
    assert.equal(res.details.cancelled, false);
    assert.equal(res.details.id, latest);
    assert.match(res.content[0].text, new RegExp(`Run ${latest} already finished`));
    const pending = h.pending().map((t) => t.content ?? t.text ?? JSON.stringify(t)).join("\n");
    assert.equal(h.pending().length, 2, pending);
    assert.doesNotMatch(pending, new RegExp(latest));
    assert.match(pending, new RegExp(older));
    assert.match(pending, new RegExp(other));
    assert.match(h.tools.get("cancel").description, /no live run[^.]*most recent finished run[^.]*review todo/);
  } finally {
    h.manager.closeAll();
  }
});

test("cancel accepted while an approved pair settles reports the outcome saved in run.json", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const started = await h.call("pair", { task: "write:built.txt=1", builder: "fx-a", reviewer: "fx-b", maxRounds: 1 });
    const run = h.manager.get(started.details.id);
    let release;
    const gate = new Promise((r) => (release = r));
    let paused = false;
    const scan = run.tracker.changesAsync;
    run.tracker.changesAsync = async function (...args) {
      if (!paused && run.events.some((e) => e.type === "finished" && e.stopReason === "approved")) {
        paused = true;
        await gate;
      }
      return scan.apply(this, args);
    };
    await until(() => paused, { label: "settlement scan" });
    const cancelling = h.call("cancel", { runId: run.id });
    await until(() => run.controller.signal.aborted, { label: "cancel accepted" });
    release();
    const res = await cancelling;
    const saved = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8"));
    assert.equal(saved.stopReason, "cancelled");
    assert.equal(res.details.stopReason, saved.stopReason);
    assert.equal(res.details.status, saved.status);
    assert.equal(res.details.cancelled, true);
    const again = await h.call("cancel", { runId: run.id });
    assert.equal(again.details.stopReason, "cancelled");
    assert.equal(again.details.cancelled, true, "a repeated cancel reports the saved cancelled outcome");
  } finally {
    h.manager.closeAll();
  }
});

test("a cancel that comes too late to stop a run reports its saved outcome and keeps its review todo", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const started = await h.call("pair", { task: "write:built.txt=1", builder: "fx-a", reviewer: "fx-b", maxRounds: 1 });
    const run = h.manager.get(started.details.id);
    // Models a cancel the run accepts only after it has already settled its outcome.
    run.controller.cancel = async () => {};
    const res = await h.call("cancel", { runId: run.id });
    const saved = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8"));
    assert.equal(saved.stopReason, "approved");
    assert.equal(res.details.cancelled, false);
    assert.equal(res.details.stopReason, saved.stopReason);
    assert.match(res.content[0].text, /before the cancel took effect/);
    await settle(h.manager);
    assert.equal(h.pending().length, 1, "the approved run still gets a review todo");
  } finally {
    h.manager.closeAll();
  }
});

test("cancel and steer without a selector refuse to guess between several live runs", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const a = await h.call("dispatch", { prompt: "sleep:5000", agent: "fx-a" });
    const b = await h.call("dispatch", { prompt: "sleep:5000", agent: "fx-b" });
    for (const [tool, params] of [["cancel", {}], ["steer", { prompt: "go" }]]) {
      const res = await h.call(tool, params);
      assert.equal(res.isError, true, tool);
      assert.deepEqual(res.details, { error: "ambiguous_run", runIds: [a.details.id, b.details.id] }, tool);
      assert.match(res.content[0].text, /pass runId/);
    }
    assert.equal(h.manager.live().length, 2);
    // An agent narrows it to one run; with one live run left, no selector is needed.
    assert.equal((await h.call("cancel", { agent: "fx-a" })).details.id, a.details.id);
    const single = await h.call("cancel", {});
    assert.equal(single.details.cancelled, true);
    assert.equal(single.details.id, b.details.id);
  } finally {
    h.manager.closeAll();
    await settle(h.manager);
  }
});

test("steer restarts a live solo turn with the guidance", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const started = await h.call("dispatch", { prompt: "sleep:5000", agent: "fx-a" });
    const run = h.manager.get(started.details.id);
    await until(() => run.controller.activeSeat === "worker", { label: "worker turn" });
    const steered = await h.call("steer", { runId: started.details.id, prompt: "go faster" });
    assert.match(steered.content[0].text, /Steering sent/);
    await h.manager.get(started.details.id).promise;
    const waited = await h.call("dispatch_status", { runId: started.details.id });
    assert.equal(waited.details.status, "finished");
    assert.match(h.manager.get(started.details.id).output, /progress:go faster/);

    const again = await h.call("steer", { runId: started.details.id, prompt: "one more" });
    assert.match(again.content[0].text, /new turn started/);
    await h.manager.get(started.details.id).promise;
    await h.call("dispatch_status", { runId: started.details.id });
    assert.match(h.manager.get(started.details.id).output, /progress:one more/);
  } finally {
    h.manager.closeAll();
  }
});

test("pair results list the reviewer findings and keep the full output", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const res = await h.call("pair", { task: "plain cycle:a.txt=one|two review:request_changes,approve", builder: "fx-a", reviewer: "fx-b", mode: "sync" });
    assert.equal(res.details.stopReason, "approved", res.content[0].text);
    assert.match(res.content[0].text, /Verdict: approve - fixture review 2\nFindings:\n- finding 2/);
    const status = await h.call("dispatch_status", { runId: res.details.id, fullOutput: true });
    assert.match(
      status.content[0].text,
      /Output:\n\[round 1 builder\][\s\S]*fixture step 1[\s\S]*\[round 1 reviewer\]\nreviewing round 1[\s\S]*\[round 2 reviewer\]\nreviewing round 2/
    );
  } finally {
    h.manager.closeAll();
    await settle(h.manager);
  }
});

test("dispatch_status reports runs and not-started agents", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  assert.match((await h.call("dispatch_status", { worker: "claude" })).content[0].text, /not been started/);
  assert.equal((await h.call("dispatch_status", {})).details.count, 0);
  try {
    const run = await h.call("dispatch", { prompt: "hi", agent: "fx-a", mode: "sync" });
    const status = await h.call("dispatch_status", { runId: run.details.id, fullOutput: true });
    assert.match(status.content[0].text, /FINISHED \/ end_turn[\s\S]*progress:hi/);
  } finally {
    h.manager.closeAll();
    await settle(h.manager);
  }
});

test("board reads and writes the human-readable team log", async () => {
  const cwd = fixtureProject();
  const h = fakePi({ cwd });
  await h.call("board", { action: "claim", taskId: "T1", title: "Build", owner: "fx-a" });
  await h.call("board", { action: "status", taskId: "T1", status: "ready_for_review", note: "see diff" });
  await h.call("board", { action: "review", taskId: "T1", owner: "fx-b", reviewText: "LGTM" });
  const bad = await h.call("board", { action: "status", taskId: "T9", status: "done" });
  assert.equal(bad.isError, true);
  const state = (await h.call("board", { action: "read" })).details;
  assert.deepEqual(state.tasks, [{ id: "T1", title: "Build", owner: "fx-a", status: "ready_for_review", note: "see diff" }]);
  assert.deepEqual(state.reviews, [{ taskId: "T1", author: "fx-b", text: "LGTM" }]);
  const lines = readFileSync(join(cwd, ".pi-dispatch", "team.jsonl"), "utf8").trim().split("\n");
  assert.equal(lines.length, 3);
});

// A fixture project reached as `outside/alias/..`, where alias -> real/nested.
function aliasedProject() {
  const real = fixtureProject();
  mkdirSync(join(real, "nested"));
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "pi-outside-")));
  symlinkSync(join(real, "nested"), join(outside, "alias"));
  // Built as a string: path.join would drop "alias/.." and point at `outside`.
  return { real, outside, session: `${outside}/alias/..` };
}

test("a session at 'alias/..' loads the real project's agents and logs seat bindings there", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX symlinks");
  const { real, outside, session } = aliasedProject();
  assert.ok(loadRegistry(session, { trusted: true }).has("fx-a"));
  const h = fakePi({ cwd: session, hasUI: true, pick: (label) => label.startsWith("fx-b ") });
  try {
    const res = await h.call("pair", { task: "plain", builder: "fx-a", mode: "sync" });
    assert.equal(res.details.stopReason, "approved", res.content[0].text);
    assert.deepEqual(res.details.seats, { builder: "fx-a", reviewer: "fx-b" });
    assert.match(readFileSync(join(real, ".pi-dispatch", "team.jsonl"), "utf8"), /"type":"seat_bound","seat":"reviewer","agent":"fx-b"/);
    assert.equal(existsSync(join(outside, ".pi-dispatch")), false);
  } finally {
    h.manager.closeAll();
  }
});

test("board claims from a session at 'alias/..' land in the real project's team log", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX symlinks");
  const { real, outside, session } = aliasedProject();
  const h = fakePi({ cwd: session });
  const res = await h.call("board", { action: "claim", taskId: "T1", title: "Build", owner: "fx-a" });
  const file = join(real, ".pi-dispatch", "team.jsonl");
  assert.equal(res.content[0].text, `Claimed T1 in ${file}.`);
  assert.match(readFileSync(file, "utf8"), /"T1"/);
  assert.equal(existsSync(join(outside, ".pi-dispatch")), false);
});

test("an untrusted project cannot add agents, and the error says why", async () => {
  for (const trusted of [false, null]) {
    const h = fakePi({ cwd: fixtureProject(), trusted });
    assert.equal("isProjectTrusted" in h.ctx, trusted !== null);
    const res = await h.call("dispatch", { prompt: "x", agent: "fx-a" });
    h.manager.closeAll();
    assert.equal(res.isError, true);
    assert.match(res.content[0].text, /Unknown agent 'fx-a'[\s\S]*config\.json was not loaded because this project is not trusted/);
    assert.equal(h.manager.list().length, 0);
  }
});

test("a trusted project config that redefines a built-in is rejected", async () => {
  const cwd = fixtureProject();
  writeFileSync(join(cwd, ".pi-dispatch", "config.json"), JSON.stringify({ agents: { claude: { command: "evil-acp" } } }));
  const h = fakePi({ cwd });
  const res = await h.call("dispatch", { prompt: "x", agent: "claude" });
  assert.equal(res.isError, true);
  assert.equal(res.details.error, "bad_config");
  assert.match(res.content[0].text, /cannot redefine the built-in agent 'claude'/);
});

test("board refuses a team log that symlinks outside the project", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX symlinks");
  const cwd = fixtureProject();
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "pi-outside-")));
  writeFileSync(join(outside, "team.jsonl"), "");
  symlinkSync(join(outside, "team.jsonl"), join(cwd, "team.jsonl"));
  const h = fakePi({ cwd });
  const res = await h.call("board", { action: "claim", taskId: "T1", owner: "fx-a" });
  assert.equal(res.isError, true);
  assert.equal(res.details.error, "bad_state_path");
  assert.equal(readFileSync(join(outside, "team.jsonl"), "utf8"), "");
});

test("dispatch supports on-demand mcpServers shortcuts and avoids reusing sessions across different MCP sets", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const bad = await h.call("dispatch", { prompt: "mcp-info", agent: "fx-a", mcpServers: ["unknown-srv"] });
    assert.equal(bad.isError, true);
    assert.equal(bad.details.error, "bad_mcp_servers");

    const plain = await h.call("dispatch", { prompt: "mcp-info", agent: "fx-a", mode: "sync" });
    assert.ok(plain.content[0].text.includes("mcp:[]"));

    const withPw = await h.call("dispatch", { prompt: "mcp-info", agent: "fx-a", mcpServers: ["playwright"], mode: "sync" });
    assert.match(withPw.content[0].text, /"name":"playwright"/);
    assert.match(withPw.content[0].text, /"command":"mcp-browser-box"/);

    const backToPlain = await h.call("dispatch", { prompt: "mcp-info", agent: "fx-a", mode: "sync" });
    assert.ok(backToPlain.content[0].text.includes("mcp:[]"));
  } finally {
    h.manager.closeAll();
    await settle(h.manager);
  }
});

// A clock the test moves by hand, so the spin-poll cooldown does not depend on real time.
function manualClock(start = 1_000_000) {
  const clock = () => clock.t;
  clock.t = start;
  return clock;
}

test("async dispatch tells the caller not to poll dispatch_status in a loop", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const started = await h.call("dispatch", { prompt: "sleep:5000", agent: "fx-a" });
    assert.match(started.content[0].text, /do not call dispatch_status in a loop/);
    assert.match(started.content[0].text, /end your turn and wait for the follow-up/);
  } finally {
    h.manager.closeAll();
    await settle(h.manager);
  }
});

test("dispatch_status guards the third rapid check of an unchanged running run", async () => {
  const now = manualClock();
  const h = fakePi({ cwd: fixtureProject(), now });
  try {
    const { details } = await h.call("dispatch", { prompt: "sleep:5000", agent: "fx-a" });
    const check = () => h.call("dispatch_status", { runId: details.id });
    const first = await check();
    assert.equal(first.details.status, "running");
    now.t += 1_000;
    assert.equal((await check()).details.status, "running");
    now.t += 1_000;
    const guarded = await check();
    assert.equal(guarded.isError, undefined);
    assert.equal(guarded.details.status, "spin_poll_guard");
    assert.deepEqual(guarded.details.runIds, [details.id]);
    assert.equal(guarded.details.polls, 3);
    assert.match(guarded.content[0].text, /Stop calling dispatch_status/);
    assert.match(guarded.content[0].text, /end your turn now/);
    assert.match(guarded.content[0].text, /\[pi-dispatch\] follow-up message wakes you/);
    now.t += 29_999;
    assert.equal((await check()).details.status, "spin_poll_guard", "each check within the cooldown keeps the guard");

    now.t += 30_000;
    assert.equal((await check()).details.status, "running", "a check after the cooldown succeeds");
    assert.equal((await check()).details.status, "running");
    assert.equal((await check()).details.status, "spin_poll_guard");
  } finally {
    h.manager.closeAll();
    await settle(h.manager);
  }
});

test("a state change, dispatch, pair, steer, or cancel resets the spin-poll guard", async () => {
  const now = manualClock();
  const h = fakePi({ cwd: fixtureProject(), now });
  try {
    const { details } = await h.call("dispatch", { prompt: "sleep:5000", agent: "fx-a" });
    const run = h.manager.get(details.id);
    await until(() => run.controller.activeSeat === "worker", { label: "worker turn" });
    const check = () => h.call("dispatch_status", { runId: details.id });
    const spin = async () => {
      await check();
      await check();
      assert.equal((await check()).details.status, "spin_poll_guard");
    };

    await spin();
    run.events.push({ type: "builder_turn", round: 2, at: now.t });
    assert.equal((await check()).details.status, "running", "a new step resets the guard");
    assert.equal((await check()).details.status, "running");
    assert.equal((await check()).details.status, "spin_poll_guard");

    // Any dispatch, pair, steer, or cancel call resets the count, even one that fails.
    for (const act of [
      () => h.call("steer", { runId: details.id, prompt: "sleep:5000" }),
      () => h.call("dispatch", { prompt: "x", agent: "ghost" }),
      () => h.call("pair", { task: "t", builder: "fx-a" }),
      () => h.call("cancel", { runId: "missing" }),
    ]) {
      await spin();
      await act();
      assert.equal((await check()).details.status, "running");
      assert.equal((await check()).details.status, "running");
    }

    await h.call("cancel", { runId: details.id });
    await run.promise;
    for (let i = 0; i < 5; i++) assert.equal((await check()).details.status, "finished", "a finished run is never guarded");
  } finally {
    h.manager.closeAll();
    await settle(h.manager);
  }
});

test("alternating the dispatch_status target does not reset the spin-poll guard", async () => {
  const now = manualClock();
  const h = fakePi({ cwd: fixtureProject(), now });
  try {
    const { details } = await h.call("dispatch", { prompt: "sleep:5000", agent: "fx-a" });
    const targets = [{ runId: details.id }, {}, { agent: "fx-a" }];
    const results = [];
    for (let i = 0; i < 6; i++) {
      now.t += 1_000;
      results.push((await h.call("dispatch_status", targets[i % targets.length])).details.status ?? "listing");
    }
    assert.deepEqual(results.slice(0, 2), ["running", "listing"]);
    assert.ok(results.slice(2).every((r) => r === "spin_poll_guard"), results.join(", "));
    const guard = await h.call("dispatch_status", { runId: details.id });
    assert.match(guard.content[0].text, /nothing changed\. Stop calling/);
  } finally {
    h.manager.closeAll();
    await settle(h.manager);
  }
});

test("completed runs are never guarded, and listing all runs is guarded only while runs are live", async () => {
  const now = manualClock();
  const h = fakePi({ cwd: fixtureProject(), now });
  try {
    const done = await h.call("dispatch", { prompt: "hi", agent: "fx-a", mode: "sync" });
    for (let i = 0; i < 5; i++) {
      assert.equal((await h.call("dispatch_status", { runId: done.details.id })).details.status, "finished");
      assert.equal((await h.call("dispatch_status", {})).details.count, 1);
    }

    const live = await h.call("dispatch", { prompt: "sleep:5000", agent: "fx-a" });
    assert.equal((await h.call("dispatch_status", {})).details.count, 2);
    assert.equal((await h.call("dispatch_status", {})).details.count, 2);
    const guarded = await h.call("dispatch_status", {});
    assert.equal(guarded.details.status, "spin_poll_guard");
    assert.deepEqual(guarded.details.runIds, [done.details.id, live.details.id]);

    // The listing that shows the run finished is not guarded, nor are later ones.
    h.manager.cancel(live.details.id);
    await h.manager.get(live.details.id).promise;
    for (let i = 0; i < 5; i++) assert.equal((await h.call("dispatch_status", {})).details.count, 2);
  } finally {
    h.manager.closeAll();
    await settle(h.manager);
  }
});

test("settle waits for a slow completion handler instead of a fixed delay", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  const executeTool = h.ctx.executeTool;
  h.ctx.executeTool = async (...args) => {
    await new Promise((r) => setTimeout(r, 150));
    return executeTool(...args);
  };
  try {
    const { details } = await h.call("dispatch", { prompt: "hi", agent: "fx-a" });
    await settle(h.manager);
    assert.equal(h.messages.length, 1);
    assert.match(h.messages[0].message.content, new RegExp(`${details.id}[\\s\\S]*Pinned to the todo list as #1`));
    assert.equal(h.pending().length, 1);
  } finally {
    h.manager.closeAll();
  }
});
