import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { fakePi, fixtureProject } from "./helpers.js";

function recordStarts(h) {
  const calls = [];
  for (const [method, kind] of [["startSolo", "solo"], ["startPair", "pair"]]) {
    h.manager[method] = (params) => {
      calls.push(params);
      return {
        id: `test-${kind}`, kind, status: "running", stopReason: null,
        cwd: params.cwd, runDir: join(params.cwd, ".pi-dispatch", "runs", "test"),
        task: params.task, seats: kind === "solo" ? { worker: params.agent.name } : { builder: params.builder.name, reviewer: params.reviewer.name },
        startedAt: Date.now(), finishedAt: null, result: null, error: null,
        events: [], notes: [], output: "",
      };
    };
  }
  return calls;
}

test("dispatch and pair can target an explicit project without changing the Pi context", async () => {
  const cwd = fixtureProject();
  const target = fixtureProject();
  const h = fakePi({ cwd });
  const calls = recordStarts(h);
  const solo = await h.call("dispatch", { prompt: "x", agent: "claude", cwd: target, snapshotTimeoutMs: 900 });
  const pair = await h.call("pair", { task: "x", builder: "claude", reviewer: "codex", cwd: target, snapshotTimeoutMs: 1200 });
  assert.equal(solo.isError, undefined);
  assert.equal(pair.isError, undefined);
  assert.deepEqual(calls.map((c) => c.cwd), [target, target]);
  assert.deepEqual(calls.map((c) => c.snapshotTimeoutMs), [900, 1200]);
  assert.equal(h.ctx.cwd, cwd);
  assert.equal(solo.details.cwd, target);
  assert.equal(pair.details.cwd, target);
});

test("an explicit directory does not inherit another project's trust", async () => {
  const h = fakePi({ cwd: fixtureProject(), trusted: true });
  const calls = recordStarts(h);
  const target = fixtureProject();
  const result = await h.call("dispatch", { prompt: "x", agent: "fx-a", cwd: target });
  assert.equal(result.isError, true);
  assert.match(result.content[0].text, /not trusted/);
  assert.equal(calls.length, 0);
});

test("relative working directories are refused before starting agents", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  const calls = recordStarts(h);
  for (const [name, params] of [["dispatch", { prompt: "x", agent: "claude" }], ["pair", { task: "x", builder: "claude", reviewer: "codex" }]]) {
    const result = await h.call(name, { ...params, cwd: "../some-project" });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /absolute project path/);
  }
  assert.equal(calls.length, 0);
});

test("worktree defaults to false and passes through to dispatch and pair when set", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  const calls = recordStarts(h);
  await h.call("dispatch", { prompt: "x", agent: "claude" });
  await h.call("dispatch", { prompt: "x", agent: "claude", worktree: true });
  await h.call("pair", { task: "x", builder: "claude", reviewer: "codex", worktree: true });
  assert.deepEqual(calls.map((c) => c.worktree), [false, true, true]);
});

test("an unknown agent from another directory's config names the cwd mismatch, not only trust", async () => {
  const home = fixtureProject();
  const target = fixtureProject();
  const h = fakePi({ cwd: home, trusted: true });
  const calls = recordStarts(h);
  const defined = await h.call("dispatch", { prompt: "x", agent: "fx-a", cwd: target });
  assert.equal(defined.isError, true);
  assert.equal(defined.details.error, "unknown_agent");
  const message = defined.content[0].text;
  assert.match(message, /config\.json was not loaded because this project is not trusted/);
  assert.ok(message.includes(`cwd ${target} is not Pi's working directory ${home}`), message);
  assert.match(message, /It defines 'fx-a'\./);
  const missing = await h.call("pair", { task: "x", builder: "vm-claude", reviewer: "codex", cwd: target });
  assert.match(missing.content[0].text, /It does not define 'vm-claude' either \(it defines: fx-a, fx-a2, fx-b\)/);
  assert.equal(calls.length, 0);
});

test("an unknown agent in Pi's own untrusted project says the host does not trust it", async () => {
  const cwd = fixtureProject();
  for (const [trusted, why] of [[false, /Pi reports the project as untrusted/], [null, /this Pi host does not report project trust/]]) {
    const h = fakePi({ cwd, trusted });
    const res = await h.call("dispatch", { prompt: "x", agent: "fx-b" });
    assert.match(res.content[0].text, why);
    assert.match(res.content[0].text, /It defines 'fx-b'\. Run \/trust in Pi/);
    assert.doesNotMatch(res.content[0].text, /not Pi's working directory/);
  }
});

test("an unknown agent with no project config, or a loaded one without it, says so", async () => {
  const home = fixtureProject();
  const bare = fixtureProject();
  const h = fakePi({ cwd: home });
  const loaded = await h.call("dispatch", { prompt: "x", agent: "vm-claude" });
  assert.match(loaded.content[0].text, /config\.json was loaded but does not define 'vm-claude'/);
  rmSync(join(bare, ".pi-dispatch"), { recursive: true });
  const none = await h.call("dispatch", { prompt: "x", agent: "vm-claude", cwd: bare });
  assert.ok(none.content[0].text.includes(`No .pi-dispatch/config.json exists in ${bare}`), none.content[0].text);
  assert.ok(none.content[0].text.includes(`Pi's working directory is ${home}`));
});
