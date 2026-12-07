import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPiDispatch } from "../src/extension/pi-dispatch-extension.js";

export const fixtureArgs = [join(import.meta.dirname, "fixture-agent.js")];

// A temp project whose registry adds fixture agents in two model families.
export function fixtureProject(files = {}) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-ext-")));
  mkdirSync(join(cwd, ".pi-dispatch"));
  const agent = (family) => ({ command: process.execPath, args: fixtureArgs, family });
  writeFileSync(
    join(cwd, ".pi-dispatch", "config.json"),
    JSON.stringify({ agents: { "fx-a": agent("alpha"), "fx-a2": agent("alpha"), "fx-b": agent("beta") } })
  );
  for (const [path, content] of Object.entries(files)) writeFileSync(join(cwd, path), content);
  return cwd;
}

// A fake Pi host plus a tool context that records todo pins and UI prompts. The project is trusted
// unless `trusted` says otherwise; `trusted: null` stands for a host without isProjectTrusted.
// Pass the `todo` of another fakePi to model a reload: a new extension instance, the same todo list.
export function fakePi({ cwd, hasUI = false, pick, trusted = true, todo = fakeTodo(), sessionId = "session-test", now } = {}) {
  const tools = new Map();
  const handlers = new Map();
  const messages = [];
  const todos = [];
  const selects = [];
  const pi = {
    registerTool: (tool) => tools.set(tool.name, tool),
    on: (event, handler) => handlers.set(event, handler),
    sendMessage: (message, options) => messages.push({ message, options }),
  };
  const ctx = {
    cwd,
    hasUI,
    ...(trusted === null ? {} : { isProjectTrusted: () => trusted }),
    ui: {
      select: async (title, options) => {
        selects.push({ title, options });
        return pick ? options.find(pick) : undefined;
      },
    },
    tools: [{ name: "todo" }],
    sessionManager: { getSessionId: () => sessionId },
    executeTool: async (name, args, options) => {
      todos.push({ name, args, options });
      return todoTool(name, args);
    },
  };
  const { tasks, todoTool, state } = todo;
  const { manager, bindings, delivered } = createPiDispatch(pi, now ? { now } : {});
  deliveries.set(manager, delivered);
  const call = (name, params, signal) => tools.get(name).execute(`call-${name}`, params, signal, undefined, ctx);
  const pending = () => tasks.filter((t) => t.status === "pending");
  const calls = (action) => todos.filter((t) => t.args?.action === action);
  return { pi, ctx, tools, handlers, messages, todos, tasks, state, todo, pending, calls, selects, manager, bindings, delivered, call, todoTool };
}

// Pi's ctx.executeTool() outcome: { toolCall, result, isError }. It never rejects for tool failures.
export function outcome(name, args, result, isError = false) {
  return { toolCall: { type: "toolCall", id: `parent/${name}`, name, arguments: args }, result, isError };
}

const TRANSITIONS = { pending: ["in_progress", "completed", "deleted"], in_progress: ["pending", "completed", "deleted"], completed: ["deleted"], deleted: [] };

// The todo tool of @juicesharp/rpiv-todo 2.15 as far as pi-dispatch uses it: create, update, list,
// delete, and clear (which restarts ids at 1), with errors reported in-band in details.error.
export function fakeTodo() {
  const tasks = [];
  const state = { nextId: 1 };
  const todoTool = (name, args) => {
    if (name !== "todo") return outcome(name, args, { content: [{ type: "text", text: `Tool ${name} not found` }], details: {} }, true);
    let message;
    let error;
    const task = tasks.find((t) => t.id === args.id);
    if (args.action === "create") {
      const created = { id: state.nextId++, subject: args.subject, description: args.description, status: "pending", ...(args.metadata ? { metadata: args.metadata } : {}) };
      tasks.push(created);
      message = `Created #${created.id}: ${created.subject} (pending)`;
    } else if (args.action === "update") {
      if (!task) error = `#${args.id} not found`;
      else if (args.status && args.status !== task.status && !TRANSITIONS[task.status].includes(args.status)) error = `illegal transition ${task.status} → ${args.status}`;
      else if (!args.status || args.status === task.status) message = `No change: #${task.id} already matches the requested values (status: ${task.status})`;
      else {
        message = `Updated #${task.id} (${task.status} → ${args.status})`;
        task.status = args.status;
      }
    } else if (args.action === "delete") {
      if (!task) error = `#${args.id} not found`;
      else if (task.status === "deleted") error = `#${task.id} is already deleted`;
      else {
        task.status = "deleted";
        message = `Deleted #${task.id}: ${task.subject}`;
      }
    } else if (args.action === "clear") {
      message = `Cleared ${tasks.length} tasks`;
      tasks.length = 0;
      state.nextId = 1;
    } else if (args.action === "list") {
      const shown = tasks.filter((t) => t.status !== "deleted");
      message = shown.length ? shown.map((t) => `[${t.status}] #${t.id} ${t.subject}`).join("\n") : "No tasks";
    } else error = `unknown action ${args.action}`;
    const details = { action: args.action, params: args, tasks: structuredClone(tasks), nextId: state.nextId, ...(error ? { error } : {}) };
    return outcome(name, args, { content: [{ type: "text", text: error ? `Error: ${error}` : message }], details });
  };
  return { tasks, state, todoTool };
}

// Each fakePi's manager -> its extension's delivered(), which awaits the completion handlers.
const deliveries = new WeakMap();

// Waits for every run of `manager` to settle and for the completion handlers they started (todo
// pins, follow-up messages) to finish, including runs that a handler's work let settle meanwhile.
export async function settle(manager) {
  for (;;) {
    const promises = manager.list().map((run) => run.promise);
    await Promise.all(promises);
    await deliveries.get(manager)?.();
    if (manager.list().every((run, i) => run.promise === promises[i]) && manager.list().length === promises.length) return;
  }
}

export async function until(predicate, { timeoutMs = 5000, label = "condition" } = {}) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
