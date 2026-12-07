import assert from "node:assert/strict";
import test from "node:test";
import { fakePi, fixtureProject, outcome, settle, until } from "./helpers.js";

const meta = (runId, extra = {}) => ({ source: "pi-dispatch", runId, stopReason: "end_turn", ...extra });

test("repeated steer and completion cycles leave no stale review todo", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const res = await h.call("dispatch", { prompt: "one", agent: "fx-a" });
    const runId = res.details.id;
    for (let i = 0; i < 4; i++) {
      await settle(h.manager);
      assert.equal(h.pending().length, 1, `cycle ${i}: one open todo before the caller looks`);
      await h.call("steer", { runId, prompt: `turn ${i}` });
      assert.equal(h.pending().length, 0, `cycle ${i}: steer completed the earlier todo`);
    }
    await settle(h.manager);
    await h.call("dispatch_status", { runId });
    assert.equal(h.pending().length, 0);
    assert.equal(h.calls("create").length, 5);
  } finally {
    h.manager.closeAll();
  }
});

test("a status read while a new completion clears an older todo suppresses that completion's follow-up", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const runId = (await h.call("dispatch", { prompt: "one", agent: "fx-a" })).details.id;
    await settle(h.manager);
    assert.equal(h.messages.length, 1);
    const base = h.ctx.executeTool;
    let failUpdates = true;
    let armed = false;
    let blocked = false;
    let release;
    const gate = new Promise((r) => (release = r));
    h.ctx.executeTool = async (name, args, options) => {
      if (args.action === "update" && failUpdates) return outcome(name, args, { content: [{ type: "text", text: "Error: busy" }], details: { error: "busy", tasks: [] } });
      if (args.action === "list" && armed) {
        armed = false;
        blocked = true;
        await gate;
      }
      const result = await base(name, args, options);
      // The next list is the new completion's cleanup of the older todo #1.
      if (args.action === "create") armed = true;
      return result;
    };
    // Steer's clear fails, so #1 stays open into the next completion.
    await h.call("steer", { runId, prompt: "two" });
    failUpdates = false;
    assert.equal(h.pending().length, 1);
    await until(() => blocked, { label: "older-todo cleanup in progress" });
    const status = h.call("dispatch_status", { runId });
    await new Promise((r) => setTimeout(r, 20));
    release();
    await status;
    await settle(h.manager);
    assert.equal(h.messages.length, 1, "the delivered completion sends no follow-up");
    assert.deepEqual(h.tasks.map((t) => t.status), ["completed", "completed"]);
  } finally {
    h.manager.closeAll();
  }
});

test("after a reload only this session's pending review todos are adopted, and only an explicit runId dismisses them", async () => {
  const cwd = fixtureProject();
  const before = fakePi({ cwd });
  const runA = (await before.call("dispatch", { prompt: "a", agent: "fx-a" })).details.id;
  const runB = (await before.call("dispatch", { prompt: "b", agent: "fx-b" })).details.id;
  await settle(before.manager);
  before.manager.closeAll();
  const add = (subject, metadata, status) => {
    before.todoTool("todo", { action: "create", subject, metadata });
    if (status) before.todoTool("todo", { action: "update", id: before.state.nextId - 1, status });
  };
  add("user task", undefined);
  add("legacy pin", meta("run-legacy"));
  add("forked pin", meta("run-fork", { session: "other-session" }));
  add("taken pin", meta("run-taken", { session: "session-test" }), "in_progress");
  const ids = Object.fromEntries(before.tasks.map((t) => [t.subject.startsWith("Review") ? t.metadata.runId : t.subject, t.id]));

  // A new extension instance on the same session and todo list, as after /reload.
  const h = fakePi({ cwd, todo: before.todo });
  try {
    const listing = await h.call("dispatch_status", {});
    assert.match(listing.content[0].text, /No runs\.[\s\S]*Open review todos of runs started before/);
    assert.deepEqual(listing.details.untracked.map((u) => u.runId).sort(), [runA, runB, "run-legacy"].sort());
    // Listing alone completes nothing.
    assert.equal(h.calls("update").length, 0);
    const dismissed = await h.call("dispatch_status", { runId: runA });
    assert.equal(dismissed.details.status, "untracked");
    assert.deepEqual(dismissed.details.completedTodos, [ids[runA]]);
    await h.call("cancel", { runId: "run-legacy" });
    const status = Object.fromEntries(h.tasks.map((t) => [t.id, t.status]));
    assert.equal(status[ids[runA]], "completed");
    assert.equal(status[ids["legacy pin"]], "completed");
    assert.equal(status[ids[runB]], "pending", "an unread result stays open");
    assert.equal(status[ids["user task"]], "pending");
    assert.equal(status[ids["forked pin"]], "pending");
    assert.equal(status[ids["taken pin"]], "in_progress");
  } finally {
    h.manager.closeAll();
  }
});

test("a todo clear that reuses the pinned id does not complete the unrelated task", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const runId = (await h.call("dispatch", { prompt: "x", agent: "fx-a" })).details.id;
    await settle(h.manager);
    h.todoTool("todo", { action: "clear" });
    h.todoTool("todo", { action: "create", subject: "unrelated" });
    assert.equal(h.tasks[0].id, 1);
    await h.call("dispatch_status", { runId });
    assert.equal(h.tasks[0].status, "pending");
    assert.equal(h.calls("update").length, 0);
  } finally {
    h.manager.closeAll();
  }
});

test("a review todo the model started is left to it", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const runId = (await h.call("dispatch", { prompt: "x", agent: "fx-a" })).details.id;
    await settle(h.manager);
    h.todoTool("todo", { action: "update", id: 1, status: "in_progress" });
    await h.call("dispatch_status", { runId });
    assert.equal(h.tasks[0].status, "in_progress");
  } finally {
    h.manager.closeAll();
  }
});

test("a dispatch whose calling signal is aborted later (an interrupted turn) still pins", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const aborted = new AbortController();
    // Pi defaults a nested call to the calling tool's signal and answers an aborted one with isError.
    const scriptCtx = {
      ...h.ctx,
      executeTool: async (name, args, options) =>
        (options?.signal ?? aborted.signal).aborted ? outcome(name, args, { content: [{ type: "text", text: "Operation aborted" }], details: {} }, true) : h.ctx.executeTool(name, args, options),
    };
    await h.tools.get("dispatch").execute("script/1", { prompt: "x", agent: "fx-a" }, aborted.signal, undefined, scriptCtx);
    aborted.abort();
    await settle(h.manager);
    assert.equal(h.pending().length, 1);
    assert.match(h.messages[0].message.content, /Pinned to the todo list as #1/);
  } finally {
    h.manager.closeAll();
  }
});

test("a nested-call failure on create sends the follow-up without claiming a pin", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    const base = h.ctx.executeTool;
    h.ctx.executeTool = async (name, args, options) =>
      args.action === "create" ? outcome(name, args, { content: [{ type: "text", text: "blocked" }], details: {} }, true) : base(name, args, options);
    await h.call("dispatch", { prompt: "x", agent: "fx-a" });
    await settle(h.manager);
    assert.equal(h.tasks.length, 0);
    assert.doesNotMatch(h.messages[0].message.content, /Pinned/);
  } finally {
    h.manager.closeAll();
  }
});

test("session shutdown with a live run and a stale context neither pins, messages, nor rejects", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  const rejections = [];
  const onRejection = (err) => rejections.push(err);
  process.on("unhandledRejection", onRejection);
  try {
    await h.call("dispatch", { prompt: "sleep:5000", agent: "fx-a" });
    // After /reload the old context throws on use.
    const stale = () => {
      throw new Error("This extension ctx is stale after session replacement or reload");
    };
    Object.defineProperty(h.ctx, "tools", { get: stale });
    h.ctx.executeTool = stale;
    await h.handlers.get("session_shutdown")();
    await settle(h.manager);
    assert.equal(h.messages.length, 0);
    assert.equal(h.tasks.length, 0);
    assert.deepEqual(rejections, []);
  } finally {
    process.off("unhandledRejection", onRejection);
    h.manager.closeAll();
  }
});
