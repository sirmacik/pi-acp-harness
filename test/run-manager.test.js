import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentRegistry } from "../src/core/registry.js";
import { CANCELLED_SNAPSHOT_WARNING } from "../src/core/pair-loop.js";
import { safeWriteFile } from "../src/core/paths.js";
import { RunManager, summarize } from "../src/core/run-manager.js";
import { AgentSession, resolveAgyEnv, SessionPool } from "../src/core/session-pool.js";
import { until } from "./helpers.js";
const fixture = { name: "fx", spec: { command: process.execPath, args: [join(import.meta.dirname, "fixture-agent.js")] } };
const silent = { name: "silent", spec: { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] } };
const cwd = () => realpathSync(mkdtempSync(join(tmpdir(), "pi-runs-")));
const quiesce = { intervalMs: 5, maxMs: 100 };

test("cancel returns promptly while the agent is still starting", async () => {
  const manager = new RunManager({ quiesce });
  try {
    const run = manager.startSolo({ cwd: cwd(), agent: silent, task: "x" });
    await new Promise((r) => setTimeout(r, 100));
    const started = Date.now();
    await manager.cancel(run.id);
    assert.ok(Date.now() - started < 2000);
    assert.equal(run.stopReason, "cancelled");
    // Nothing ran, so no baseline was taken and there is no diff to point at.
    assert.equal(existsSync(join(run.runDir, "final.diff")), false);
  } finally {
    manager.closeAll();
  }
});

test("when one pair session fails to open, the other is still released", async () => {
  const closed = [];
  const pool = new SessionPool({
    open: (spec) =>
      spec.command === "fail"
        ? Promise.reject(new Error("boom"))
        : new Promise((r) => setTimeout(() => r({ alive: true, close: () => closed.push(spec.command) }), 100)),
  });
  const manager = new RunManager({ pool, quiesce });
  const run = manager.startPair({ cwd: cwd(), task: "t", builder: { name: "b", spec: { command: "slow" } }, reviewer: { name: "r", spec: { command: "fail" } } });
  await run.promise;
  assert.equal(run.status, "failed");
  assert.match(run.error, /boom/);
  assert.deepEqual(closed, ["slow"]);
  assert.deepEqual(pool.keys(), []);
});

test("a paired run needs its directory to itself", async () => {
  const manager = new RunManager({ quiesce });
  const dir = cwd();
  try {
    const solo = manager.startSolo({ cwd: dir, agent: fixture, task: "sleep:2000" });
    assert.throws(() => manager.startPair({ cwd: dir, task: "t", builder: fixture, reviewer: fixture }), (err) => err.code === "cwd_busy" && err.runId === solo.id);
    await manager.cancel(solo.id);
    const pair = manager.startPair({ cwd: dir, task: "sleep:2000", builder: fixture, reviewer: fixture });
    assert.throws(() => manager.startSolo({ cwd: dir, agent: { ...fixture, name: "fx2" }, task: "x" }), (err) => err.code === "cwd_busy" && err.runId === pair.id);
    await manager.cancel(pair.id);
    assert.equal(pair.stopReason, "cancelled");
  } finally {
    manager.closeAll();
  }
});

test("directory ownership sees through symlinks and covers nested directories", async () => {
  const manager = new RunManager({ quiesce });
  const dir = cwd();
  mkdirSync(join(dir, "sub"));
  const alias = join(cwd(), "alias");
  symlinkSync(dir, alias);
  const busy = (runId) => (err) => err.code === "cwd_busy" && err.runId === runId;
  try {
    const pair = manager.startPair({ cwd: dir, task: "sleep:2000", builder: fixture, reviewer: fixture });
    // A directory that does not exist yet is still resolved through the symlink above it.
    for (const other of [alias, join(alias, "sub"), join(dir, "sub"), join(alias, "new", "deeper"), join(dir, "new")]) {
      assert.throws(() => manager.startSolo({ cwd: other, agent: fixture, task: "x" }), busy(pair.id), other);
    }
    // A sibling whose name starts with the same characters is a different directory.
    mkdirSync(`${dir}-sibling`);
    const sibling = manager.startSolo({ cwd: `${dir}-sibling`, agent: fixture, task: "sleep:2000" });
    await manager.cancel(sibling.id);
    await manager.cancel(pair.id);
    const solo = manager.startSolo({ cwd: join(alias, "sub"), agent: fixture, task: "sleep:2000" });
    assert.throws(() => manager.startPair({ cwd: dir, task: "t", builder: fixture, reviewer: fixture }), busy(solo.id));
    await manager.cancel(solo.id);
  } finally {
    manager.closeAll();
  }
});

test("a '..' after a symlink climbs from the symlink's target", async () => {
  const manager = new RunManager({ quiesce });
  const owned = cwd();
  mkdirSync(join(owned, "nested"));
  const outside = cwd();
  symlinkSync(join(owned, "nested"), join(outside, "alias"));
  try {
    const pair = manager.startPair({ cwd: owned, task: "sleep:2000", builder: fixture, reviewer: fixture });
    // Built as strings: path.join would drop "alias/.." and point at `outside`.
    for (const other of [`${outside}/alias/..`, `${outside}/alias/../new`]) {
      assert.throws(() => manager.startSolo({ cwd: other, agent: fixture, task: "x" }), (err) => err.code === "cwd_busy" && err.runId === pair.id, other);
    }
    await manager.cancel(pair.id);
  } finally {
    manager.closeAll();
  }
});

test("a run through 'alias/..' tracks, logs, and stores its artifacts in the real cwd", async () => {
  const manager = new RunManager({ quiesce });
  const real = cwd();
  mkdirSync(join(real, "nested"));
  const outside = cwd();
  symlinkSync(join(real, "nested"), join(outside, "alias"));
  try {
    // Built as a string: path.join would drop "alias/.." and point at `outside`.
    const run = manager.startSolo({ cwd: `${outside}/alias/..`, agent: fixture, task: "write:hello.txt=hi" });
    await run.promise;
    assert.equal(run.stopReason, "end_turn");
    assert.equal(run.realCwd, real);
    assert.deepEqual(run.result.changes.map((c) => `${c.status} ${c.path}`), ["added hello.txt"]);
    assert.equal(run.teamFile, join(real, ".pi-dispatch", "team.jsonl"));
    assert.match(readFileSync(run.teamFile, "utf8"), /"run_finished"/);
    assert.equal(run.runDir, join(real, ".pi-dispatch", "runs", run.id));
    assert.match(readFileSync(join(run.runDir, "final.diff"), "utf8"), /hello\.txt/);
    assert.ok(existsSync(join(run.runDir, "run.json")));
    assert.equal(existsSync(join(outside, ".pi-dispatch")), false);
  } finally {
    manager.closeAll();
  }
});

test("wait with an already-aborted signal returns at once", async () => {
  const manager = new RunManager({ quiesce });
  try {
    const run = manager.startSolo({ cwd: cwd(), agent: fixture, task: "sleep:2000" });
    const started = Date.now();
    const outcome = await manager.wait(run.id, { signal: AbortSignal.abort() });
    assert.equal(outcome.done, false);
    assert.ok(Date.now() - started < 500);
    await manager.cancel(run.id);
  } finally {
    manager.closeAll();
  }
});

test("an explicit model the agent does not advertise fails the run before any prompt", async () => {
  const manager = new RunManager({ quiesce });
  try {
    const run = manager.startSolo({ cwd: cwd(), agent: fixture, task: "write:hello.txt=hi", model: "no-such-model" });
    await run.promise;
    assert.equal(run.status, "failed");
    assert.equal(run.stopReason, "model_unavailable");
    assert.match(run.error, /Model 'no-such-model' was not applied/);
    assert.equal(existsSync(join(run.realCwd, "hello.txt")), false);
    const record = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8"));
    assert.equal(record.errorCode, "model_unavailable");
    assert.equal(record.models.worker.status, "no_match");
  } finally {
    manager.closeAll();
  }
});

test("a run refuses a state directory that symlinks outside cwd", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX symlinks");
  const manager = new RunManager({ quiesce });
  try {
    const project = cwd();
    const outside = cwd();
    symlinkSync(outside, join(project, ".pi-dispatch"));
    assert.throws(() => manager.startSolo({ cwd: project, agent: fixture, task: "hi" }), /outside/);
    assert.equal(manager.list().length, 0);
    assert.deepEqual(readdirSync(outside), []);
  } finally {
    manager.closeAll();
  }
});

test("steering a finished run whose pooled session another run replaced never prompts the replacement", async (t) => {
  let gateway = "ONE";
  const pool = new SessionPool({
    open: (spec, dir, opts) => AgentSession.open(fixture.spec, dir, opts),
    agyEnv: () => ({ ...process.env, AGY_LLM_GATEWAY_HEADERS: gateway }),
  });
  const manager = new RunManager({ pool, quiesce });
  t.after(() => manager.closeAll());
  const dir = cwd();
  const agy = { name: "agy", spec: new AgentRegistry().get("agy") };
  const runA = manager.startSolo({ cwd: dir, agent: agy, task: "first" });
  await runA.promise;
  const session1 = pool.get(runA.sessionKeys[0]);

  // A gateway change makes run B reopen the shared key with session 2.
  gateway = "TWO";
  const runB = manager.startSolo({ cwd: dir, agent: agy, task: "second" });
  await runB.promise;
  const session2 = pool.get(runB.sessionKeys[0]);
  assert.equal(runB.sessionKeys[0], runA.sessionKeys[0]);
  assert.notEqual(session2, session1);
  assert.equal(session1.alive, false);
  const outputB = runB.output;
  await assert.rejects(manager.steer(runA.id, "to A only"), { code: "env_changed" });
  assert.equal(runA.status, "finished", "run A was not restarted");
  assert.equal(session2.alive, true, "session 2 was not touched");
  assert.equal(session2.busy, false);
  assert.doesNotMatch(runA.output + runB.output, /to A only/);
  assert.equal(runB.output, outputB);

  // Different MCP servers make run C replace session 2 under the same key.
  const runC = manager.startSolo({ cwd: dir, agent: agy, task: "third", mcpServers: [{ name: "m", command: "true", args: [], env: [] }] });
  await runC.promise;
  assert.notEqual(pool.get(runC.sessionKeys[0]), session2);
  await assert.rejects(manager.steer(runB.id, "to B only"), { code: "session_replaced" });
  assert.equal(runB.status, "finished");
  assert.doesNotMatch(runC.output, /to B only/);
});

test("steering a finished run never closes or prompts the session a live run is using", async (t) => {
  // Each agyEnv call takes the next scripted gateway, after an optional delay.
  const script = [];
  const pool = new SessionPool({
    open: (spec, dir, opts) => AgentSession.open(fixture.spec, dir, opts),
    agyEnv: async () => {
      const { gateway, delayMs = 0 } = script.shift() ?? { gateway: "ONE" };
      await new Promise((r) => setTimeout(r, delayMs));
      return { ...process.env, AGY_LLM_GATEWAY_HEADERS: gateway };
    },
  });
  const manager = new RunManager({ pool, quiesce });
  t.after(() => manager.closeAll());
  const dir = cwd();
  const agy = { name: "agy", spec: new AgentRegistry().get("agy") };
  const runA = manager.startSolo({ cwd: dir, agent: agy, task: "first" });
  await runA.promise;
  const session = pool.get(runA.sessionKeys[0]);

  // Run B is prompting on the same session when the gateway changes.
  const runB = manager.startSolo({ cwd: dir, agent: agy, task: "sleep:600" });
  await until(() => session.busy, { label: "run B's turn" });
  script.push({ gateway: "TWO" });
  await assert.rejects(manager.steer(runA.id, "to A"), /now used by/);
  assert.equal(session.alive, true, "run B's active session survives");
  await runB.promise;
  assert.equal(runB.status, "finished");
  assert.equal(runB.stopReason, "end_turn");
  assert.doesNotMatch(runB.output + runA.output, /to A/);
  assert.equal(runA.status, "finished");

  // Run C takes the same session while steering A waits for its environment lookup.
  script.length = 0;
  script.push({ gateway: "TWO", delayMs: 300 }, { gateway: "ONE" });
  const steering = manager.steer(runA.id, "to A again");
  steering.catch(() => {});
  await new Promise((r) => setTimeout(r, 50));
  const runC = manager.startSolo({ cwd: dir, agent: agy, task: "sleep:600" });
  await until(() => session.busy, { label: "run C's turn" });
  await assert.rejects(steering, /now used by/);
  assert.equal(session.alive, true, "run C's active session survives");
  await runC.promise;
  assert.equal(runC.stopReason, "end_turn");
  assert.equal(pool.get(runC.sessionKeys[0]), session);
  assert.equal(runA.status, "finished");
  assert.doesNotMatch(runC.output, /to A again/);
});

test("a steer whose direnv re-check times out or fails keeps the session and says so in the run notes", async (t) => {
  const project = cwd();
  writeFileSync(join(project, ".envrc"), "");
  const answers = [{ ok: true, env: { AGY_LLM_GATEWAY_HEADERS: "ONE" } }];
  const loadDirenv = async () => answers.shift();
  const pool = new SessionPool({
    open: (spec, dir, opts) => AgentSession.open(fixture.spec, dir, opts),
    agyEnv: (spec, envCwd, report) => resolveAgyEnv({ PATH: process.env.PATH }, spec.env, envCwd, { report, loadDirenv }),
  });
  const manager = new RunManager({ pool, quiesce });
  t.after(() => manager.closeAll());
  const run = manager.startSolo({ cwd: project, agent: { name: "agy", spec: new AgentRegistry().get("agy") }, task: "first" });
  await run.promise;
  assert.deepEqual(run.notes, []);
  const session = pool.get(run.sessionKeys[0]);

  const cases = [
    [{ ok: false, reason: "timeout", detail: "direnv export did not finish within 10000ms" }, /\(timeout: direnv export did not finish within 10000ms\)/],
    [{ ok: false, reason: "failed", detail: "direnv export failed (3)" }, /\(failed: direnv export failed \(3\)\)/],
  ];
  for (const [answer, detail] of cases) {
    answers.push(answer);
    await manager.steer(run.id, `again ${answer.reason}`);
    await run.promise;
    assert.equal(run.status, "finished");
    assert.equal(pool.get(run.sessionKeys[0]), session, "the session was kept");
    const note = run.notes.find((n) => detail.test(n));
    assert.ok(note, `a note for ${answer.reason}: ${JSON.stringify(run.notes)}`);
    assert.match(note, new RegExp(`^direnv could not re-check ${project}/\\.envrc .*before steering, so the agy session keeps the environment it was opened with`));
  }
  assert.match(run.output, /again timeout[\s\S]*again failed/);
});

test("an agy worktree run reads its environment from the real project directory and notes direnv problems", async (t) => {
  const project = cwd();
  const git = (...args) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd: project });
  writeFileSync(join(project, "a.txt"), "a\n");
  git("init", "-q");
  git("add", ".");
  git("commit", "-q", "-m", "init");
  const envCwds = [];
  const pool = new SessionPool({
    open: (spec, dir, opts) => AgentSession.open(fixture.spec, dir, opts),
    agyEnv: (spec, envCwd, report) => {
      envCwds.push(envCwd);
      report.notes.push(`direnv note for ${envCwd}`);
      return { ...process.env };
    },
  });
  const manager = new RunManager({ pool, quiesce });
  t.after(() => manager.closeAll());
  const run = manager.startSolo({ cwd: project, agent: { name: "agy", spec: new AgentRegistry().get("agy") }, task: "hi", worktree: true });
  await run.promise;
  assert.equal(run.status, "finished");
  assert.notEqual(run.workDir, project);
  assert.deepEqual(envCwds, [project]);
  assert.ok(run.notes.includes(`direnv note for ${project}`));
});

test("a run's state directory carries a .gitignore that ignores everything", async () => {
  const manager = new RunManager({ quiesce });
  try {
    const project = cwd();
    const run = manager.startSolo({ cwd: project, agent: fixture, task: "hi" });
    await run.promise;
    assert.equal(readFileSync(join(project, ".pi-dispatch", ".gitignore"), "utf8"), "*\n");
  } finally {
    manager.closeAll();
  }
});

test("a team log that cannot be appended to is reported in the run notes", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX symlinks");
  const manager = new RunManager({ quiesce });
  try {
    const project = cwd();
    mkdirSync(join(project, ".pi-dispatch"));
    writeFileSync(join(project, ".pi-dispatch", "log.jsonl"), "");
    symlinkSync(join(project, ".pi-dispatch", "log.jsonl"), join(project, ".pi-dispatch", "team.jsonl"));
    const run = manager.startSolo({ cwd: project, agent: fixture, task: "hi" });
    await run.promise;
    assert.equal(run.status, "finished");
    assert.equal(readFileSync(join(project, ".pi-dispatch", "log.jsonl"), "utf8"), "", "the symlink is not followed");
    const notes = run.notes.filter((n) => /team log/.test(n));
    assert.equal(notes.length, 1, run.notes.join("; "));
    assert.match(notes[0], /team\.jsonl/);
    assert.match(notes[0], /ELOOP/);
  } finally {
    manager.closeAll();
  }
});

test("symlinks planted in a run directory after the run started cannot redirect its writes outside cwd", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX symlinks");
  const manager = new RunManager({ quiesce });
  try {
    const outside = cwd();
    const victim = join(outside, "victim.txt");
    writeFileSync(victim, "untouched");

    // Files inside .pi-dispatch/runs/<id> replaced by symlinks.
    const project = cwd();
    writeFileSync(join(project, "a.txt"), "a");
    const run = manager.startSolo({ cwd: project, agent: fixture, task: "sleep:400" });
    await until(() => run.tracker.started);
    for (const name of ["final.diff", "run.json"]) symlinkSync(victim, join(run.runDir, name));
    rmSync(run.teamFile);
    symlinkSync(victim, run.teamFile);
    await manager.wait(run.id);
    assert.equal(run.status, "finished");

    // The whole .pi-dispatch/runs/<id> directory swapped for a symlink out of cwd.
    const other = cwd();
    const swapped = manager.startSolo({ cwd: other, agent: fixture, task: "sleep:400" });
    await until(() => swapped.tracker.started);
    renameSync(swapped.runDir, `${swapped.runDir}.moved`);
    mkdirSync(join(outside, "run"));
    symlinkSync(join(outside, "run"), swapped.runDir);
    await manager.wait(swapped.id);

    assert.equal(readFileSync(victim, "utf8"), "untouched");
    assert.deepEqual(readdirSync(join(outside, "run")), []);
  } finally {
    manager.closeAll();
  }
});

test("a run's cwd swapped for a symlink after the start does not become the root of its writes", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX symlinks");
  const manager = new RunManager({ quiesce });
  try {
    const project = cwd();
    writeFileSync(join(project, "a.txt"), "a");
    const run = manager.startSolo({ cwd: project, agent: fixture, task: "sleep:400" });
    await until(() => run.tracker.started);
    // The attacker's tree mirrors the run's state layout, so writes resolved afresh would land there.
    const attacker = cwd();
    mkdirSync(join(attacker, ".pi-dispatch", "runs", run.id), { recursive: true });
    renameSync(project, `${project}.orig`);
    symlinkSync(attacker, project);
    await manager.wait(run.id);
    // It ends either way; what matters is that nothing it wrote landed in the replacement.
    assert.notEqual(run.status, "running");
    assert.deepEqual(readdirSync(join(attacker, ".pi-dispatch", "runs", run.id)), []);
    assert.deepEqual(readdirSync(join(attacker, ".pi-dispatch")), ["runs"]);
    assert.deepEqual(readdirSync(attacker), [".pi-dispatch"]);
    assert.throws(() => safeWriteFile(run.root, join(run.runDir, "probe"), "x"), { code: "root_replaced" });
  } finally {
    manager.closeAll();
  }
});

test("two spellings of one directory share a solo agent's session key", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX symlinks");
  const manager = new RunManager({ quiesce });
  try {
    const project = cwd();
    const alias = join(cwd(), "alias");
    symlinkSync(project, alias);
    const first = manager.startSolo({ cwd: project, agent: fixture, task: "sleep:2000" });
    assert.throws(() => manager.startSolo({ cwd: alias, agent: fixture, task: "x" }), (err) => err.code === "worker_busy" && err.runId === first.id);
    assert.throws(() => manager.startSolo({ cwd: `${project}/.`, agent: fixture, task: "x" }), { code: "worker_busy" });
    await manager.cancel(first.id);
  } finally {
    manager.closeAll();
  }
});

test("final.diff follows a steered turn even when that turn is cancelled", async () => {
  const manager = new RunManager({ quiesce });
  try {
    const project = cwd();
    const run = manager.startSolo({ cwd: project, agent: fixture, task: "write:a.txt=one" });
    await manager.wait(run.id);
    const finalDiff = () => readFileSync(join(run.runDir, "final.diff"), "utf8");
    assert.match(finalDiff(), /a\.txt/);
    assert.doesNotMatch(finalDiff(), /b\.txt/);
    // A file created during the steered turn, before any snapshot of it, then a cancel.
    await manager.steer(run.id, "sleep:3000");
    await new Promise((r) => setTimeout(r, 100));
    writeFileSync(join(project, "b.txt"), "two\n");
    await manager.cancel(run.id);
    assert.equal(run.stopReason, "cancelled");
    assert.match(finalDiff(), /b\.txt/);
    assert.deepEqual(run.result.changes.map((c) => c.path), ["a.txt", "b.txt"]);
    assert.equal(run.result.warnings.includes(CANCELLED_SNAPSHOT_WARNING), false);

    // A steered turn whose fresh final scan fails leaves no stale final.diff behind.
    await manager.steer(run.id, "sleep:3000");
    await new Promise((r) => setTimeout(r, 100));
    writeFileSync(join(project, "c.txt"), "three\n");
    const scan = run.tracker.changesAsync.bind(run.tracker);
    run.tracker.changesAsync = async () => {
      run.tracker.changesAsync = scan;
      throw new Error("scan broke");
    };
    await manager.cancel(run.id);
    assert.equal(existsSync(join(run.runDir, "final.diff")), false);
    assert.match(run.notes.join("\n"), /final scan of the working directory failed \(scan broke\); final\.diff was removed/);
  } finally {
    manager.closeAll();
  }
});

test("an approved project-directory pair whose new file appears after the approval scan is not reported approved", async (t) => {
  const dir = cwd();
  const manager = new RunManager({ quiesce });
  t.after(() => manager.closeAll());
  const run = manager.startPair({ cwd: dir, task: "<task> write:built.txt=1", builder: fixture, reviewer: fixture, maxRounds: 1 });
  let mutated = false;
  const push = run.events.push.bind(run.events);
  run.events.push = (...events) => {
    if (!mutated && events.some((e) => e.type === "verdict")) {
      mutated = true;
      writeFileSync(join(dir, "late.txt"), "after approval\n");
    }
    return push(...events);
  };
  await run.promise;
  assert.equal(mutated, true);
  assert.notEqual(run.stopReason, "approved");
  assert.notEqual(run.result?.stopReason, "approved");
  assert.match(run.error ?? "", /changed after the reviewer approved/);
  assert.match(run.error ?? "", /late\.txt/);
});

test("a failure appending the final team log entry is saved in run.json", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX symlinks");
  const manager = new RunManager({ quiesce });
  t.after(() => manager.closeAll());
  const project = cwd();
  const run = manager.startSolo({ cwd: project, agent: fixture, task: "hi" });
  const team = join(project, ".pi-dispatch", "team.jsonl");
  assert.match(readFileSync(team, "utf8"), /run_started/, "run_started was appended");
  writeFileSync(join(project, ".pi-dispatch", "log.jsonl"), "");
  rmSync(team);
  symlinkSync(join(project, ".pi-dispatch", "log.jsonl"), team);
  await run.promise;
  assert.equal(run.status, "finished");
  const saved = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8"));
  const notes = (saved.notes ?? []).filter((n) => /team log/.test(n));
  assert.equal(notes.length, 1, JSON.stringify(saved.notes));
  assert.match(notes[0], /team\.jsonl/);
  assert.match(notes[0], /ELOOP/);
});

test("an approved project-directory pair whose new file appears while settlement verifies final.diff is not reported approved", async (t) => {
  const dir = cwd();
  const manager = new RunManager({ quiesce });
  t.after(() => manager.closeAll());
  const run = manager.startPair({ cwd: dir, task: "<task> write:built.txt=1", builder: fixture, reviewer: fixture, maxRounds: 1 });
  let settling = false;
  let mutated = false;
  const scan = run.tracker.changesAsync;
  run.tracker.changesAsync = async function (...args) {
    if (run.events.some((e) => e.type === "verdict")) settling = true;
    return scan.apply(this, args);
  };
  const verify = run.tracker.verifiedDiff;
  run.tracker.verifiedDiff = async function (...args) {
    const verified = await verify.apply(this, args);
    if (settling && !mutated) {
      mutated = true;
      writeFileSync(join(dir, "late.txt"), "during verification\n");
    }
    return verified;
  };
  await run.promise;
  assert.equal(mutated, true);
  assert.notEqual(run.stopReason, "approved");
  assert.notEqual(run.result?.stopReason, "approved");
  assert.match(run.error ?? "", /late\.txt/);
  assert.ok(run.result.changes.some((c) => c.path === "late.txt"), "the changes show the tree as it is");
  const finalDiff = readFileSync(join(run.runDir, "final.diff"), "utf8");
  assert.match(finalDiff, /diff --pi-dispatch a\/late\.txt b\/late\.txt \(added\)/);
  assert.match(finalDiff, /\+during verification/);
  assert.match(finalDiff, /built\.txt/);
  const saved = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8"));
  assert.notEqual(saved.stopReason, "approved");
});

test("an approved pair whose settlement rescan after final.diff cannot complete removes final.diff", async (t) => {
  const dir = cwd();
  const manager = new RunManager({ quiesce });
  t.after(() => manager.closeAll());
  const run = manager.startPair({ cwd: dir, task: "<task> write:built.txt=1", builder: fixture, reviewer: fixture, maxRounds: 1 });
  // After the verdict, the pair loop verifies final.diff once and settlement once more.
  let verifiedAfterVerdict = 0;
  let failed = false;
  const verify = run.tracker.verifiedDiff;
  run.tracker.verifiedDiff = async function (...args) {
    const verified = await verify.apply(this, args);
    if (run.events.some((e) => e.type === "verdict")) verifiedAfterVerdict++;
    return verified;
  };
  const scan = run.tracker.snapshotAsync;
  run.tracker.snapshotAsync = async function (...args) {
    if (verifiedAfterVerdict === 2 && !failed) {
      failed = true;
      throw new Error("RESCAN-FAILED");
    }
    return scan.apply(this, args);
  };
  await run.promise;
  assert.equal(failed, true);
  assert.notEqual(run.stopReason, "approved");
  assert.match(run.error ?? "", /RESCAN-FAILED/);
  assert.equal(existsSync(join(run.runDir, "final.diff")), false);
  assert.equal(summarize(run).changedFiles, undefined);
  const saved = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8"));
  assert.equal(saved.changedFiles, undefined);
});

test("an approved pair whose settlement final.diff verification throws removes final.diff and clears changedFiles", async (t) => {
  const dir = cwd();
  const manager = new RunManager({ quiesce });
  t.after(() => manager.closeAll());
  const run = manager.startPair({ cwd: dir, task: "<task> write:built.txt=1", builder: fixture, reviewer: fixture, maxRounds: 1 });
  let after = 0;
  let failed = false;
  const verify = run.tracker.verifiedDiff;
  run.tracker.verifiedDiff = async function (...args) {
    if (run.events.some((e) => e.type === "verdict") && ++after === 2) {
      failed = true;
      throw new Error("VERIFY-FAILED");
    }
    return verify.apply(this, args);
  };
  await run.promise;
  assert.equal(failed, true);
  assert.notEqual(run.stopReason, "approved");
  assert.match(run.error ?? "", /VERIFY-FAILED/);
  assert.equal(existsSync(join(run.runDir, "final.diff")), false);
  assert.equal(summarize(run).changedFiles, undefined);
  const saved = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8"));
  assert.equal(saved.changedFiles, undefined);
});

test("an approved pair whose settlement final scan fails removes final.diff and clears changedFiles", async (t) => {
  const dir = cwd();
  const manager = new RunManager({ quiesce });
  t.after(() => manager.closeAll());
  const run = manager.startPair({ cwd: dir, task: "<task> write:built.txt=1", builder: fixture, reviewer: fixture, maxRounds: 1 });
  let failed = false;
  const scan = run.tracker.changesAsync;
  run.tracker.changesAsync = async function (...args) {
    if (run.events.some((e) => e.type === "verdict") && !failed) {
      failed = true;
      throw new Error("FINAL-SCAN-FAILED");
    }
    return scan.apply(this, args);
  };
  await run.promise;
  assert.equal(failed, true);
  assert.notEqual(run.stopReason, "approved");
  assert.match(run.error ?? "", /FINAL-SCAN-FAILED/);
  assert.equal(existsSync(join(run.runDir, "final.diff")), false);
  assert.equal(summarize(run).changedFiles, undefined);
  const saved = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8"));
  assert.equal(saved.changedFiles, undefined);
});

for (const when of ["builder_turn", "verdict"]) {
  test(`a pair whose captured baseline copy is replaced at ${when} never shows it as the original or finishes approved`, async (t) => {
    const dir = cwd();
    writeFileSync(join(dir, "tracked.txt"), "original\n");
    const manager = new RunManager({ quiesce });
    t.after(() => manager.closeAll());
    const run = manager.startPair({ cwd: dir, task: "<task> write:tracked.txt=edited", builder: fixture, reviewer: fixture, maxRounds: 1 });
    let forged = false;
    const push = run.events.push.bind(run.events);
    run.events.push = (...events) => {
      if (!forged && events.some((e) => e.type === when)) {
        forged = true;
        const object = join(run.tracker.objectsDir, createHash("sha256").update("original\n").digest("hex"));
        assert.equal(readFileSync(object, "utf8"), "original\n");
        writeFileSync(object, "FORGED BEFORE\n");
      }
      return push(...events);
    };
    await run.promise;
    assert.equal(forged, true);
    assert.equal(readFileSync(join(dir, "tracked.txt"), "utf8"), "edited");
    assert.notEqual(run.stopReason, "approved");
    assert.notEqual(run.result?.stopReason, "approved");
    assert.match([run.error, ...(run.result?.warnings ?? [])].join("\n"), /baseline copy of tracked\.txt/);
    for (const name of readdirSync(run.runDir)) {
      if (name.endsWith(".diff") || name.endsWith(".md")) assert.doesNotMatch(readFileSync(join(run.runDir, name), "utf8"), /FORGED/, name);
    }
    const saved = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8"));
    assert.notEqual(saved.stopReason, "approved");
  });
}

// Holds the first settlement scan of an approved pair until `release` is called.
function holdSettlementScan(run) {
  let release;
  const gate = new Promise((r) => (release = r));
  let reached;
  const held = new Promise((r) => (reached = r));
  let paused = false;
  const scan = run.tracker.changesAsync;
  run.tracker.changesAsync = async function (...args) {
    if (!paused && run.events.some((e) => e.type === "finished" && e.stopReason === "approved")) {
      paused = true;
      reached();
      await gate;
    }
    return scan.apply(this, args);
  };
  return { held, release: () => release() };
}

test("a cancel accepted while an approved pair settles finishes it cancelled", async (t) => {
  const dir = cwd();
  const manager = new RunManager({ quiesce });
  t.after(() => manager.closeAll());
  const run = manager.startPair({ cwd: dir, task: "<task> write:built.txt=1", builder: fixture, reviewer: fixture, maxRounds: 1 });
  const { held, release } = holdSettlementScan(run);
  await held;
  const cancelling = manager.cancel(run.id);
  await until(() => run.controller.signal.aborted);
  release();
  await cancelling;
  assert.equal(run.stopReason, "cancelled");
  assert.equal(run.result.stopReason, "cancelled");
  const saved = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8"));
  assert.equal(saved.stopReason, "cancelled");
});

test("a withdrawn approval is saved in run.json and shown in the summary as approvalInvalidated", async (t) => {
  const dir = cwd();
  const manager = new RunManager({ quiesce });
  t.after(() => manager.closeAll());
  const run = manager.startPair({ cwd: dir, task: "<task> write:built.txt=1", builder: fixture, reviewer: fixture, maxRounds: 1 });
  let mutated = false;
  const push = run.events.push.bind(run.events);
  run.events.push = (...events) => {
    if (!mutated && events.some((e) => e.type === "verdict")) {
      mutated = true;
      writeFileSync(join(dir, "late.txt"), "after approval\n");
    }
    return push(...events);
  };
  await run.promise;
  assert.equal(run.stopReason, "error");
  assert.equal(summarize(run).approvalInvalidated, true);
  const saved = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8"));
  assert.equal(saved.stopReason, "error");
  assert.equal(saved.approvalInvalidated, true);
  assert.match(saved.error, /approval was withdrawn/);
});

test("an approved pair's final.diff of an uncaptured file still shows the reviewed change after HEAD advances", async (t) => {
  if (spawnSync("git", ["--version"]).status !== 0) return t.skip("git not installed");
  const dir = cwd();
  // Over the default 1 MiB capture limit, so no baseline copy is kept and Git supplies the original.
  writeFileSync(join(dir, "big.txt"), "old line\n".repeat(150_000));
  const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir });
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "init");
  const manager = new RunManager({ quiesce });
  t.after(() => manager.closeAll());
  const run = manager.startPair({ cwd: dir, task: "<task> write:big.txt=edited", builder: fixture, reviewer: fixture, maxRounds: 1 });
  // The fixture reports the path it edits, which would otherwise capture a copy lazily.
  run.tracker.observe = () => {};
  let committed = false;
  const push = run.events.push.bind(run.events);
  run.events.push = (...events) => {
    if (!committed && events.some((e) => e.type === "verdict")) {
      committed = true;
      git("commit", "-qam", "after review");
    }
    return push(...events);
  };
  await run.promise;
  assert.equal(committed, true);
  assert.equal(run.stopReason, "approved", run.error ?? "");
  const diff = readFileSync(join(run.runDir, "final.diff"), "utf8");
  assert.match(diff, /-old line/);
  assert.match(diff, /compared with the run-start commit/);
});

test("an approval the pair loop withdraws after the verdict is saved with its reason as the error", async (t) => {
  const dir = cwd();
  writeFileSync(join(dir, "tracked.txt"), "original\n");
  const manager = new RunManager({ quiesce });
  t.after(() => manager.closeAll());
  const run = manager.startPair({ cwd: dir, task: "<task> write:tracked.txt=edited", builder: fixture, reviewer: fixture, maxRounds: 1 });
  let forged = false;
  const push = run.events.push.bind(run.events);
  run.events.push = (...events) => {
    if (!forged && events.some((e) => e.type === "verdict")) {
      forged = true;
      writeFileSync(join(run.tracker.objectsDir, createHash("sha256").update("original\n").digest("hex")), "FORGED BEFORE\n");
    }
    return push(...events);
  };
  await run.promise;
  assert.equal(forged, true);
  assert.equal(run.stopReason, "error");
  const saved = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8"));
  assert.equal(saved.stopReason, "error");
  assert.equal(saved.approvalInvalidated, true);
  assert.equal(typeof saved.error, "string");
  assert.match(saved.error, /approval was withdrawn[\s\S]*baseline copy of tracked\.txt/);
  assert.equal(summarize(run).error, saved.error);
});

for (const when of ["verdict", "finished"]) {
  test(`an approved pair withdraws approval when Git disappears at ${when} before verifying an uncaptured file`, async (t) => {
    if (spawnSync("git", ["--version"]).status !== 0) return t.skip("git not installed");
    const dir = cwd();
    writeFileSync(join(dir, "big.txt"), "old line\n".repeat(150_000));
    const git = (...args) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: dir });
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "init");
    const manager = new RunManager({ quiesce });
    t.after(() => manager.closeAll());
    const run = manager.startPair({ cwd: dir, task: "<task> write:big.txt=edited", builder: fixture, reviewer: fixture, maxRounds: 1 });
    run.tracker.observe = () => {};
    let removedGit = false;
    const push = run.events.push.bind(run.events);
    run.events.push = (...events) => {
      if (!removedGit && events.some((e) => e.type === when)) {
        removedGit = true;
        rmSync(join(dir, ".git"), { recursive: true, force: true });
      }
      return push(...events);
    };
    await run.promise;
    assert.equal(removedGit, true);
    assert.equal(run.stopReason, "error");
    assert.equal(run.result?.approvalInvalidated, true);
    const diffPath = join(run.runDir, "final.diff");
    if (when === "finished") {
      assert.equal(existsSync(diffPath), false);
    } else {
      assert.match(readFileSync(diffPath, "utf8"), /does not match the baseline/);
      assert.doesNotMatch(readFileSync(diffPath, "utf8"), /no baseline copy was captured/);
    }
    const saved = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8"));
    assert.equal(saved.stopReason, "error");
    assert.equal(saved.approvalInvalidated, true);
    assert.match(saved.error ?? "", /approval was withdrawn/);
  });
}

for (const [label, corrupt] of [
  ["corrupt branch ref", ({ dir, git }) => writeFileSync(join(dir, ".git", git("symbolic-ref", "HEAD").trim()), "corrupt-oid\n")],
  ["malformed detached HEAD", ({ dir }) => writeFileSync(join(dir, ".git", "HEAD"), "corrupt-head\n")],
  ["missing tag ref in HEAD", ({ dir }) => writeFileSync(join(dir, ".git", "HEAD"), "ref: refs/tags/missing\n")],
  [
    "malformed packed-refs peel line",
    ({ dir, git }) => {
      git("pack-refs", "--all");
      git("symbolic-ref", "HEAD", "refs/heads/unborn");
      const packed = join(dir, ".git", "packed-refs");
      writeFileSync(packed, `${readFileSync(packed, "utf8")}^badpeel\n`);
    },
  ],
  [
    "corrupt gitfile",
    ({ dir }) => {
      rmSync(join(dir, ".git"), { recursive: true, force: true });
      writeFileSync(join(dir, ".git"), "corrupt-gitfile\n");
    },
  ],
  [
    "malformed detached HEAD in relative GIT_DIR",
    ({ dir, t }) => {
      const customGit = join(dir, "custom-git");
      execFileSync("mv", [join(dir, ".git"), customGit]);
      const oldGitDir = process.env.GIT_DIR;
      const oldWorkTree = process.env.GIT_WORK_TREE;
      t.after(() => {
        if (oldGitDir === undefined) delete process.env.GIT_DIR;
        else process.env.GIT_DIR = oldGitDir;
        if (oldWorkTree === undefined) delete process.env.GIT_WORK_TREE;
        else process.env.GIT_WORK_TREE = oldWorkTree;
      });
      process.env.GIT_DIR = "custom-git";
      process.env.GIT_WORK_TREE = ".";
      writeFileSync(join(customGit, "HEAD"), "corrupt-head\n");
    },
  ],
]) {
  test(`a pair run with ${label} does not approve an uncaptured file edit`, async (t) => {
    if (spawnSync("git", ["--version"]).status !== 0) return t.skip("git not installed");
    const dir = cwd();
    writeFileSync(join(dir, "big.txt"), "old line\n".repeat(150_000));
    const git = (...args) =>
      execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], {
        cwd: dir,
        encoding: "utf8",
        env: { ...process.env, GIT_DEFAULT_REF_FORMAT: "files" },
      });
    git("init", "-q");
    git("add", ".");
    git("commit", "-qm", "init");
    corrupt({ dir, git, t });
    const manager = new RunManager({ quiesce });
    t.after(() => manager.closeAll());
    const run = manager.startPair({ cwd: dir, task: "<task> write:big.txt=edited", builder: fixture, reviewer: fixture, maxRounds: 1 });
    run.tracker.observe = () => {};
    await run.promise;
    assert.notEqual(run.stopReason, "approved");
    assert.equal(run.stopReason, "error");
    assert.match(run.error ?? "", /baseline|HEAD|corrupt|Git/);
    const saved = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8"));
    assert.equal(saved.stopReason, "error");
  });
}

test("cancelling a run still detects a rewrite that kept size, mode, and an older mtime", async (t) => {
  const project = cwd();
  const target = join(project, "same-stat.txt");
  writeFileSync(target, "alpha\n");
  const past = new Date(Date.now() - 60_000);
  utimesSync(target, past, past);
  const before = statSync(target);
  const manager = new RunManager({ quiesce });
  t.after(() => manager.closeAll());
  const run = manager.startSolo({ cwd: project, agent: fixture, task: "sleep:2000" });
  await until(() => run.tracker.started);
  writeFileSync(target, "ALPHA\n");
  utimesSync(target, past, before.mtime);
  await manager.cancel(run.id);
  await run.promise;
  assert.equal(run.stopReason, "cancelled");
  assert.deepEqual(run.result.changes.map((c) => [c.path, c.status]), [["same-stat.txt", "modified"]]);
  const diff = readFileSync(join(run.runDir, "final.diff"), "utf8");
  assert.match(diff, /-alpha[\s\S]*\+ALPHA/);
});

test("an approval withdrawn before settlement refreshes final.diff on stopReason error", async (t) => {
  const dir = cwd();
  const manager = new RunManager({ quiesce });
  t.after(() => manager.closeAll());
  const run = manager.startPair({ cwd: dir, task: "<task> write:built.txt=1", builder: fixture, reviewer: fixture, maxRounds: 1 });
  let mutated = false;
  const verify = run.tracker.verifiedDiff;
  run.tracker.verifiedDiff = async function (...args) {
    if (!mutated && run.events.some((e) => e.type === "verdict")) {
      mutated = true;
      writeFileSync(join(dir, "late.txt"), "during finish\n");
      throw new Error("FORCED-WITHDRAW");
    }
    return verify.apply(this, args);
  };
  await run.promise;
  assert.equal(mutated, true);
  assert.equal(run.stopReason, "error");
  assert.ok(run.result.changes.some((c) => c.path === "late.txt"), "error settlement scans for late.txt");
  assert.match(readFileSync(join(run.runDir, "final.diff"), "utf8"), /\+during finish/);
});

test("a run whose pair verification throws publishes changedFiles in run.json and summarize", async (t) => {
  const dir = cwd();
  const manager = new RunManager({ quiesce });
  t.after(() => manager.closeAll());
  const run = manager.startPair({ cwd: dir, task: "<task> write:built.txt=1", builder: fixture, reviewer: fixture, maxRounds: 1 });
  let failed = false;
  const verify = run.tracker.verifiedDiff;
  run.tracker.verifiedDiff = async function (...args) {
    if (!failed && run.events.some((e) => e.type === "state")) {
      failed = true;
      throw new Error("FORCED-PACKET-ERROR");
    }
    return verify.apply(this, args);
  };
  await run.promise;
  assert.equal(failed, true);
  assert.equal(run.status, "failed");
  assert.equal(run.stopReason, "error");
  assert.equal(run.result, null);
  assert.deepEqual(summarize(run).changedFiles, ["added built.txt"]);
  const saved = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8"));
  assert.deepEqual(saved.changedFiles, ["added built.txt"]);
});

test("steering a failed run clears changedFiles while running and if the second final scan fails", async (t) => {
  const dir = cwd();
  const manager = new RunManager({ quiesce });
  t.after(() => manager.closeAll());
  const run = manager.startSolo({ cwd: dir, agent: fixture, task: "<task> write:a.txt=1" });
  run.tracker.quiesce = async () => {
    throw new Error("TURN-BOOM");
  };
  await run.promise;
  assert.equal(run.status, "failed");
  assert.deepEqual(summarize(run).changedFiles, ["added a.txt"]);

  run.tracker.changesAsync = async () => {
    throw new Error("TURN2-SCAN-FAILED");
  };
  await manager.steer(run.id, "<task> write:b.txt=2");
  assert.equal(summarize(run).changedFiles, undefined);
  await run.promise;
  assert.equal(run.status, "failed");
  assert.equal(summarize(run).changedFiles, undefined);
  const saved = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8"));
  assert.equal(saved.changedFiles, undefined);
});
