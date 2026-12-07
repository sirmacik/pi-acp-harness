import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ChangeTracker, snapshot, snapshotAsync } from "../src/core/change-tracker.js";
import { RunManager } from "../src/core/run-manager.js";
import { SessionPool } from "../src/core/session-pool.js";

function project(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-async-snapshot-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("asynchronous snapshots preserve the synchronous tracking rules", async (t) => {
  const dir = project(t);
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "node_modules"));
  mkdirSync(join(dir, ".pi-dispatch"));
  writeFileSync(join(dir, "src", "a.js"), "one\n");
  writeFileSync(join(dir, "node_modules", "ignored.js"), "ignored");
  writeFileSync(join(dir, "debug.log"), "ignored");
  writeFileSync(join(dir, ".pi-dispatch", "config.json"), "{}");
  writeFileSync(join(dir, ".pi-dispatch", "team.jsonl"), "ignored");
  if (process.platform !== "win32") {
    chmodSync(join(dir, "src", "a.js"), 0o755);
    symlinkSync("src/a.js", join(dir, "link"));
  }
  const before = snapshot(dir);
  assert.deepEqual(await snapshotAsync(dir), before);
  assert.deepEqual(await snapshotAsync(dir, { previous: before }), before);
});

test("a pending snapshot yields to the event loop and can be cancelled", async (t) => {
  const dir = project(t);
  for (let i = 0; i < 300; i++) writeFileSync(join(dir, `${i}.txt`), "data".repeat(1024));
  const controller = new AbortController();
  const started = Date.now();
  const pending = snapshotAsync(dir, { signal: controller.signal });
  const rejected = assert.rejects(pending, { name: "AbortError" });
  await new Promise((resolve) => setImmediate(resolve));
  controller.abort();
  await rejected;
  assert.ok(Date.now() - started < 2000);
});

test("snapshots reject a pre-aborted signal and enforce a scan deadline", async (t) => {
  const dir = project(t);
  for (let i = 0; i < 100; i++) writeFileSync(join(dir, `${i}.txt`), "data");
  await assert.rejects(snapshotAsync(dir, { signal: AbortSignal.abort() }), { name: "AbortError" });
  await assert.rejects(snapshotAsync(dir, { timeoutMs: 1 }), { code: "snapshot_timeout" });
});

test("asynchronous baselines still capture diffs and later changes", async (t) => {
  const dir = project(t);
  writeFileSync(join(dir, "edit.txt"), "before\n");
  const tracker = new ChangeTracker({ cwd: dir, runDir: join(dir, ".pi-dispatch", "runs", "r1") });
  await tracker.beginAsync();
  assert.equal(tracker.started, true);
  assert.ok(existsSync(join(tracker.baselineDir, "manifest.json")));
  writeFileSync(join(dir, "edit.txt"), "after\n");
  const changes = await tracker.changesAsync();
  assert.deepEqual(changes.map((c) => `${c.status} ${c.path}`), ["modified edit.txt"]);
  const diff = tracker.diff({ changes });
  assert.match(diff, /-before/);
  assert.match(diff, /\+after/);
  assert.deepEqual(tracker.changesCached(), changes);
  const quiet = await tracker.quiesce({ intervalMs: 1, maxMs: 1000 });
  assert.equal(quiet.stable, true);
  const manifest = JSON.parse(readFileSync(join(tracker.baselineDir, "manifest.json"), "utf8"));
  assert.equal(manifest.files["edit.txt"].captured, true);
});

test("cancellation during baseline preparation does not start the tracker", async (t) => {
  const dir = project(t);
  const tracker = new ChangeTracker({ cwd: dir, runDir: join(dir, ".pi-dispatch", "runs", "r1") });
  const controller = new AbortController();
  const pending = tracker.beginAsync({ signal: controller.signal });
  const rejected = assert.rejects(pending, { name: "AbortError" });
  controller.abort();
  await rejected;
  assert.equal(tracker.started, false);
  assert.deepEqual(tracker.changesCached(), []);
});

test("a run can be cancelled during its baseline scan before the worker receives a prompt", async (t) => {
  const dir = project(t);
  let prompts = 0, entered;
  const baselineStarted = new Promise((resolve) => { entered = resolve; });
  const session = {
    alive: true, sessionId: "fake-session", close() {},
    async prompt() { prompts++; return { stopReason: "end_turn", text: "" }; },
  };
  const manager = new RunManager({ pool: new SessionPool({ open: async () => session }) });
  try {
    const run = manager.startSolo({ cwd: dir, agent: { name: "fake", spec: { command: "unused" } }, task: "x" });
    const begin = run.tracker.beginAsync.bind(run.tracker);
    run.tracker.beginAsync = (options) => { entered(); return begin(options); };
    await baselineStarted;
    const started = Date.now();
    await manager.cancel(run.id);
    assert.ok(Date.now() - started < 2000);
    assert.equal(run.stopReason, "cancelled");
    assert.equal(prompts, 0);
    assert.equal(run.tracker.started, false);
  } finally {
    manager.closeAll();
  }
});

test("the baseline deadline includes preparation and leaves no published initial state", async (t) => {
  const dir = project(t);
  for (let i = 0; i < 100; i++) writeFileSync(join(dir, `${i}.txt`), "data");
  const tracker = new ChangeTracker({ cwd: dir, runDir: join(dir, ".pi-dispatch", "runs", "r1") });
  await assert.rejects(tracker.beginAsync({ timeoutMs: 1 }), { code: "snapshot_timeout" });
  assert.equal(tracker.started, false);
  assert.equal(existsSync(join(tracker.baselineDir, "manifest.json")), false);
});

test("a slow first snapshot has no implicit stability-window deadline", async (t) => {
  const dir = project(t);
  const tracker = new ChangeTracker({ cwd: dir, runDir: join(dir, ".pi-dispatch", "runs", "r1") });
  const completed = new Map([["a.txt", { hash: "fresh" }]]);
  let calls = 0;
  tracker.snapshotAsync = async ({ signal }) => {
    if (++calls === 1) {
      await new Promise((resolve) => setTimeout(resolve, 30));
      signal?.throwIfAborted();
      return completed;
    }
    return new Promise((resolve, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
  };
  const result = await tracker.quiesce({ intervalMs: 1, maxMs: 5 });
  assert.equal(result.stable, false);
  assert.equal(result.snapshot, completed);
  assert.equal(calls, 2);
});

test("a quiescence deadline returns only the last completed snapshot", async (t) => {
  const dir = project(t);
  const tracker = new ChangeTracker({ cwd: dir, runDir: join(dir, ".pi-dispatch", "runs", "r1") });
  const completed = new Map([["a.txt", { hash: "first" }]]);
  let calls = 0;
  tracker.snapshotAsync = ({ signal }) => ++calls === 1 ? Promise.resolve(completed) : new Promise((resolve, reject) => {
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  });
  const result = await tracker.quiesce({ intervalMs: 1, maxMs: 20 });
  assert.equal(result.stable, false);
  assert.equal(result.snapshot, completed);
});

test("zero quiescence budget preserves the legacy single-snapshot behavior", async (t) => {
  const dir = project(t);
  const tracker = new ChangeTracker({ cwd: dir, runDir: join(dir, ".pi-dispatch", "runs", "r1") });
  const completed = new Map();
  let calls = 0;
  tracker.snapshotAsync = async () => { calls++; return completed; };
  const result = await tracker.quiesce({ maxMs: 0 });
  assert.equal(result.stable, false);
  assert.equal(result.snapshot, completed);
  assert.equal(calls, 1);
});

test("a caller's snapshot deadline wins over the additional observation budget", async (t) => {
  const dir = project(t);
  const tracker = new ChangeTracker({ cwd: dir, runDir: join(dir, ".pi-dispatch", "runs", "r1") });
  let calls = 0;
  tracker.snapshotAsync = async () => {
    if (++calls === 1) return new Map();
    throw Object.assign(new Error("caller deadline"), { code: "snapshot_timeout" });
  };
  await assert.rejects(tracker.quiesce({ intervalMs: 1, maxMs: 100 }), { code: "snapshot_timeout" });
});

test("invalid snapshot deadlines fail before run artifacts or agents are created", (t) => {
  const dir = project(t);
  const manager = new RunManager();
  const agent = { name: "unused", spec: { command: "unused" } };
  for (const snapshotTimeoutMs of [0, -1, 0.5, Infinity, NaN, 2 ** 31, null]) {
    assert.throws(() => manager.startSolo({ cwd: dir, agent, task: "x", snapshotTimeoutMs }), { code: "bad_snapshot_timeout" });
    assert.throws(() => manager.startPair({ cwd: dir, builder: agent, reviewer: agent, task: "x", snapshotTimeoutMs }), { code: "bad_snapshot_timeout" });
  }
  assert.equal(existsSync(join(dir, ".pi-dispatch")), false);
  assert.equal(manager.list().length, 0);
});

test("runs refuse the home directory and its ancestors before writing state", (t) => {
  const root = project(t);
  const home = join(root, "home");
  mkdirSync(home);
  const key = process.platform === "win32" ? "USERPROFILE" : "HOME";
  const previous = process.env[key];
  process.env[key] = home;
  try {
    const manager = new RunManager();
    const agent = { name: "unused", spec: { command: "unused" } };
    for (const cwd of [home, root]) {
      assert.throws(() => manager.startSolo({ cwd, agent, task: "x" }), { code: "unsafe_cwd" });
      assert.throws(() => manager.startPair({ cwd, builder: agent, reviewer: agent, task: "x" }), { code: "unsafe_cwd" });
      assert.equal(existsSync(join(cwd, ".pi-dispatch")), false);
    }
    assert.equal(manager.list().length, 0);
  } finally {
    if (previous === undefined) delete process.env[key];
    else process.env[key] = previous;
  }
});
