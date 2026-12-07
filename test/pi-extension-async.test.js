import assert from "node:assert/strict";
import test from "node:test";
import { createdTodoId, todoOutcome } from "../src/extension/pi-dispatch-extension.js";
import { fakePi, fixtureProject, outcome, settle, until } from "./helpers.js";

test("dispatch returns at once while the agent keeps working", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const started = Date.now();
    const res = await h.call("dispatch", { prompt: "sleep:1500", agent: "fx-a" });
    assert.ok(Date.now() - started < 1500);
    assert.equal(res.details.status, "running");
    assert.match(res.content[0].text, /dispatch_status\(\{ runId: "run-/);
    assert.equal(h.manager.live().length, 1);
  } finally {
    h.manager.closeAll();
    await settle(h.manager);
  }
});

test("a finished run pins a todo and wakes the orchestrator with a follow-up", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const res = await h.call("dispatch", { prompt: "write:out.txt=done", agent: "fx-a" });
    await settle(h.manager);
    const [create] = h.calls("create");
    assert.equal(h.calls("create").length, 1);
    assert.equal(h.pending().length, 1);
    assert.equal(create.name, "todo");
    assert.equal(create.args.metadata.runId, res.details.id);
    assert.equal(create.args.metadata.source, "pi-dispatch");
    assert.equal(create.args.metadata.session, "session-test");
    assert.match(create.args.metadata.completion, /^[0-9a-f]{12}$/);
    // The create call runs after the dispatch call returned: it carries its own live signal.
    assert.equal(create.options.signal.aborted, false);
    assert.match(create.args.description, /Changed files: added out.txt/);
    assert.equal(h.messages.length, 1);
    const { message, options } = h.messages[0];
    assert.deepEqual(options, { triggerTurn: true, deliverAs: "followUp" });
    assert.equal(message.customType, "dispatch-completion");
    assert.match(message.content, /FINISHED \/ end_turn[\s\S]*Pinned to the todo list as #1\./);
    assert.equal(message.details.id, res.details.id);
  } finally {
    h.manager.closeAll();
  }
});

test("a finished run read by dispatch_status neither wakes the orchestrator nor pins a todo", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const res = await h.call("dispatch", { prompt: "sleep:300", agent: "fx-a" });
    await h.manager.get(res.details.id).promise;
    const waited = await h.call("dispatch_status", { runId: res.details.id });
    assert.equal(waited.details.status, "finished");
    await settle(h.manager);
    assert.equal(h.messages.length, 0);
    assert.equal(h.calls("create").length, 0);
  } finally {
    h.manager.closeAll();
  }
});

test("a sync run pins no todo", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const res = await h.call("dispatch", { prompt: "write:out.txt=done", agent: "fx-a", mode: "sync" });
    assert.equal(res.details.status, "finished");
    await settle(h.manager);
    assert.equal(h.messages.length, 0);
    assert.equal(h.calls("create").length, 0);
  } finally {
    h.manager.closeAll();
  }
});

// Starts a run nobody waits for and lets it pin its review todo.
async function unattended(h, prompt = "write:out.txt=done", agent = "fx-a") {
  const before = h.pending().length;
  const res = await h.call("dispatch", { prompt, agent });
  await settle(h.manager);
  assert.equal(h.pending().length, before + 1);
  return res.details.id;
}

function assertCompleted(h, todoId) {
  const update = h.calls("update").find((t) => t.args.id === todoId);
  assert.deepEqual(update?.args, { action: "update", id: todoId, status: "completed" });
  assert.equal(h.pending().length, 0);
}

test("dispatch_status on an unattended finished run completes its todo", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const runId = await unattended(h);
    const waited = await h.call("dispatch_status", { runId });
    assert.equal(waited.details.status, "finished");
    assertCompleted(h, 1);
    // A second status check finds nothing left to clear and makes no todo call at all.
    const before = h.todos.length;
    await h.manager.get(runId).promise;
    await h.call("dispatch_status", { runId });
    assert.equal(h.todos.length, before);
  } finally {
    h.manager.closeAll();
  }
});

test("dispatch_status without runId completes finished runs' todos", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    await unattended(h);
    await Promise.all(h.manager.list().map((run) => run.promise));
    await h.call("dispatch_status", {});
    assertCompleted(h, 1);
  } finally {
    h.manager.closeAll();
  }
});

test("dispatch_status for one run completes its todo", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const runId = await unattended(h);
    await h.call("dispatch_status", { runId });
    assertCompleted(h, 1);
  } finally {
    h.manager.closeAll();
  }
});

test("dispatch_status listing completes the todos of finished runs only", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    await unattended(h, "write:a.txt=a", "fx-a");
    await unattended(h, "write:b.txt=b", "fx-b");
    assert.equal(h.pending().length, 2);
    const live = await h.call("dispatch", { prompt: "sleep:1000", agent: "fx-a2" });
    await h.call("dispatch_status", {});
    assert.equal(h.pending().length, 0);
    assert.deepEqual(h.calls("update").map((t) => t.args.id).sort(), [1, 2]);
    // The live run was not delivered by the listing, so it still pins a todo when it finishes.
    await settle(h.manager);
    assert.equal(h.pending().length, 1);
    assert.equal(h.pending()[0].metadata.runId, live.details.id);
  } finally {
    h.manager.closeAll();
  }
});

test("steering a finished run completes its todo", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const runId = await unattended(h, "done", "fx-a");
    const steered = await h.call("steer", { runId, prompt: "one more" });
    assert.match(steered.content[0].text, /new turn started/);
    assertCompleted(h, 1);
    await h.manager.get(runId).promise;
    await h.call("dispatch_status", { runId });
    await settle(h.manager);
    assert.equal(h.pending().length, 0);
  } finally {
    h.manager.closeAll();
  }
});

test("cancel on a finished run completes its todo", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const runId = await unattended(h);
    const res = await h.call("cancel", { runId });
    assert.equal(res.details.cancelled, false);
    assertCompleted(h, 1);
  } finally {
    h.manager.closeAll();
  }
});

test("a cancelled live run reports back but pins no todo", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const res = await h.call("dispatch", { prompt: "sleep:10000", agent: "fx-a" });
    await new Promise((r) => setTimeout(r, 200));
    const cancelled = await h.call("cancel", { runId: res.details.id });
    assert.equal(cancelled.details.cancelled, true);
    await settle(h.manager);
    assert.equal(h.calls("create").length, 0);
    assert.equal(h.messages.length, 1);
  } finally {
    h.manager.closeAll();
  }
});

// Holds every todo create call until release() is called.
function gateCreates(h) {
  const base = h.ctx.executeTool;
  let release;
  const gate = new Promise((r) => (release = r));
  h.ctx.executeTool = async (name, args, options) => {
    if (args.action === "create") await gate;
    return base(name, args, options);
  };
  return release;
}

test("steering while the todo is being created completes that todo and sends no stale follow-up", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const release = gateCreates(h);
    const res = await h.call("dispatch", { prompt: "first", agent: "fx-a" });
    const runId = res.details.id;
    await until(() => h.manager.get(runId).status !== "running", { label: "first turn" });
    // The completion handler is now blocked creating the first todo.
    await new Promise((r) => setTimeout(r, 20));
    const steering = h.call("steer", { runId, prompt: "second" });
    const steered = await steering;
    assert.match(steered.content[0].text, /new turn started/);
    release();
    await until(() => h.tasks.length === 1 && h.tasks[0].status === "completed", { label: "first todo completed" });
    // The second turn finishes unattended, so it pins its own todo and wakes the orchestrator once.
    await settle(h.manager);
    await until(() => h.tasks.length === 2, { label: "second todo" });
    await settle(h.manager);
    assert.deepEqual(h.tasks.map((t) => [t.id, t.status]), [[1, "completed"], [2, "pending"]]);
    assert.equal(h.messages.length, 1);
    assert.match(h.messages[0].message.content, /progress:second/);
    // Reviewing the run then completes the second todo too.
    await h.call("dispatch_status", { runId });
    assert.equal(h.pending().length, 0);
  } finally {
    h.manager.closeAll();
  }
});

test("dispatch_status while the todo is being created waits for it and completes it", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const release = gateCreates(h);
    const res = await h.call("dispatch", { prompt: "first", agent: "fx-a" });
    await until(() => h.manager.get(res.details.id).status !== "running", { label: "turn" });
    await new Promise((r) => setTimeout(r, 20));
    const status = h.call("dispatch_status", { runId: res.details.id });
    release();
    await status;
    await settle(h.manager);
    assert.deepEqual(h.tasks.map((t) => t.status), ["completed"]);
    assert.equal(h.messages.length, 0);
  } finally {
    h.manager.closeAll();
  }
});

test("a failed todo update keeps the pin so a later call retries it", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const runId = await unattended(h);
    const base = h.ctx.executeTool;
    // A throw, a nested-call failure (Pi's isError envelope), and an in-band rpiv-todo error.
    const failures = [
      () => {
        throw new Error("todo tool unavailable");
      },
      (args) => outcome("todo", args, { content: [{ type: "text", text: "Tool call blocked by a permission hook" }], details: {} }, true),
      (args) => outcome("todo", args, { content: [{ type: "text", text: "Error: busy" }], details: { error: "busy", tasks: [] } }),
    ];
    let updates = 0;
    h.ctx.executeTool = async (name, args, options) => {
      if (args.action === "update") {
        const fail = failures[updates++];
        if (fail) return fail(args);
      }
      return base(name, args, options);
    };
    await h.manager.get(runId).promise;
    await h.call("dispatch_status", { runId });
    assert.equal(h.pending().length, 1);
    await h.manager.get(runId).promise;
    await h.call("dispatch_status", { runId });
    assert.equal(h.pending().length, 1);
    await h.call("steer", { runId, prompt: "again" }).catch(() => {});
    assert.equal(h.pending().length, 1);
    await h.manager.get(runId).promise;
    await h.call("dispatch_status", { runId });
    assert.equal(updates, 4);
    assert.equal(h.pending().length, 0);
    // Confirmed, so nothing is retried.
    await h.manager.get(runId).promise;
    await h.call("dispatch_status", { runId });
    assert.equal(updates, 4);
  } finally {
    h.manager.closeAll();
  }
});

test("a todo the user deleted is dropped without an update", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const runId = await unattended(h);
    h.todoTool("todo", { action: "delete", id: 1 });
    await h.call("dispatch_status", { runId });
    await h.call("dispatch_status", { runId });
    assert.equal(h.calls("update").length, 0);
    assert.equal(h.tasks[0].status, "deleted");
  } finally {
    h.manager.closeAll();
  }
});

test("an update that finds the todo gone drops the pin", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const runId = await unattended(h);
    const base = h.ctx.executeTool;
    h.ctx.executeTool = async (name, args, options) => {
      // The user deletes the todo between the identity check and the update.
      if (args.action === "update") h.todoTool("todo", { action: "delete", id: args.id });
      return base(name, args, options);
    };
    await h.call("dispatch_status", { runId });
    await h.call("dispatch_status", { runId });
    assert.equal(h.calls("update").length, 1);
  } finally {
    h.manager.closeAll();
  }
});

const task = (id, metadata, status = "pending") => ({ id, subject: `t${id}`, status, ...(metadata ? { metadata } : {}) });
const env = (tasks, text = "") => outcome("todo", {}, { content: [{ type: "text", text }], details: { action: "create", tasks, nextId: 99 } });

test("createdTodoId reads Pi's outcome envelope: this completion's snapshot entry, then the content line", () => {
  const meta = (runId, completion) => ({ source: "pi-dispatch", runId, completion });
  const snapshot = env([task(2, meta("r1", "old")), task(4, meta("r2", "c2")), task(5, meta("r1", "new"))], "Created #9: x (pending)");
  assert.equal(createdTodoId(snapshot, "r1", "new"), 5);
  assert.equal(createdTodoId(snapshot, "r1", "old"), 2);
  assert.equal(createdTodoId(env([], "Created #7: x (pending)"), "r1", "c"), 7);
  // A todo of another source with the same runId is not ours.
  assert.equal(createdTodoId(env([task(3, { source: "other", runId: "r1" })], ""), "r1"), undefined);
  // Errors: Pi's isError envelope, an in-band rpiv-todo error, and no result at all.
  assert.equal(createdTodoId(outcome("todo", {}, { content: [{ type: "text", text: "Created #7" }], details: {} }, true), "r1"), undefined);
  assert.equal(createdTodoId(outcome("todo", {}, { content: [{ type: "text", text: "Error: x" }], details: { error: "x", tasks: [] } }), "r1"), undefined);
  assert.equal(createdTodoId({ toolCall: {}, isError: false }, "r1"), undefined);
  // The bare tool result is not what ctx.executeTool() resolves to.
  assert.equal(createdTodoId({ content: [{ type: "text", text: "Created #7: x (pending)" }], details: { tasks: [task(7, meta("r1"))] } }, "r1"), undefined);
});

test("todoOutcome separates nested-call failures from in-band todo errors", () => {
  assert.deepEqual(todoOutcome(outcome("todo", {}, { content: [{ type: "text", text: "Error: Operation aborted" }], details: {} }, true)).error, "Operation aborted");
  assert.equal(todoOutcome(outcome("todo", {}, { content: [], details: {} }, true)).error, "todo call failed");
  assert.equal(todoOutcome(outcome("todo", {}, { content: [{ type: "text", text: "Error: #4 not found" }], details: { error: "#4 not found", tasks: [] } })).error, "#4 not found");
  assert.equal(todoOutcome(env([task(1)], "Created #1: t1 (pending)")).error, undefined);
  assert.deepEqual(todoOutcome(env([task(1)])).tasks, [task(1)]);
});

test("reading a finished run leaves other runs free to send completion", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const slow = await h.call("dispatch", { prompt: "sleep:800", agent: "fx-a" });
    const fast = await h.call("dispatch", { prompt: "sleep:50", agent: "fx-b" });
    await h.manager.get(fast.details.id).promise;
    const waited = await h.call("dispatch_status", { runId: fast.details.id });
    assert.equal(waited.details.id, fast.details.id);
    await settle(h.manager);
    // The slow run was not read by any status check, so it still wakes the orchestrator.
    assert.deepEqual(h.messages.map((m) => m.message.details.id), [slow.details.id]);
  } finally {
    h.manager.closeAll();
  }
});

test("a second dispatch to a busy agent is refused", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const first = await h.call("dispatch", { prompt: "sleep:1000", agent: "fx-a" });
    const second = await h.call("dispatch", { prompt: "x", agent: "fx-a" });
    assert.equal(second.isError, true);
    assert.equal(second.details.error, "worker_busy");
    assert.equal(second.details.runId, first.details.id);
  } finally {
    h.manager.closeAll();
    await settle(h.manager);
  }
});
