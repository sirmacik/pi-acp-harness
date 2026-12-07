import assert from "node:assert/strict";
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { append, claim, defaultTeamPath, load, prepareStateDir, read, review, save, status } from "../src/core/team-store.js";

const dir = () => mkdtempSync(join(tmpdir(), "pi-team-"));

test("claim, status, review, and read round-trip through team.jsonl", () => {
  const file = join(dir(), ".pi-dispatch", "team.jsonl");
  let doc = load(file);
  doc = claim(doc, { id: "T1", title: "Implement", owner: "claude" });
  doc = status(doc, { id: "T1", status: "ready_for_review", note: "done" });
  doc = review(doc, { id: "T1", author: "codex", text: "Ship it" });
  save(file, doc);
  const state = read(load(file));
  assert.deepEqual(state.tasks, [{ id: "T1", title: "Implement", owner: "claude", status: "ready_for_review", note: "done" }]);
  assert.deepEqual(state.reviews, [{ taskId: "T1", author: "codex", text: "Ship it" }]);
  const lines = readFileSync(file, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((l) => l.type), ["claim", "status", "review"]);
  assert.match(lines[0].ts, /^\d{4}-\d{2}-\d{2}T/);
});

test("save appends only new events, so two writers do not overwrite each other", () => {
  const file = join(dir(), "team.jsonl");
  const first = load(file);
  const second = load(file);
  save(file, claim(first, { id: "A", owner: "pi" }));
  save(file, claim(second, { id: "B", owner: "pi" }));
  assert.deepEqual(read(load(file)).tasks.map((t) => t.id), ["A", "B"]);
  const reloaded = save(file, load(file));
  assert.equal(reloaded.persisted, 2);
  assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 2);
});

test("re-claiming updates the owner; status needs a known task", () => {
  let doc = claim(load("/nonexistent/team.jsonl"), { id: "T1", title: "x", owner: "claude" });
  doc = status(doc, { id: "T1", status: "done" });
  doc = claim(doc, { id: "T1", title: "x", owner: "codex" });
  assert.deepEqual(read(doc).tasks[0], { id: "T1", title: "x", owner: "codex", status: "in_progress", note: "" });
  assert.throws(() => status(doc, { id: "T9", status: "done" }), /Unknown task: T9/);
  assert.throws(() => claim(doc, { id: "T2" }), /claim needs owner/);
  assert.throws(() => review(doc, { id: "T1" }), /review needs text/);
});

test("run events fold into runs and malformed lines are skipped", () => {
  const file = join(dir(), "team.jsonl");
  append(file, "run_started", { runId: "r1", kind: "pair", task: "t", seats: { builder: "claude", reviewer: "codex" } });
  append(file, "run_round", { runId: "r1", round: 2 });
  appendFileSync(file, "not json\n");
  append(file, "run_finished", { runId: "r1", stopReason: "approved" });
  const doc = load(file);
  assert.equal(doc.invalidLines, 1);
  const [run] = read(doc).runs;
  assert.equal(run.status, "approved");
  assert.equal(run.rounds, 2);
  assert.deepEqual(run.seats, { builder: "claude", reviewer: "codex" });
});

test("an unterminated last line does not swallow the next event", () => {
  const file = join(dir(), "team.jsonl");
  append(file, "claim", { taskId: "A", owner: "pi" });
  appendFileSync(file, '{"ts":"x","type":"claim","taskId":"CUT"');
  append(file, "claim", { taskId: "B", owner: "pi" });
  const doc = load(file);
  assert.equal(doc.invalidLines, 1);
  assert.deepEqual(read(doc).tasks.map((t) => t.id), ["A", "B"]);
  assert.match(readFileSync(file, "utf8"), /\n$/);
});

test("the log lives in .pi-dispatch unless cwd already has team.jsonl", () => {
  const cwd = dir();
  // The path is resolved, so a tmpdir behind a symlink (macOS /var) reads as its real path.
  const real = realpathSync.native(cwd);
  assert.equal(defaultTeamPath(cwd), join(real, ".pi-dispatch", "team.jsonl"));
  writeFileSync(join(cwd, "team.jsonl"), "");
  assert.equal(defaultTeamPath(cwd), join(real, "team.jsonl"));
});

test("fields cannot override an event's type or timestamp", () => {
  const file = join(dir(), "team.jsonl");
  const e = append(file, "run_round", { type: "verdict", ts: "old", runId: "r1" });
  assert.deepEqual(load(file).events, [e]);
  assert.deepEqual(Object.keys(e).slice(0, 2), ["ts", "type"]);
  assert.equal(e.type, "run_round");
  assert.notEqual(e.ts, "old");
});

test("a re-claim without a title keeps it, and a steered run shows as running", () => {
  let doc = claim(load("/nonexistent/team.jsonl"), { id: "T1", title: "Original", owner: "a" });
  doc = claim(doc, { id: "T1", owner: "b" });
  assert.equal(read(doc).tasks[0].title, "Original");
  const file = join(dir(), "team.jsonl");
  append(file, "run_started", { runId: "r1", kind: "solo" });
  append(file, "run_finished", { runId: "r1", stopReason: "end_turn" });
  append(file, "run_steered", { runId: "r1", text: "more" });
  assert.equal(read(load(file)).runs[0].status, "running");
});

test("the team log may not be a symlink that leads outside cwd", (t) => {
  if (process.platform === "win32") return t.skip("POSIX symlinks");
  const cwd = dir();
  const outside = dir();
  symlinkSync(join(outside, "team.jsonl"), join(cwd, "team.jsonl"));
  assert.throws(() => defaultTeamPath(cwd), /does not resolve/);
  writeFileSync(join(outside, "team.jsonl"), "");
  assert.throws(() => defaultTeamPath(cwd), /outside/);
  const inner = dir();
  symlinkSync(outside, join(inner, ".pi-dispatch"));
  assert.throws(() => defaultTeamPath(inner), /outside/);
});

test("the state directory ignores its own contents in git", () => {
  const cwd = dir();
  const file = join(cwd, ".pi-dispatch", "team.jsonl");
  append(file, "claim", { taskId: "T1", owner: "a" });
  assert.equal(readFileSync(join(cwd, ".pi-dispatch", ".gitignore"), "utf8"), "*\n");
  writeFileSync(join(cwd, ".pi-dispatch", ".gitignore"), "custom\n");
  prepareStateDir(cwd);
  assert.equal(readFileSync(join(cwd, ".pi-dispatch", ".gitignore"), "utf8"), "custom\n");
  const plain = join(dir(), "team.jsonl");
  append(plain, "claim", { taskId: "T1", owner: "a" });
  assert.equal(existsSync(join(plain, "..", ".gitignore")), false);
});

test("a symlink planted after the log path was chosen cannot redirect a write outside cwd", (t) => {
  if (process.platform === "win32") return t.skip("POSIX symlinks");
  const outside = dir();
  const victim = join(outside, "victim.jsonl");
  writeFileSync(victim, "untouched\n");

  // <cwd>/team.jsonl replaced by a symlink after defaultTeamPath picked it.
  const cwd = dir();
  writeFileSync(join(cwd, "team.jsonl"), "");
  const rootLog = defaultTeamPath(cwd);
  rmSync(rootLog);
  symlinkSync(victim, rootLog);
  assert.throws(() => append(rootLog, "claim", { taskId: "T1", owner: "a" }), /ELOOP|outside/);
  assert.throws(() => save(rootLog, claim(load("/nonexistent"), { id: "T1", owner: "a" })), /ELOOP|outside/);

  // <cwd>/.pi-dispatch/team.jsonl replaced by a symlink.
  const other = dir();
  const stateLog = defaultTeamPath(other);
  append(stateLog, "claim", { taskId: "T1", owner: "a" });
  rmSync(stateLog);
  symlinkSync(victim, stateLog);
  assert.throws(() => append(stateLog, "claim", { taskId: "T2", owner: "a" }), /ELOOP|outside/);

  // <cwd>/.pi-dispatch itself swapped for a symlink out of cwd.
  renameSync(join(other, ".pi-dispatch"), join(other, "moved"));
  mkdirSync(join(outside, "state"));
  symlinkSync(join(outside, "state"), join(other, ".pi-dispatch"));
  assert.throws(() => append(stateLog, "claim", { taskId: "T3", owner: "a" }), /outside/);

  assert.equal(readFileSync(victim, "utf8"), "untouched\n");
  assert.equal(existsSync(join(outside, "state", "team.jsonl")), false);
});
