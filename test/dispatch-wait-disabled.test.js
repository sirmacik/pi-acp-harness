import assert from "node:assert/strict";
import test from "node:test";
import { fakePi, fixtureProject, settle } from "./helpers.js";

test("dispatch_wait is not exposed and stale calls are blocked without waiting", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  assert.equal(h.tools.has("dispatch_wait"), false);
  const blocked = await h.handlers.get("tool_call")({ toolName: "dispatch_wait", input: { timeoutMs: 1800000 } });
  assert.equal(blocked.block, true);
  assert.match(blocked.reason, /disabled/);
  assert.match(blocked.reason, /dispatch_status/);
});

test("live status returns without waiting and does not suppress completion", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const started = await h.call("dispatch", { prompt: "sleep:300", agent: "fx-a" });
    assert.doesNotMatch(started.content[0].text, /dispatch_wait/);
    const run = h.manager.get(started.details.id);
    h.manager.wait = () => { throw new Error("status must not wait"); };
    const status = await h.call("dispatch_status", { runId: run.id });
    assert.equal(status.details.status, "running");
    assert.notEqual(run.delivered, true);
    await settle(h.manager);
    assert.equal(h.messages.length, 1);
    assert.equal(h.messages[0].message.details.id, run.id);
    assert.equal(h.pending().length, 1);
    const finished = await h.call("dispatch_status", { runId: run.id, fullOutput: true });
    assert.equal(finished.details.status, "finished");
    assert.equal(h.pending().length, 0);
  } finally {
    h.manager.closeAll();
    await settle(h.manager);
  }
});
