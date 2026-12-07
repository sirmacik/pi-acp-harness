import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { Type } from "typebox";
import { ARTIFACT_DEFAULTS, ARTIFACT_LIMITS } from "../core/pair-loop.js";
import { canonicalDir } from "../core/paths.js";
import { CONFIG_FILE, configAgentNames, loadRegistry, normalizeMcpServers } from "../core/registry.js";
import { describeModels, RunManager, summarize, unsafeCwd } from "../core/run-manager.js";
import { append, claim, defaultTeamPath, load, read, review, save, status } from "../core/team-store.js";

const MAX_WAIT_MS = 1_800_000;
const PREVIEW = 800;
// `sleep` as a command word: after a separator, a path (`/bin/sleep`), or an opening quote
// (`bash -c "sleep 30"`, `"sleep" 30`), and followed by a blank or a closing quote.
const SLEEP_RE = /(^|[\s;&|(`$"'\/])sleep["']?(\s|$)/;
// Consecutive dispatch_status checks of unchanged live runs allowed within POLL_COOLDOWN_MS.
const POLL_LIMIT = 2;
const POLL_COOLDOWN_MS = 30_000;

// What a status check could show as having moved on for one run: status, last step, and rounds.
function pollState(run) {
  return JSON.stringify([run.status, run.events.at(-1) ?? null, run.result?.rounds?.length ?? 0]);
}

function text(body, details, isError = false) {
  return { content: [{ type: "text", text: body }], details, ...(isError ? { isError: true } : {}) };
}

function preview(body, full) {
  if (full || body.length <= PREVIEW) return body;
  return `${body.slice(0, PREVIEW)}\n... [${body.length} characters total; pass fullOutput: true to see all]`;
}

export function formatRun(run, { fullOutput = false } = {}) {
  const s = summarize(run);
  const seats = Object.entries(s.seats).map(([seat, agent]) => `${seat}=${agent}`).join(", ");
  const elapsed = Math.round(((run.finishedAt ?? Date.now()) - run.startedAt) / 1000);
  const lines = [`Run ${s.id} (${s.kind}; ${seats}): ${s.status.toUpperCase()}${s.stopReason ? ` / ${s.stopReason}` : ""} after ${elapsed}s`];
  if (s.error) lines.push(`Error: ${s.error}`);
  if (s.approvalInvalidated) lines.push("Approval: withdrawn (approvalInvalidated)");
  if (s.lastEvent && s.status === "running") lines.push(`Last step: ${s.lastEvent.type}${s.lastEvent.round ? ` (round ${s.lastEvent.round})` : ""}`);
  if (s.rounds) lines.push(`Rounds: ${s.rounds.length}`);
  if (s.verdict) lines.push(`Verdict: ${s.verdict.verdict}${s.verdict.summary ? ` - ${s.verdict.summary}` : ""}`);
  if (s.verdict?.findings?.length) lines.push(`Findings:\n${s.verdict.findings.map((f) => `- ${f}`).join("\n")}`);
  if (s.handoff?.status === "incomplete") lines.push(`Handoff incomplete (round ${s.handoff.round}): ${s.handoff.problems.join("; ")}`);
  if (s.artifact) lines.push(`Artifact: ${s.artifact.name} from round ${s.artifact.round}, ${s.artifact.bytes} bytes, sha256 ${s.artifact.sha256.slice(0, 12)}`);
  if (s.oscillation) lines.push(`Oscillation: state of round ${s.oscillation.round} repeats round ${s.oscillation.firstRound} (${s.oscillation.kind})`);
  if (s.checks?.length) lines.push(`Checks: ${s.checks.map((c) => `${c.passed ? "PASS" : "FAIL"} ${c.command}`).join("; ")}`);
  if (s.changedFiles) lines.push(`Changed files (${s.changedFiles.length}): ${s.changedFiles.join(", ") || "none"}`);
  const models = describeModels(s.models, Object.keys(s.seats));
  if (models.length) lines.push(`Models: ${models.join("; ")}`);
  if (s.warnings?.length) lines.push(`Warnings: ${s.warnings.join("; ")}`);
  if (s.notes?.length) lines.push(`Notes: ${s.notes.join("; ")}`);
  if (s.worktree) lines.push(worktreeLine(s.worktree));
  if (s.step) lines.push(`Builder summary:\n${s.step}`);
  if (run.output) lines.push(`Output:\n${preview(run.output, fullOutput)}`);
  if (s.status !== "running" && existsSync(join(s.runDir, "final.diff"))) lines.push(`Diff: ${s.runDir}/final.diff`);
  return lines.join("\n");
}

// Where the run's edits live; cwd itself was not touched.
function worktreeLine({ path, base, status }) {
  switch (status) {
    case "kept":
      return `Worktree: ${path} (kept: it holds the run's changes, detached from ${base.slice(0, 12)}; cwd is unchanged). Inspect with \`git -C ${path} diff\`, apply what you want, then \`git worktree remove --force ${path}\`.`;
    case "removed":
      return `Worktree: ${path} removed (no changes).`;
    case "remove_failed":
      return `Worktree: ${path} could not be removed; run \`git worktree remove --force ${path}\`.`;
    default:
      return `Worktree: ${path}`;
  }
}

export const TODO_SOURCE = "pi-dispatch";

// Todo calls get their own signal. Pi defaults a nested call to the calling tool's signal; once the
// user interrupts that turn it stays aborted, and every later todo call through it would fail.
const OWN_SIGNAL = { signal: new AbortController().signal };

function sessionIdOf(ctx) {
  try {
    return ctx?.sessionManager?.getSessionId?.() ?? undefined;
  } catch {
    return undefined;
  }
}

// `completion` tells this completion's todo apart from other todos of the same run; `session`
// keeps todos a fork copied from another session out of this session's cleanup.
function deliverableTodo(run, { session, completion }) {
  const s = summarize(run);
  const firstLine = (run.task ?? "").split("\n")[0].slice(0, 80);
  return {
    action: "create",
    subject: `Review pi-dispatch ${s.kind} run ${s.id} (${s.stopReason}): ${firstLine}`,
    description: [
      `Seats: ${JSON.stringify(s.seats)}`,
      `Stop reason: ${s.stopReason}`,
      s.changedFiles ? `Changed files: ${s.changedFiles.join(", ") || "none"}` : null,
      `Diff: ${s.runDir}/final.diff`,
      s.worktree?.status === "kept" ? `Worktree: ${s.worktree.path}` : null,
    ]
      .filter(Boolean)
      .join("\n"),
    metadata: { source: TODO_SOURCE, runId: s.id, stopReason: s.stopReason, completion, runDir: s.runDir, ...(session ? { session } : {}) },
  };
}

// Reads the outcome of ctx.executeTool(), which resolves to { toolCall, result, isError } and never
// rejects for tool failures. rpiv-todo reports a rejected call in result.details.error, not isError.
export function todoOutcome(outcome) {
  const result = outcome?.result;
  const details = result?.details;
  const message = (result?.content ?? []).find((c) => c?.type === "text")?.text ?? "";
  let error;
  if (typeof details?.error === "string") error = details.error;
  else if (outcome?.isError) error = message.replace(/^Error:\s*/, "") || "todo call failed";
  else if (!result) error = "todo call returned no result";
  return { error, tasks: Array.isArray(details?.tasks) ? details.tasks : undefined, message };
}

// A review todo of this extension, of `runId` when given.
export function isDispatchTodo(task, runId) {
  const meta = task?.metadata;
  return meta?.source === TODO_SOURCE && typeof meta.runId === "string" && (runId === undefined || meta.runId === runId);
}

// The id of the todo a create call made for this completion: the snapshot first, then the "Created #N" line.
export function createdTodoId(outcome, runId, completion) {
  const { error, tasks, message } = todoOutcome(outcome);
  if (error) return undefined;
  if (tasks) {
    const ids = tasks
      .filter((t) => isDispatchTodo(t, runId) && t.status === "pending" && Number.isInteger(t.id) && (completion === undefined || t.metadata.completion === completion))
      .map((t) => t.id);
    if (ids.length) return Math.max(...ids);
  }
  const match = /Created #(\d+)/.exec(message);
  return match ? Number(match[1]) : undefined;
}

// A context from an earlier extension instance throws on use, so a check that reads it must not.
function canTodo(ctx) {
  try {
    return Boolean(ctx?.executeTool) && (!ctx.tools || ctx.tools.some((t) => t.name === "todo"));
  } catch {
    return false;
  }
}

// rpiv-todo errors that mean the todo is gone, so there is nothing left to complete.
const TODO_GONE_RE = /not found|already deleted|illegal transition deleted/;

// Builds the extension. Exported separately so tests can reach the run manager and bindings.
export function createPiDispatch(pi, { manager: injected, loadRegistry: registryFor = loadRegistry, now = Date.now } = {}) {
  const bindings = new Map(); // `${cwd}::${seat}` -> agent name (sticky for this Pi session)
  const pins = new Map(); // runId -> [{ id, completion?, runDir? }] review todos of this session not yet seen completed
  const creating = new Map(); // runId -> promise of the review todo being created for its latest completion
  const clearing = new Map(); // runId -> tail of the run's clears, which run one at a time
  const turns = new Map(); // runId -> number of times steer restarted it; a newer turn supersedes a completion
  const cancelled = new Set(); // runIds the caller cancelled while live; they get no review todo
  let host; // context of the latest tool call; completions arriving later make their todo calls through it
  let recovery; // the scan for review todos left by an earlier instance (before a reload or restart)
  let closing = false;
  const polls = new Map(); // runId -> { state, count, at } of the latest status check that showed the live run

  // Counts a status check that showed the live `runs`, per run, whatever the call named (a runId,
  // an agent, or all runs), so alternating targets does not restart the count. Returns the count
  // when it is a spin poll: every run shown was seen more than POLL_LIMIT times in a row unchanged,
  // each within POLL_COOLDOWN_MS of the one before. dispatch, pair, steer, and cancel reset it.
  function spinPoll(runs) {
    const at = now();
    let count = Infinity;
    for (const run of runs) {
      const state = pollState(run);
      const prev = polls.get(run.id);
      const same = prev && prev.state === state && at - prev.at < POLL_COOLDOWN_MS;
      const entry = { state, count: same ? prev.count + 1 : 1, at };
      polls.set(run.id, entry);
      count = Math.min(count, entry.count);
    }
    return runs.length && count > POLL_LIMIT ? count : 0;
  }

  function pollGuard(runIds, count) {
    const ids = runIds.join(", ");
    return text(
      `Spin-poll guard: you have checked ${ids} ${count} times in a row, less than ${POLL_COOLDOWN_MS / 1000}s apart, and nothing changed. ` +
        "Stop calling dispatch_status. If you have no other parallel work, end your turn now with a concise status update. " +
        "A [pi-dispatch] follow-up message wakes you automatically when the run finishes.",
      { status: "spin_poll_guard", runIds, polls: count, cooldownMs: POLL_COOLDOWN_MS }
    );
  }

  const deliveries = new Set(); // completion handlers still running

  function onFinish(run) {
    const delivery = finish(run);
    deliveries.add(delivery);
    void delivery.finally(() => deliveries.delete(delivery));
  }

  // Resolves once every completion handler started so far, and any started meanwhile, has finished.
  async function delivered() {
    while (deliveries.size) await Promise.all([...deliveries]);
  }

  const manager = injected ?? new RunManager({ onFinish });
  if (injected) manager.onFinish = onFinish;

  async function todo(via, args) {
    return todoOutcome(await via.executeTool("todo", args, OWN_SIGNAL));
  }

  function addPin(runId, pin) {
    const list = pins.get(runId) ?? [];
    if (!list.some((p) => p.id === pin.id)) pins.set(runId, [...list, pin]);
  }

  // Every tool call records its context and, once per instance, adopts the pending review todos an
  // earlier instance of this session left: their pins died with it. Todos of another session, and
  // todos already started, completed, or deleted, are left alone. A failed scan is retried later.
  async function enter(ctx) {
    if (ctx) host = ctx;
    if (recovery || !canTodo(ctx)) return recovery;
    const session = sessionIdOf(ctx);
    const scan = (async () => {
      const { error, tasks } = await todo(ctx, { action: "list" });
      if (error || !tasks) throw new Error(error ?? "todo list returned no tasks");
      for (const task of tasks) {
        if (task.status !== "pending" || !isDispatchTodo(task) || !Number.isInteger(task.id)) continue;
        if (task.metadata.session !== undefined && task.metadata.session !== session) continue;
        addPin(task.metadata.runId, { id: task.id, completion: task.metadata.completion, runDir: task.metadata.runDir });
      }
    })().catch(() => {
      if (recovery === scan) recovery = undefined;
    });
    recovery = scan;
    return scan;
  }

  // A completion handler runs detached from any tool call, so it must never reject.
  async function finish(run) {
    try {
      await deliver(run);
    } catch {}
  }

  async function deliver(run) {
    const turn = turns.get(run.id) ?? 0;
    // Steer restarts a finished run, after which this completion is no longer the run's result.
    const superseded = () => run.status === "running" || (turns.get(run.id) ?? 0) !== turn;
    // A waiter that returns this run marks it delivered in the microtasks after it settles,
    // so check after a macrotask. Only a run nobody received wakes the orchestrator, and only
    // such a run that was not cancelled by the caller gets a review todo.
    await new Promise((r) => setImmediate(r));
    const wasCancelled = cancelled.delete(run.id);
    // A run the session shutdown cancelled reports to nobody: the session is going away.
    if (closing || run.delivered || superseded()) return;
    const via = host;
    let pin;
    if (canTodo(via) && !wasCancelled) {
      const creation = createTodo(run, via);
      creating.set(run.id, creation);
      pin = await creation;
      if (creating.get(run.id) === creation) creating.delete(run.id);
    }
    if (closing) return;
    // A tool call may have received or steered the run while the todo was being created.
    if (run.delivered || superseded()) {
      if (pin?.id !== undefined) await clearTodo(run.id, { waitForCreation: false, which: (p) => p === pin });
      return;
    }
    // This completion replaces earlier ones of the run whose todos are still open.
    if (pin?.id !== undefined) {
      await clearTodo(run.id, { waitForCreation: false, which: (p) => p !== pin });
      // The cleanup awaited todo calls: a tool call may have received or steered the run meanwhile.
      if (closing) return;
      if (run.delivered || superseded()) {
        await clearTodo(run.id, { waitForCreation: false, which: (p) => p === pin });
        return;
      }
    }
    const pinned = pin === undefined ? "" : `\nPinned to the todo list${pin.id === undefined ? "" : ` as #${pin.id}`}.`;
    try {
      pi.sendMessage?.(
        {
          customType: "dispatch-completion",
          content: `[pi-dispatch] ${formatRun(run)}${pinned}\n\nUse dispatch_status({ runId: "${run.id}", fullOutput: true }) for the full output.`,
          display: true,
          details: summarize(run),
        },
        { triggerTurn: true, deliverAs: "followUp" }
      );
    } catch {}
  }

  // Creates the review todo and records its pin. Resolves to the pin, or undefined if nothing was created.
  async function createTodo(run, via) {
    const completion = randomBytes(6).toString("hex");
    try {
      const outcome = await via.executeTool("todo", deliverableTodo(run, { session: sessionIdOf(via), completion }), OWN_SIGNAL);
      if (todoOutcome(outcome).error) return undefined;
      const pin = { id: createdTodoId(outcome, run.id, completion), completion, runDir: run.runDir };
      if (pin.id === undefined) recovery = undefined; // created but unidentified: the next scan finds it by its metadata
      else addPin(run.id, pin);
      return pin;
    } catch {
      return undefined;
    }
  }

  // Completes the run's pinned todos that `which` selects, taken now. By default it first waits for
  // a todo still being created for the run. Resolves to the ids it completed.
  async function clearTodo(runId, { ctx, waitForCreation = true, which = () => true } = {}) {
    if (waitForCreation) await creating.get(runId);
    const targets = (pins.get(runId) ?? []).filter(which);
    if (!targets.length) return [];
    const work = () => clearPins(runId, targets, ctx);
    const next = (clearing.get(runId) ?? Promise.resolve()).then(work, work);
    clearing.set(runId, next);
    try {
      return await next;
    } finally {
      if (clearing.get(runId) === next) clearing.delete(runId);
    }
  }

  // Each pin is checked against the current list first: a todo that is gone, no longer pending, or
  // now another task (`todo clear` restarts ids) is dropped untouched. A pending one is completed.
  // A pin stays when the list or the update fails, so a later call retries it.
  async function clearPins(runId, targets, ctx) {
    // An earlier clear of the run may have settled some of them already.
    const live = targets.filter((pin) => (pins.get(runId) ?? []).includes(pin));
    const via = canTodo(ctx) ? ctx : host;
    if (!live.length || !canTodo(via)) return [];
    const completed = [];
    const drop = new Set();
    try {
      const { error, tasks } = await todo(via, { action: "list" });
      if (error || !tasks) return [];
      for (const pin of live) {
        const task = tasks.find((t) => t.id === pin.id);
        const same = task && isDispatchTodo(task, runId) && (pin.completion === undefined || task.metadata.completion === pin.completion);
        if (!same || task.status !== "pending") {
          drop.add(pin);
          continue;
        }
        try {
          const { error: failed } = await todo(via, { action: "update", id: pin.id, status: "completed" });
          if (failed === undefined) completed.push(pin.id);
          if (failed === undefined || TODO_GONE_RE.test(failed)) drop.add(pin);
        } catch {}
      }
    } catch {
      // The list call threw: keep every pin for a retry.
    } finally {
      const rest = (pins.get(runId) ?? []).filter((p) => !drop.has(p));
      if (rest.length) pins.set(runId, rest);
      else pins.delete(runId);
    }
    return completed;
  }

  // A tool call showed the caller this finished run: it needs no follow-up and no review todo.
  async function received(run, ctx) {
    if (run.status === "running") return;
    run.delivered = true;
    await clearTodo(run.id, { ctx });
  }

  // Runs with review todos that this instance did not start, so it cannot show or wait for them.
  function orphans() {
    return [...pins].filter(([runId]) => !manager.get(runId));
  }

  function orphanNote() {
    const list = orphans();
    if (!list.length) return "";
    const items = list.map(([runId, ps]) => `${ps.map((p) => `#${p.id}`).join(", ")} (${runId})`).join("; ");
    return (
      `\n\nOpen review todos of runs started before this extension was reloaded or restarted: ${items}. ` +
      `This instance cannot show those runs; pass a runId to dispatch_status to dismiss its todo, or complete it with the todo tool.`
    );
  }

  // The caller named a run this instance did not start but that still has review todos: completing
  // them is the caller's explicit acknowledgement. Resolves to a tool result, or undefined.
  async function dismissOrphan(runId, ctx) {
    if (!runId || manager.get(runId) || !pins.has(runId)) return undefined;
    const runDir = pins.get(runId).find((p) => p.runDir)?.runDir;
    const ids = await clearTodo(runId, { ctx });
    const left = (pins.get(runId) ?? []).map((p) => `#${p.id}`);
    const record = runDir && existsSync(join(runDir, "run.json")) ? ` Its record is ${join(runDir, "run.json")}.` : "";
    const done = ids.length ? ` Completed its review todo ${ids.map((id) => `#${id}`).join(", ")}.` : "";
    const kept = left.length ? ` Could not complete ${left.join(", ")}; a later call retries.` : "";
    return text(`Run ${runId} was started before this extension was reloaded or restarted, so its state is gone.${done}${kept}${record}`, {
      status: "untracked",
      runId,
      completedTodos: ids,
    });
  }

  // Project agents are commands to spawn: only a project the host trusts may define them.
  // `trust` records why, so an unknown-agent error can say which condition failed.
  function projectRegistry(cwd, ctx) {
    if (!isAbsolute(cwd)) throw new Error("cwd must be an absolute project path");
    const realCwd = canonicalDir(cwd);
    const contextCwd = canonicalDir(ctx?.cwd ?? process.cwd());
    const hostTrust = typeof ctx?.isProjectTrusted === "function" ? ctx.isProjectTrusted() === true : undefined;
    const trusted = realCwd === contextCwd && hostTrust === true;
    return { realCwd, registry: registryFor(realCwd, { trusted }), trust: { realCwd, contextCwd, hostTrust } };
  }

  // Why the project's agents are not available, for an unknown-agent error.
  function unknownAgentReason(explicit, registry, trust) {
    const { realCwd, contextCwd, hostTrust } = trust;
    const file = registry.ignoredConfig ?? registry.configFile ?? join(realCwd, CONFIG_FILE);
    const names = configAgentNames(realCwd, file);
    const defines = names === undefined ? "" : names.includes(explicit) ? ` It defines '${explicit}'.` : ` It does not define '${explicit}' either (it defines: ${names.join(", ") || "none"}).`;
    if (registry.configFile) return ` ${file} was loaded but does not define '${explicit}'.`;
    if (!registry.ignoredConfig) {
      const elsewhere = realCwd === contextCwd ? "" : ` Pi's working directory is ${contextCwd}; pass that as cwd if the agent is defined there.`;
      return ` No ${CONFIG_FILE} exists in ${realCwd}, the only place project agents are read from.${elsewhere}`;
    }
    if (realCwd !== contextCwd) {
      return ` ${file} was not loaded because this project is not trusted: cwd ${realCwd} is not Pi's working directory ${contextCwd}, and Pi's trust covers only that directory.${defines} Start Pi in ${realCwd} and trust it there, or omit cwd.`;
    }
    const host = hostTrust === undefined ? "this Pi host does not report project trust" : "Pi reports the project as untrusted";
    return ` ${file} was not loaded because this project is not trusted (${host}).${defines} Run /trust in Pi or start it with --approve.`;
  }

  // explicit agent > sticky binding > seatDefaults > ctx.ui.select > needs_clarification
  async function resolveSeat({ seat, explicit, other, ctx, cwd, registry, trust }) {
    if (explicit) {
      if (!registry.has(explicit)) {
        return { error: `Unknown agent '${explicit}'. Known agents: ${registry.names().join(", ")}.${unknownAgentReason(explicit, registry, trust)}` };
      }
      return { agent: explicit };
    }
    const key = `${cwd}::${seat}`;
    if (bindings.has(key) && registry.has(bindings.get(key))) return { agent: bindings.get(key) };
    const fallback = registry.seatDefault(seat);
    if (fallback) return { agent: fallback };
    const candidates = registry.candidates(other);
    const labels = candidates.map((c) => `${c.name} (${c.family})${c.crossFamily ? " - cross-family, recommended" : ""}`);
    if (ctx?.hasUI && ctx.ui?.select) {
      const choice = await ctx.ui.select(`Which agent should fill the ${seat} seat?`, labels);
      const index = labels.indexOf(choice);
      if (index !== -1) {
        const agent = candidates[index].name;
        bindings.set(key, agent);
        try {
          append(defaultTeamPath(cwd), "seat_bound", { seat, agent });
        } catch {}
        return { agent };
      }
    }
    return { clarification: { seat, options: candidates } };
  }

  function clarify({ seat, options }, param) {
    const listed = options.map((o) => `- ${o.name} (${o.family})${o.crossFamily ? " - cross-family, recommended" : ""}`).join("\n");
    return text(
      `needs_clarification: no agent is bound to the '${seat}' seat and none was chosen.\nAsk the user which agent to use, then call again with ${param}: "<agent>".\nOptions:\n${listed}`,
      { status: "needs_clarification", seat, param, options }
    );
  }

  // The run a selector names: runId, else the latest live run of `agent`, else its latest run.
  // `single` (cancel, steer): with neither runId nor agent, several live runs are ambiguous, so the
  // result is { ambiguous: [ids] } instead of guessing.
  function findRun({ runId, agent }, { single = false } = {}) {
    if (runId) return manager.get(runId);
    const runs = manager.list().filter((r) => !agent || Object.values(r.seats).includes(agent));
    const live = runs.filter((r) => r.status === "running");
    if (single && !agent && live.length > 1) return { ambiguous: live.map((r) => r.id) };
    return live.at(-1) ?? runs.at(-1);
  }

  function ambiguity(ids, tool) {
    return text(
      `Error: ${ids.length} runs are live (${ids.join(", ")}); pass runId (or agent) to say which one to ${tool}.`,
      { error: "ambiguous_run", runIds: ids },
      true
    );
  }

  // Checked before any seat is resolved, so a refused directory never gets a team log.
  function refusedCwd(realCwd) {
    const err = unsafeCwd(realCwd);
    return err ? text(`Error: ${err.message}`, { error: err.code }, true) : undefined;
  }

  async function started(run, mode, _ctx, signal, label) {
    if (mode === "sync") {
      const { done } = await manager.wait(run.id, { timeoutMs: MAX_WAIT_MS, signal });
      if (done) {
        run.delivered = true;
        return text(formatRun(run), summarize(run));
      }
      return text(`${formatRun(run)}\nStill running; use dispatch_status({ runId: "${run.id}" }).`, summarize(run));
    }
    return text(
      `${label} started as ${run.id} in the background. You are not blocked.\n` +
        `- Status: dispatch_status({ runId: "${run.id}" })\n` +
        `- Steer: steer({ runId: "${run.id}", prompt: "..." })\n- Cancel: cancel({ runId: "${run.id}" })\n` +
        "You will get a [pi-dispatch] follow-up message when it finishes. Do not poll with sleep, and do not call dispatch_status in a loop: " +
        "if you have no other parallel work, end your turn and wait for the follow-up to wake you.",
      summarize(run)
    );
  }

  const Mode = Type.Optional(
    Type.Union([Type.Literal("async"), Type.Literal("sync")], { description: "'async' (default) returns at once; 'sync' waits for the run to finish." })
  );

  const SnapshotTimeout = Type.Optional(Type.Integer({
    minimum: 1, maximum: 2 ** 31 - 1,
    description: "Optional deadline in milliseconds for each snapshot and the full initial baseline preparation. Omit for no scan deadline; cancellation remains available.",
  }));

  const Worktree = Type.Optional(
    Type.Boolean({
      description:
        "Opt-in (default false). Run in a detached git worktree of HEAD outside the repository, so cwd stays untouched; untracked files matched by " +
        "<cwd>/.worktreeinclude are copied in. A worktree with changes is kept and reported; one without is removed. Requires a git repository.",
    })
  );

  const ModelHelp =
    "Model to select among the models the agent advertises (a value, name, or full model id). " +
    "If it matches none, several, or the agent cannot or does not switch to it, the run fails with model_unavailable before any prompt.";

  const ArtifactContract = Type.Optional(
    Type.Object(
      {
        name: Type.Optional(Type.String({ minLength: 1, maxLength: ARTIFACT_LIMITS.nameLength, description: `What the artifact is, e.g. 'research report' (default '${ARTIFACT_DEFAULTS.name}')` })),
        requiredSections: Type.Optional(
          Type.Array(Type.String({ minLength: 1, maxLength: ARTIFACT_LIMITS.sectionLength }), {
            maxItems: ARTIFACT_LIMITS.sections,
            description: "Markdown heading titles the artifact must contain, each with content",
          })
        ),
        maxBytes: Type.Optional(
          Type.Integer({ minimum: 1, maximum: ARTIFACT_LIMITS.maxBytes, description: `UTF-8 size limit of the artifact (default ${ARTIFACT_DEFAULTS.maxBytes}); a larger one is sent back, never truncated` })
        ),
      },
      {
        additionalProperties: false,
        description:
          "Opt-in research review. The builder must end each round with the complete artifact between the run's random <pi-artifact-…> delimiters, given in its prompt; " +
          "the reviewer gets that block (not the rest of the builder's reply) with the task, checks, and diff. " +
          "A missing, unclosed, ambiguous, oversized, or section-incomplete block goes back to the builder, and on the last round stops the run with handoff_incomplete.",
      }
    )
  );

  pi.registerTool({
    name: "dispatch",
    label: "Dispatch",
    description:
      "Run a task on one ACP agent (claude, codex, pi, goose, agy, vibe, or a configured agent) in the background. " +
      "Pass `agent`, or a `seat` whose binding is resolved by asking the user. Returns a runId. " +
      "For Gemini 4 models, delegate to `agent: \"agy\"`. For Mistral Vibe models, pass `agent: \"vibe\"` and a `model` among the models advertised by vibe-acp, without changing seat defaults. " +
      "Built-in agents start installed commands (claude-agent-acp, codex-acp, pi-acp, goose acp, agy acp, vibe-acp); the harness does not install or update them.",
    parameters: Type.Object({
      prompt: Type.String({ description: "Task instructions for the agent" }),
      cwd: Type.Optional(Type.String({ minLength: 1, description: "Absolute project directory; defaults to Pi's working directory. Never use the home directory or an ancestor." })),
      agent: Type.Optional(Type.String({ description: "Agent name from the registry" })),
      worker: Type.Optional(Type.String({ description: "Deprecated alias of agent" })),
      seat: Type.Optional(Type.String({ description: "Seat to resolve when agent is omitted (default 'worker')" })),
      model: Type.Optional(Type.String({ description: ModelHelp })),
      mcpServers: Type.Optional(
        Type.Array(Type.Union([Type.String(), Type.Record(Type.String(), Type.Unknown())]), {
          description: "Optional on-demand MCP servers for this run only (e.g. ['playwright'], ['chrome-devtools'], or ACP server objects). Avoids global MCP schema bloat.",
        })
      ),
      snapshotTimeoutMs: SnapshotTimeout,
      worktree: Worktree,
      mode: Mode,
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      await enter(ctx);
      polls.clear(); // the caller acted on its runs: count status checks afresh
      const cwd = params.cwd ?? ctx?.cwd ?? process.cwd();
      let realCwd, registry, trust;
      try {
        ({ realCwd, registry, trust } = projectRegistry(cwd, ctx));
      } catch (err) {
        return text(`Error: ${err.message}`, { error: "bad_config" }, true);
      }
      const refused = refusedCwd(realCwd);
      if (refused) return refused;
      const seat = params.seat ?? "worker";
      const resolved = await resolveSeat({ seat, explicit: params.agent ?? params.worker, ctx, cwd: realCwd, registry, trust });
      if (resolved.error) return text(`Error: ${resolved.error}`, { error: "unknown_agent" }, true);
      if (resolved.clarification) return clarify(resolved.clarification, "agent");
      let mcpServers;
      try {
        mcpServers = normalizeMcpServers(params.mcpServers);
      } catch (err) {
        return text(`Error: ${err.message}`, { error: "bad_mcp_servers" }, true);
      }
      let run;
      try {
        run = manager.startSolo({ cwd, agent: { name: resolved.agent, spec: registry.get(resolved.agent) }, task: params.prompt, model: params.model, snapshotTimeoutMs: params.snapshotTimeoutMs, mcpServers, worktree: params.worktree === true });
      } catch (err) {
        return text(`Error: ${err.message}`, { error: err.code ?? "start_failed", runId: err.runId }, true);
      }
      return started(run, params.mode ?? "async", ctx, signal, `Dispatch to ${resolved.agent}`);
    },
  });

  pi.registerTool({
    name: "pair",
    label: "Pair",
    description:
      "Run a builder/reviewer loop in the background. Each round: builder turn, deterministic checks, then a clean-room review " +
      "of the task, diff, and builder summary only. Pass `artifact` to also review a complete research artifact from the builder's reply. " +
      "Stops on approved, max_rounds, checks_failing, handoff_incomplete, oscillation_detected, or cancelled. Returns a runId.",
    parameters: Type.Object({
      task: Type.String({ description: "Task anchor given to the builder and shown to the reviewer" }),
      cwd: Type.Optional(Type.String({ minLength: 1, description: "Absolute project directory; defaults to Pi's working directory. Never use the home directory or an ancestor." })),
      builder: Type.Optional(Type.String({ description: "Agent for the builder seat" })),
      reviewer: Type.Optional(Type.String({ description: "Agent for the reviewer seat; prefer a different model family" })),
      checks: Type.Optional(
        Type.Array(
          Type.Union([
            Type.String(),
            Type.Object({ command: Type.String(), name: Type.Optional(Type.String()), timeoutMs: Type.Optional(Type.Number()) }),
          ]),
          { description: "Shell commands run in cwd after each builder turn; all must pass before review (e.g. 'npm test')" }
        )
      ),
      maxRounds: Type.Optional(Type.Integer({ minimum: 1, maximum: 10, description: "Builder turns before stopping (default 2)" })),
      builderModel: Type.Optional(Type.String({ description: `Builder seat model. ${ModelHelp}` })),
      reviewerModel: Type.Optional(Type.String({ description: `Reviewer seat model. ${ModelHelp}` })),
      mcpServers: Type.Optional(
        Type.Array(Type.Union([Type.String(), Type.Record(Type.String(), Type.Unknown())]), {
          description: "Optional on-demand MCP servers for the builder seat in this run only (e.g. ['playwright'], ['chrome-devtools']).",
        })
      ),
      artifact: ArtifactContract,
      snapshotTimeoutMs: SnapshotTimeout,
      worktree: Worktree,
      mode: Mode,
    }),
    async execute(_id, params, signal, _onUpdate, ctx) {
      await enter(ctx);
      polls.clear(); // the caller acted on its runs: count status checks afresh
      const cwd = params.cwd ?? ctx?.cwd ?? process.cwd();
      let realCwd, registry, trust;
      try {
        ({ realCwd, registry, trust } = projectRegistry(cwd, ctx));
      } catch (err) {
        return text(`Error: ${err.message}`, { error: "bad_config" }, true);
      }
      const refused = refusedCwd(realCwd);
      if (refused) return refused;
      const builder = await resolveSeat({ seat: "builder", explicit: params.builder, other: params.reviewer, ctx, cwd: realCwd, registry, trust });
      if (builder.error) return text(`Error: ${builder.error}`, { error: "unknown_agent" }, true);
      if (builder.clarification) return clarify(builder.clarification, "builder");
      const reviewer = await resolveSeat({ seat: "reviewer", explicit: params.reviewer, other: builder.agent, ctx, cwd: realCwd, registry, trust });
      if (reviewer.error) return text(`Error: ${reviewer.error}`, { error: "unknown_agent" }, true);
      if (reviewer.clarification) return clarify(reviewer.clarification, "reviewer");
      let mcpServers;
      try {
        mcpServers = normalizeMcpServers(params.mcpServers);
      } catch (err) {
        return text(`Error: ${err.message}`, { error: "bad_mcp_servers" }, true);
      }
      let run;
      try {
        run = manager.startPair({
          cwd,
          task: params.task,
          builder: { name: builder.agent, spec: registry.get(builder.agent) },
          reviewer: { name: reviewer.agent, spec: registry.get(reviewer.agent) },
          checks: params.checks ?? [],
          maxRounds: params.maxRounds ?? 2,
          builderModel: params.builderModel,
          reviewerModel: params.reviewerModel,
          mcpServers,
          snapshotTimeoutMs: params.snapshotTimeoutMs,
          artifact: params.artifact,
          worktree: params.worktree === true,
        });
      } catch (err) {
        return text(`Error: ${err.message}`, { error: err.code ?? "start_failed", runId: err.runId }, true);
      }
      return started(run, params.mode ?? "async", ctx, signal, `Pair ${builder.agent} -> ${reviewer.agent}`);
    },
  });

  pi.registerTool({
    name: "dispatch_status",
    label: "Run status",
    description: "Show background runs. Pass runId for one run and fullOutput for its complete output.",
    parameters: Type.Object({
      runId: Type.Optional(Type.String()),
      agent: Type.Optional(Type.String({ description: "Show the latest run that uses this agent" })),
      worker: Type.Optional(Type.String({ description: "Deprecated alias of agent" })),
      fullOutput: Type.Optional(Type.Boolean()),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      await enter(ctx);
      const agent = params.agent ?? params.worker;
      if (params.runId || agent) {
        const run = findRun({ runId: params.runId, agent });
        if (!run) {
          const dismissed = await dismissOrphan(params.runId, ctx);
          if (dismissed) return dismissed;
          return text(`No run found for ${params.runId ?? `agent '${agent}'`}; it has not been started yet.`, { status: "not_started" });
        }
        // A finished run is never guarded: its result is what the caller should read.
        if (run.status !== "running") polls.delete(run.id);
        else {
          const count = spinPoll([run]);
          if (count) return pollGuard([run.id], count);
        }
        await received(run, ctx);
        return text(formatRun(run, { fullOutput: params.fullOutput }), summarize(run));
      }
      const runs = manager.list();
      const untracked = orphans().map(([runId, ps]) => ({ runId, todos: ps.map((p) => p.id) }));
      if (runs.length === 0) return text(`No runs.${orphanNote()}`, { count: 0, untracked });
      // Guarded only while runs are live. A run that finished since the last check has news, so the
      // listing that shows (and delivers) it is never guarded.
      const live = manager.live();
      if (live.length === 0) polls.clear();
      else {
        const count = spinPoll(live);
        if (count && runs.every((r) => r.status === "running" || r.delivered)) return pollGuard(runs.map((r) => r.id), count);
      }
      for (const run of runs) await received(run, ctx);
      return text(`${runs.map((r) => formatRun(r)).join("\n\n")}${orphanNote()}`, { count: runs.length, live: manager.live().length, untracked });
    },
  });

  pi.registerTool({
    name: "steer",
    label: "Steer",
    description:
      "Send guidance to a run. A live builder or worker turn is interrupted and restarted with it; during review it is queued for the next builder turn. " +
      "A finished single-agent run gets a new turn on the same session. Pass runId; with agent instead, the latest live run of that agent (else its latest run) is steered. " +
      "With neither, the single live run (else the latest run) is steered, and several live runs fail with ambiguous_run.",
    parameters: Type.Object({
      prompt: Type.String({ description: "Steering instructions" }),
      runId: Type.Optional(Type.String()),
      agent: Type.Optional(Type.String({ description: "Steer the latest run that uses this agent" })),
      worker: Type.Optional(Type.String({ description: "Deprecated alias of agent" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      await enter(ctx);
      polls.clear(); // the caller acted on its runs: count status checks afresh
      const run = findRun({ runId: params.runId, agent: params.agent ?? params.worker }, { single: true });
      if (run?.ambiguous) return ambiguity(run.ambiguous, "steer");
      if (!run) return text("Error: no matching run. Use dispatch or pair first.", { error: "no_run" }, true);
      try {
        const { restarted } = await manager.steer(run.id, params.prompt);
        if (restarted) {
          turns.set(run.id, (turns.get(run.id) ?? 0) + 1);
          // Only the earlier completions' todos: a todo still being created is completed by its finish().
          await clearTodo(run.id, { ctx, waitForCreation: false });
        }
        return text(`Steering sent to ${run.id}${restarted ? " (new turn started)" : ""}.`, summarize(run));
      } catch (err) {
        return text(`Error: ${err.message}`, { error: err.code ?? "steer_failed", runId: run.id }, true);
      }
    },
  });

  pi.registerTool({
    name: "cancel",
    label: "Cancel",
    description:
      "Cancel a live run. The active turn is asked to stop; the agent is killed if it does not stop in time. Pass runId; with agent instead, the latest live run of that agent is cancelled. " +
      "With agent and no live run of it, the agent's most recent finished run is dismissed instead: nothing is stopped, and its pending review todo is completed. " +
      "With neither, the single live run is cancelled, and several live runs fail with ambiguous_run.",
    parameters: Type.Object({
      runId: Type.Optional(Type.String()),
      agent: Type.Optional(Type.String()),
      worker: Type.Optional(Type.String({ description: "Deprecated alias of agent" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      await enter(ctx);
      polls.clear(); // the caller acted on its runs: count status checks afresh
      const run = findRun({ runId: params.runId, agent: params.agent ?? params.worker }, { single: true });
      if (run?.ambiguous) return ambiguity(run.ambiguous, "cancel");
      if (!run) return (await dismissOrphan(params.runId, ctx)) ?? text("No matching run.", { cancelled: false });
      if (run.status !== "running") {
        // Cancelling a finished run dismisses it, including its review todo.
        await received(run, ctx);
        return text(`Run ${run.id} already ${run.status}.`, { cancelled: run.stopReason === "cancelled", ...summarize(run) });
      }
      await manager.cancel(run.id);
      // A run can settle with another outcome after the cancel was accepted; the reply reports what was saved.
      const stopped = run.stopReason === "cancelled";
      if (!stopped) return text(`Run ${run.id} finished ${run.status}${run.stopReason ? ` / ${run.stopReason}` : ""} before the cancel took effect.`, { cancelled: stopped, ...summarize(run) });
      // The caller cancelled the run, so it needs no review todo; the follow-up still reports how it stopped.
      cancelled.add(run.id);
      return text(`Cancelled ${run.id}.`, { cancelled: stopped, ...summarize(run) });
    },
  });

  pi.registerTool({
    name: "board",
    label: "Team board",
    description: "Read or update the human-readable team log (.pi-dispatch/team.jsonl): claim a task, set its status, record a review, or read the board.",
    parameters: Type.Object({
      action: Type.Union([Type.Literal("read"), Type.Literal("claim"), Type.Literal("status"), Type.Literal("review")]),
      taskId: Type.Optional(Type.String({ description: "Task identifier (e.g. T1, AUTH-01)" })),
      title: Type.Optional(Type.String({ description: "Task title (claim)" })),
      owner: Type.Optional(Type.String({ description: "Agent, seat, or person (claim; review author)" })),
      status: Type.Optional(Type.String({ description: "New status (status), e.g. in_progress, ready_for_review, done" })),
      note: Type.Optional(Type.String({ description: "Progress or handoff note (status)" })),
      reviewText: Type.Optional(Type.String({ description: "Review text (review)" })),
    }),
    async execute(_id, params, _signal, _onUpdate, ctx) {
      let file, doc;
      try {
        const realCwd = canonicalDir(ctx?.cwd ?? process.cwd());
        const refused = refusedCwd(realCwd);
        if (refused) return refused;
        file = defaultTeamPath(realCwd);
        doc = load(file);
      } catch (err) {
        return text(`Error: ${err.message}`, { error: "bad_state_path" }, true);
      }
      try {
        if (params.action === "claim") doc = claim(doc, { id: params.taskId, title: params.title, owner: params.owner });
        else if (params.action === "status") doc = status(doc, { id: params.taskId, status: params.status, note: params.note });
        else if (params.action === "review") doc = review(doc, { id: params.taskId, author: params.owner ?? "pi", text: params.reviewText });
      } catch (err) {
        return text(`Error: ${err.message}`, { error: "invalid_board_action" }, true);
      }
      try {
        save(file, doc);
      } catch (err) {
        return text(`Error: ${err.message}`, { error: "bad_state_path" }, true);
      }
      const state = read(doc);
      const verb = { claim: "Claimed", status: "Updated", review: "Recorded review for" }[params.action];
      return text(verb ? `${verb} ${params.taskId} in ${file}.` : `Team board (${file}):\n${JSON.stringify(state, null, 2)}`, state);
    },
  });

  // Reject stale wait calls from sessions that loaded an earlier tool list.
  pi.on?.("tool_call", async (event) => {
    if (event.toolName === "dispatch_wait") {
      return { block: true, reason: "dispatch_wait is disabled. Use dispatch_status({ runId }) for a non-blocking check; completion arrives as a follow-up." };
    }
    if (event.toolName !== "bash" || manager.live().length === 0) return undefined;
    if (!SLEEP_RE.test(String(event.input?.command ?? ""))) return undefined;
    return { block: true, reason: "pi-dispatch runs are live. Do not sleep waiting for workers. Use dispatch_status({ runId }) for a non-blocking check, or continue other work; completion arrives as a follow-up." };
  });

  pi.on?.("session_shutdown", async () => {
    closing = true;
    await manager.closeAll();
  });

  return { manager, bindings, delivered };
}

export default function piDispatch(pi) {
  createPiDispatch(pi);
}
