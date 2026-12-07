import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { read, load } from "../src/core/team-store.js";
import { fakePi, fixtureProject, settle } from "./helpers.js";

const check = "process.exit(require('fs').existsSync('hello.txt') ? 0 : 1)";

// Two real ACP agent processes in a plain (non-Git) directory, driven through the Pi tools.
test("a paired run iterates to approval with a clean-room reviewer", async () => {
  const cwd = fixtureProject({ "check.js": check });
  const h = fakePi({ cwd });
  try {
    const started = await h.call("pair", {
      task: "Create hello.txt. cycle:hello.txt=draft|final review:request_changes,approve reviewer-write",
      builder: "fx-a",
      reviewer: "fx-b",
      checks: [`${JSON.stringify(process.execPath)} check.js`],
    });
    assert.equal(started.details.status, "running");
    await h.manager.get(started.details.id).promise;
    const waited = await h.call("dispatch_status", { runId: started.details.id });
    const run = h.manager.get(started.details.id);
    assert.equal(waited.details.status, "finished");
    assert.equal(run.stopReason, "approved", run.error ?? "");
    assert.equal(run.result.rounds.length, 2);
    assert.equal(readFileSync(join(cwd, "hello.txt"), "utf8"), "final");
    assert.deepEqual(run.result.changes.map((c) => `${c.status} ${c.path}`), ["added hello.txt"]);
    assert.equal(run.result.step, "fixture step 2");

    // Clean room: packets carry the task, diff, and step summary, never thoughts or monologue.
    const packets = readdirSync(run.runDir).filter((f) => f.endsWith("-review-packet.md"));
    assert.deepEqual(packets.sort(), ["round-1-review-packet.md", "round-2-review-packet.md"]);
    const second = readFileSync(join(run.runDir, "round-2-review-packet.md"), "utf8");
    assert.match(second, /\+final/);
    assert.match(second, /fixture step 2/);
    assert.match(second, /PASS/);
    for (const packet of packets) assert.doesNotMatch(readFileSync(join(run.runDir, packet), "utf8"), /SECRET-THOUGHT|MONOLOGUE/);

    // Soft write refusal: the reviewer asked to write and was refused.
    assert.equal(existsSync(join(cwd, "reviewer-wrote.txt")), false);

    // Git-less baseline and the run record.
    assert.equal(existsSync(join(run.runDir, "baseline", "manifest.json")), true);
    assert.match(readFileSync(join(run.runDir, "final.diff"), "utf8"), /\+\+\+ b\/hello.txt\n@@ -0,0 \+1,1 @@\n\+final/);
    assert.equal(JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8")).stopReason, "approved");

    await settle(h.manager);
    const team = read(load(join(cwd, ".pi-dispatch", "team.jsonl")));
    assert.deepEqual(team.runs.map((r) => [r.id, r.status, r.rounds]), [[run.id, "approved", 2]]);
    assert.equal(h.calls("create").length, 0, "dispatch_status already delivered the result; no review todo");
    assert.equal(h.messages.length, 0, "dispatch_status already delivered the result");
  } finally {
    h.manager.closeAll();
  }
});

test("a builder that cycles back to an earlier state stops with oscillation_detected", async () => {
  const cwd = fixtureProject();
  const h = fakePi({ cwd });
  try {
    await h.call("pair", { task: "cycle:f.txt=A|B|A review:request_changes", builder: "fx-a", reviewer: "fx-a2", maxRounds: 5 });
    await settle(h.manager);
    const [run] = h.manager.list();
    assert.equal(run.stopReason, "oscillation_detected", run.error ?? "");
    assert.deepEqual(run.result.oscillation, { round: 3, firstRound: 1, kind: "oscillation" });
    assert.equal(h.messages.length, 1);
    assert.match(h.messages[0].message.content, /oscillation_detected/);
  } finally {
    h.manager.closeAll();
  }
});

test("failing checks on every round stop with checks_failing and never reach the reviewer", async () => {
  const cwd = fixtureProject();
  const h = fakePi({ cwd });
  try {
    const res = await h.call("pair", {
      task: "cycle:f.txt=1|2",
      builder: "fx-a",
      reviewer: "fx-b",
      maxRounds: 2,
      checks: [{ name: "always-fails", command: `${JSON.stringify(process.execPath)} -e "process.exit(2)"` }],
      mode: "sync",
    });
    assert.equal(res.details.stopReason, "checks_failing");
    const run = h.manager.get(res.details.id);
    assert.equal(readdirSync(run.runDir).some((f) => f.endsWith("-review-packet.md")), false);
    assert.deepEqual(res.details.checks.map((c) => [c.passed, c.exitCode]), [[false, 2]]);
  } finally {
    h.manager.closeAll();
  }
});

test("cancel stops a live paired run", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const res = await h.call("pair", { task: "sleep:10000", builder: "fx-a", reviewer: "fx-b" });
    await new Promise((r) => setTimeout(r, 200));
    const cancelled = await h.call("cancel", { runId: res.details.id });
    assert.equal(cancelled.details.stopReason, "cancelled");
    await settle(h.manager);
    assert.match(h.messages[0].message.content, /cancelled/);
  } finally {
    h.manager.closeAll();
  }
});
