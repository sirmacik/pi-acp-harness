#!/usr/bin/env node
// Opt-in, deterministic real-Pi lifecycle check of the pi-dispatch review todos.
//
// It runs the installed Pi CLI in RPC mode, isolated: its own agent directory (no user settings,
// credentials, or sessions), its own session directory, PI_OFFLINE, and only these extensions:
// built-in codemode, the installed @juicesharp/rpiv-todo, this working copy of pi-dispatch, and
// test/real-pi/scripted-model.js (a scripted faux model plus a /fx-reload command). The ACP agents
// are test/fixture-agent.js. No model or agent CLI is called.
//
//   node test/real-pi/lifecycle-driver.mjs [--out DIR] [--session-id UUID] [--pi PI_BIN] [--rpiv-todo DIR]
//
// Scenarios, all in one persisted session that the driver creates (or resumes with --session-id):
//   1. an unattended completion pins a pending todo through Pi's nested tool API; a user todo is untouched
//   2. a dispatch made from a codemode script (its signal is aborted when the script ends) still pins,
//      and dispatch_status from codemode completes it
//   3. /reload with an unread completion: the new instance lists it, completes nothing, and an
//      explicit dispatch_status({ runId }) completes it
//   4. /reload with a live worker: the run is recorded as cancelled, and gets no todo and no follow-up
//   5. a Pi restart resuming the session: an unread completion from the earlier process is dismissed
//      only by an explicit runId
// Evidence goes to --out: events-*.jsonl per Pi process, stderr-*.log, and summary.json.
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseDriverArgs, PiRpc, resolvePiBin } from "./pi-rpc.mjs";

const repo = resolve(import.meta.dirname, "..", "..");
const args = parseDriverArgs();
let piBin; // resolved in main(), so a missing binary is reported in summary.json
const rpivTodo = args["rpiv-todo"] ?? join(homedir(), ".pi", "agent", "npm", "node_modules", "@juicesharp", "rpiv-todo");
const out = realpathSync(args.out ? (mkdirSync(args.out, { recursive: true }), args.out) : mkdtempSync(join(tmpdir(), "pi-dispatch-real-")));
const sessionId = args["session-id"] ?? randomUUID();
const project = join(out, "project");
const agentDir = join(out, "agent");
const sessionDir = join(out, "sessions");
for (const dir of [project, agentDir, sessionDir, join(project, ".pi-dispatch")]) mkdirSync(dir, { recursive: true });
const fixture = { command: process.execPath, args: [join(repo, "test", "fixture-agent.js")] };
writeFileSync(join(project, ".pi-dispatch", "config.json"), JSON.stringify({ agents: { fx: fixture, fx2: fixture, fx3: fixture, fx4: fixture } }, null, 2));

const RUN_RE = /run-\d{14}-[0-9a-f]{6}/;
const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok || detail === undefined ? "" : `: ${JSON.stringify(detail).slice(0, 600)}`}`);
}

class Pi extends PiRpc {
  constructor(label) {
    super(label, {
      bin: piBin,
      args: [
        "--mode", "rpc", "--no-extensions",
        "-e", "builtin:codemode", "-e", rpivTodo, "-e", join(repo, "index.js"), "-e", join(repo, "test", "real-pi", "scripted-model.js"),
        "--provider", "fixture", "--model", "scripted", "--tools", "+codemode",
        "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-mcp", "--approve",
        "--session-dir", sessionDir, "--session-id", sessionId,
      ],
      cwd: project,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" },
      out,
    });
  }

  // Runs scripted steps and resolves to the tool results they produced.
  async script(steps) {
    await this.idle();
    const from = this.events.length;
    const response = await this.request({ type: "prompt", message: `SCRIPT:${JSON.stringify(steps)}` });
    if (response.data?.disposition !== "handled") await this.waitFor((e) => e.type === "agent_settled", { from, timeoutMs: 120_000, label: "script settled" });
    return this.events.slice(from).filter((e) => e.type === "message_end" && e.message?.role === "toolResult").map((e) => e.message);
  }

  async command(text) {
    await this.idle();
    return this.request({ type: "prompt", message: text });
  }

  async todos() {
    const [result] = await this.script([{ tool: "todo", args: { action: "list" } }]);
    return result.details.tasks;
  }

  completionFor(runId) {
    return (e) => e.type === "message_end" && e.message?.customType === "dispatch-completion" && JSON.stringify(e.message.content ?? "").includes(runId);
  }
}

// The run's settled record: its run_finished line in the team log and its run.json, once both exist.
async function finishedRecord(runId, { timeoutMs = 20_000 } = {}) {
  const teamLog = join(project, ".pi-dispatch", "team.jsonl");
  const runJson = join(project, ".pi-dispatch", "runs", runId, "run.json");
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const finished = existsSync(teamLog)
      ? readFileSync(teamLog, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line)).find((e) => e.type === "run_finished" && e.runId === runId)
      : undefined;
    if (finished && existsSync(runJson)) return { finished, run: JSON.parse(readFileSync(runJson, "utf8")) };
    if (Date.now() > deadline) return { finished, run: undefined };
    await new Promise((r) => setTimeout(r, 100));
  }
}

const textOf = (message) => (typeof message?.content === "string" ? message.content : (message?.content ?? []).map((c) => c.text ?? "").join(""));
const reviewTodo = (tasks, runId) => tasks.find((t) => t.metadata?.source === "pi-dispatch" && t.metadata.runId === runId);
const runIdOf = (results) => RUN_RE.exec(results.map(textOf).join("\n"))?.[0];

async function main() {
  piBin = resolvePiBin(args.pi);
  console.log(`Pi ${piBin}\nrpiv-todo ${rpivTodo}\nevidence ${out}\nsession ${sessionId}`);
  const first = new Pi("first");
  const summary = { piBin, rpivTodo, out, sessionId, runs: {} };
  try {
    await first.script([{ tool: "todo", args: { action: "create", subject: "user task, not pi-dispatch" } }]);

    // 1. Unattended completion through ctx.executeTool and the real todo tool.
    const r1 = runIdOf(await first.script([{ tool: "dispatch", args: { agent: "fx", prompt: "write:one.txt=1" } }]));
    summary.runs.unread = r1;
    await first.waitFor(first.completionFor(r1), { label: "r1 follow-up" });
    let tasks = await first.todos();
    check("unattended completion pins a pending review todo", reviewTodo(tasks, r1)?.status === "pending", tasks);
    check("the todo records the Pi session", reviewTodo(tasks, r1)?.metadata?.session === sessionId, reviewTodo(tasks, r1)?.metadata);

    // 2. A dispatch from codemode: the nested call's signal is aborted once the script ends.
    const viaCodemode = await first.script([{ tool: "codemode", args: { code: 'return await tools.dispatch({ agent: "fx2", prompt: "write:two.txt=2" });' } }]);
    const r2 = runIdOf(viaCodemode);
    summary.runs.codemode = r2;
    check("codemode dispatch started a run", Boolean(r2), viaCodemode.map(textOf));
    const r2Done = await first.waitFor(first.completionFor(r2), { label: "r2 follow-up" });
    check("its completion says it is pinned", /Pinned to the todo list as #\d+/.test(textOf(r2Done.event.message)), r2Done.event.message.content);
    tasks = await first.todos();
    check("the codemode run's review todo is pending", reviewTodo(tasks, r2)?.status === "pending", tasks);
    await first.script([{ tool: "codemode", args: { code: `return await tools.dispatch_status({ runId: "${r2}" });` } }]);
    tasks = await first.todos();
    check("dispatch_status from codemode completes it", reviewTodo(tasks, r2)?.status === "completed", reviewTodo(tasks, r2));
    check("the unread run's todo is still pending", reviewTodo(tasks, r1)?.status === "pending");

    // 3. /reload with an unread completion.
    await first.command("/fx-reload");
    const listing = await first.script([{ tool: "dispatch_status", args: {} }]);
    check("after /reload, dispatch_status lists the unread run's todo", textOf(listing[0]).includes(r1) && /Open review todos/.test(textOf(listing[0])), textOf(listing[0]));
    tasks = await first.todos();
    check("listing completes nothing", reviewTodo(tasks, r1)?.status === "pending" && tasks.find((t) => t.subject.startsWith("user task"))?.status === "pending", tasks);
    const dismissed = await first.script([{ tool: "dispatch_status", args: { runId: r1 } }]);
    tasks = await first.todos();
    check("an explicit runId after /reload completes the recovered todo", reviewTodo(tasks, r1)?.status === "completed" && dismissed[0].details?.status === "untracked", { text: textOf(dismissed[0]), todo: reviewTodo(tasks, r1) });

    // 4. /reload with a live worker.
    // The worker would sleep 30 s, far past every wait below, so only a cancel can finish it in time.
    const r3 = runIdOf(await first.script([{ tool: "dispatch", args: { agent: "fx3", prompt: "sleep:30000" } }]));
    summary.runs.liveAtReload = r3;
    const reloadAt = first.events.length;
    await first.command("/fx-reload");
    const record = await finishedRecord(r3);
    check(
      "a worker live at /reload is recorded as cancelled in team.jsonl and run.json",
      record.finished?.stopReason === "cancelled" && record.run?.stopReason === "cancelled",
      { finished: record.finished, run: record.run && { status: record.run.status, stopReason: record.run.stopReason } }
    );
    await first.idle();
    const lateFollowUp = first.events.slice(reloadAt).some(first.completionFor(r3));
    tasks = await first.todos();
    check("the cancelled worker gets no todo and no follow-up", !lateFollowUp && !reviewTodo(tasks, r3), { lateFollowUp, tasks });
    const unknown = await first.script([{ tool: "dispatch_status", args: { runId: r3 } }]);
    check("the new instance does not know the cancelled run", /No run found/.test(textOf(unknown[0])), textOf(unknown[0]));

    // 5. Leave an unread completion, then restart Pi on the same session.
    const r4 = runIdOf(await first.script([{ tool: "dispatch", args: { agent: "fx4", prompt: "write:four.txt=4" } }]));
    summary.runs.unreadAtRestart = r4;
    await first.waitFor(first.completionFor(r4), { label: "r4 follow-up" });
    await first.idle();
  } finally {
    await first.stop();
  }

  const second = new Pi("second");
  try {
    const r4 = summary.runs.unreadAtRestart;
    const listing = await second.script([{ tool: "dispatch_status", args: {} }]);
    check("after a restart the resumed session lists the earlier process's unread todo", textOf(listing[0]).includes(r4), textOf(listing[0]));
    let tasks = await second.todos();
    check("it is still pending", reviewTodo(tasks, r4)?.status === "pending", tasks);
    await second.script([{ tool: "dispatch_status", args: { runId: r4 } }]);
    tasks = await second.todos();
    check("dispatch_status with its runId completes it", reviewTodo(tasks, r4)?.status === "completed", reviewTodo(tasks, r4));
    check("the user's todo was never touched", tasks.find((t) => t.subject.startsWith("user task"))?.status === "pending", tasks);
    check("no pi-dispatch review todo is left pending", !tasks.some((t) => t.metadata?.source === "pi-dispatch" && t.status === "pending"), tasks);
    summary.finalTodos = tasks;
  } finally {
    await second.stop();
  }

  Object.assign(summary, { sessionDir, checks });
  writeFileSync(join(out, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  const failed = checks.filter((c) => !c.ok).length;
  console.log(`${checks.length - failed}/${checks.length} checks passed; evidence in ${out}`);
  process.exitCode = failed ? 1 : 0;
}

main().catch((err) => {
  console.error(err);
  writeFileSync(join(out, "summary.json"), `${JSON.stringify({ error: String(err?.stack ?? err), checks }, null, 2)}\n`);
  process.exitCode = 1;
});
