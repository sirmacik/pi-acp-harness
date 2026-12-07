import { randomBytes } from "node:crypto";
import { rmSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { ChangeTracker, mutatedPaths, snapshotErrors, validateSnapshotTimeout } from "./change-tracker.js";
import { freezeChecks } from "./checks.js";
import { CANCELLED_SNAPSHOT_WARNING, normalizeArtifactContract, RunController, runPair, runSolo, STOP } from "./pair-loop.js";
import { anchorRoot, canonicalDir, confinedPath, contains, safeMkdir, safeWriteFile } from "./paths.js";
import { DEFAULT_CONFIG_TIMEOUT_MS, SessionPool } from "./session-pool.js";
import { append, defaultTeamPath, prepareStateDir } from "./team-store.js";
import { createWorktree, gitCheckout, removeWorktree, worktreeChanged, worktreeChangedSync } from "./worktree.js";

const MAX_EVENTS = 200;
// How long closeAll waits for cancelled runs to settle (and clean up their worktrees).
export const CLOSE_TIMEOUT_MS = 5000;
// Bound on the scan that refreshes final.diff after a cancelled, failed, or worktree run, unless the
// run set its own snapshot deadline.
export const FINAL_SCAN_TIMEOUT_MS = 30_000;

// Outcomes of an explicit model request that let the run send its first prompt.
const MODEL_APPLIED = new Set(["selected", "already_current"]);
export const MODEL_UNAVAILABLE = "model_unavailable";

// An explicit model request the session did not end on. The run stops before any prompt.
export class ModelSelectionError extends Error {
  constructor(seat, note, status) {
    super(`${note} The run stopped before sending any prompt.`);
    this.note = note;
    this.code = MODEL_UNAVAILABLE;
    this.stopReason = MODEL_UNAVAILABLE;
    this.seat = seat;
    this.status = status;
  }
}

// The error a run in `realCwd` is refused with, or null: the home directory and its ancestors hold
// far more than one project, so no run tracks them and no harness state is written there.
export function unsafeCwd(realCwd) {
  if (!contains(realCwd, canonicalDir(homedir()))) return null;
  return Object.assign(new Error("Refusing to track the home directory or its ancestors. Choose the task's specific project directory as cwd."), { code: "unsafe_cwd" });
}

function newRunId() {
  const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
  return `run-${stamp}-${randomBytes(3).toString("hex")}`;
}

// Paths whose change status or content differs between two change lists.
function listPaths(paths) {
  return `${paths.slice(0, 10).join(", ")}${paths.length > 10 ? ", ..." : ""}`;
}

function changedSince(before, after) {
  const key = (c) => `${c.status}:${c.before}:${c.after}`;
  const was = new Map(before.map((c) => [c.path, key(c)]));
  const now = new Map(after.map((c) => [c.path, key(c)]));
  return [...new Set([...was.keys(), ...now.keys()])].filter((path) => was.get(path) !== now.get(path)).sort();
}

// Same directory, or one inside the other: edits in either show up in the other's tree.
function overlaps(a, b) {
  return contains(a, b) || contains(b, a);
}

// Owns runs, their sessions, and their records. The Pi extension is a shim over this.
export class RunManager {
  #runs = new Map();

  constructor({ pool = new SessionPool(), onFinish = () => {}, quiesce = {}, configTimeoutMs = DEFAULT_CONFIG_TIMEOUT_MS } = {}) {
    this.pool = pool;
    this.onFinish = onFinish;
    this.quiesce = quiesce;
    this.configTimeoutMs = configTimeoutMs;
  }

  get(id) {
    return this.#runs.get(id);
  }

  list() {
    return [...this.#runs.values()];
  }

  live() {
    return this.list().filter((run) => run.status === "running");
  }

  latest() {
    return this.list().at(-1);
  }

  // Every path the run touches derives from realCwd; `cwd` is kept only as the caller spelled it.
  // With `worktree`, agents and checks work in a detached worktree (workDir) and realCwd keeps
  // only the run's state.
  #create({ kind, cwd, task, seats, snapshotTimeoutMs, worktree = false }) {
    validateSnapshotTimeout(snapshotTimeoutMs);
    const id = newRunId();
    const realCwd = canonicalDir(cwd);
    const unsafe = unsafeCwd(realCwd);
    if (unsafe) throw unsafe;
    if (worktree) gitCheckout(realCwd);
    // Every later write is pinned to this directory, so a realCwd swapped for a symlink or another
    // directory after the start cannot become the run's new root.
    const root = anchorRoot(realCwd);
    const runDir = confinedPath(root, join(prepareStateDir(root), "runs", id));
    const teamFile = defaultTeamPath(root);
    safeMkdir(root, runDir);
    let tree;
    if (worktree) {
      try {
        tree = createWorktree(realCwd, id, { scratchDir: runDir });
      } catch (err) {
        rmSync(runDir, { recursive: true, force: true });
        throw err;
      }
    }
    const workDir = tree?.workDir ?? realCwd;
    const run = {
      id,
      kind,
      cwd,
      realCwd,
      root,
      workDir,
      worktree: tree,
      task,
      seats,
      runDir,
      status: "running",
      settling: false,
      stopReason: null,
      startedAt: Date.now(),
      finishedAt: null,
      events: [],
      output: "",
      result: null,
      error: null,
      waiters: 0,
      controller: new RunController(),
      tracker: new ChangeTracker({ cwd: workDir, runDir, stateRoot: root, snapshotTimeoutMs }),
      sessionKeys: [],
      notes: [...(tree?.notes ?? [])],
      delivered: false,
      teamFile,
    };
    this.#runs.set(id, run);
    this.#log(run, "run_started", { kind, task, seats, ...(tree ? { worktree: tree.path } : {}) });
    return run;
  }

  #log(run, type, fields = {}) {
    try {
      append(run.teamFile, type, { runId: run.id, ...fields }, { root: run.root });
    } catch (err) {
      // The run goes on without its team log; ELOOP means the final entry is a symlink, which is never followed.
      addNote(run, `The team log ${run.teamFile} could not be appended to (${err?.code ?? err?.message ?? err}); this run's events are missing from it. It must be a regular file, not a symlink.`);
    }
  }

  #event(run, event) {
    run.events.push(event);
    if (run.events.length > MAX_EVENTS) run.events.splice(0, run.events.length - MAX_EVENTS);
    if (event.type === "verdict" || (event.type === "state" && event.repeated) || (event.type === "handoff" && event.status !== "complete")) {
      const { type, at: _at, ...fields } = event;
      this.#log(run, "run_round", { step: type, ...fields });
    }
  }

  #settle(run, promise) {
    run.settling = false;
    run.promise = promise.then(
      (result) => ({ status: "finished", result }),
      (err) => ({ status: "failed", err })
    ).then(async (outcome) => {
      run.settling = true;
      try {
        if (outcome.status === "finished") {
          run.result = outcome.result;
          run.stopReason = outcome.result.stopReason;
          if (outcome.result.approvalInvalidated) run.error = outcome.result.error ?? "The approval was withdrawn.";
        } else {
          run.error = outcome.err.message;
          run.errorCode = outcome.err.code === MODEL_UNAVAILABLE ? outcome.err.code : undefined;
          run.stopReason = outcome.err.stopReason ?? "error";
        }
        this.#refreshModels(run);
        if (run.kind === "pair") await Promise.all(run.sessionKeys.map((key) => this.pool.release(key, { wait: true })));
        const finalChanges = await this.#finalChanges(run, outcome);
        await this.#settleWorktree(run, finalChanges);
        await this.#verifyKeptWorktree(run);
        // WARN: checked after settlement's last await and before the outcome is published, so a cancel
        // accepted at any point while settlement awaited never ends as an approval.
        if (run.stopReason === STOP.APPROVED && run.controller.signal.aborted) this.#cancelApproval(run);
        run.finishedAt = Date.now();
        run.status = outcome.status;
        // WARN: appended before run.json is written, so a note that this append failed is saved there.
        this.#log(run, "run_finished", { stopReason: run.stopReason, error: run.error ?? undefined });
        try {
          safeWriteFile(run.root, join(run.runDir, "run.json"), `${JSON.stringify(summarize(run, { full: true }), null, 2)}\n`);
        } catch {}
        try {
          this.onFinish(run);
        } catch {}
      } finally {
        run.settling = false;
      }
    });
    return run;
  }

  // Rewrites final.diff on every settle, so after a steer an earlier turn's diff never stands in
  // for this one. A completed turn's diff comes from its verified snapshot. A cancelled or failed
  // turn may have changed files after its last snapshot, a kept worktree is what the caller
  // reviews, and an approval covers only the state the reviewer approved, so those get a fresh,
  // bounded scan; when it fails or cannot read everything, the stale final.diff is removed and an
  // approval is withdrawn. Resolves to the changes written; undefined when there are none.
  async #finalChanges(run, outcome) {
    if (!run.tracker.started || run.worktree?.status === "removed") return;
    const fresh = Boolean(run.worktree) || outcome.status === "failed" || run.stopReason === "error" || run.stopReason === "cancelled" || run.stopReason === STOP.APPROVED;
    let changes = run.result?.changes ?? run.tracker.changesCached();
    if (fresh) {
      const where = run.worktree ? "the worktree" : "the working directory";
      // An approval covers the reviewed state only; the whole tree must still hold exactly it, so a
      // path created after the approval scan voids it as well as an edit to a reviewed one.
      const approved = run.stopReason === STOP.APPROVED ? run.result.changes : null;
      // Only an approval is cancellable here: a cancelled run's signal has already aborted.
      const signal = approved ? run.controller.signal : undefined;
      try {
        changes = await run.tracker.changesAsync({ timeoutMs: run.tracker.snapshotTimeoutMs ?? FINAL_SCAN_TIMEOUT_MS, fresh: true, signal });
        const unread = run.tracker.incomplete;
        if (unread.length) throw new Error(`could not read ${unread.slice(0, 5).join("; ")}`);
      } catch (err) {
        try {
          run.tracker.removeRunFile("final.diff");
        } catch {}
        if (approved && signal.aborted) {
          this.#cancelApproval(run, "final.diff was removed");
          return;
        }
        run.changes = undefined;
        if (run.result) run.result.changes = undefined;
        addNote(run, `The final scan of ${where} failed (${err.message}); final.diff was removed, and changed files may be incomplete.`, { turn: true });
        if (approved) this.#voidApproval(run, `the final scan of ${where} could not verify the approved state (${err.message})`);
        return;
      }
      const drifted = approved ? changedSince(approved, changes) : [];
      if (drifted.length) this.#voidApproval(run, `${where} changed after the reviewer approved it: ${drifted.slice(0, 10).join(", ")}${drifted.length > 10 ? ", ..." : ""}`);
      run.changes = changes;
      if (run.result) {
        run.result.changes = changes;
        if (run.result.warnings) run.result.warnings = run.result.warnings.filter((w) => w !== CANCELLED_SNAPSHOT_WARNING);
      }
    }
    try {
      let diff;
      if (run.stopReason === STOP.APPROVED) {
        // WHY: the diff rereads the files; an edit after the verifying scan must not appear in an
        // approved run's final.diff, so every read is checked against that scan.
        const timeoutMs = run.tracker.snapshotTimeoutMs ?? FINAL_SCAN_TIMEOUT_MS;
        const verifiedSnapshot = run.tracker.lastSnapshot;
        const signal = run.controller.signal;
        const verified = await run.tracker.verifiedDiff({ changes, snapshot: verifiedSnapshot, timeoutMs, signal });
        diff = verified.text;
        const mismatch = verified.mismatched.length ? `the content read for final.diff differs from the verified final scan: ${listPaths(verified.mismatched)}` : null;
        // WHY: verifiedDiff reads only the listed paths and awaits; a path created meanwhile is in
        // neither, so the whole tree is scanned again once the diff is rendered.
        const where = run.worktree ? "the worktree" : "the working directory";
        let after;
        try {
          after = await run.tracker.snapshotAsync({ timeoutMs, fresh: true, signal });
          const unread = snapshotErrors(after);
          if (unread.length) throw new Error(`could not read ${unread.slice(0, 5).join("; ")}`);
        } catch (err) {
          if (signal.aborted) {
            try {
              run.tracker.removeRunFile("final.diff");
            } catch {}
            this.#cancelApproval(run, "final.diff was removed");
            return;
          }
          this.#voidApproval(run, mismatch ?? `the scan of ${where} after final.diff was rendered could not verify the approved state (${err.message})`);
          try {
            run.tracker.removeRunFile("final.diff");
          } catch {}
          run.changes = undefined;
          if (run.result) run.result.changes = undefined;
          addNote(run, `The final scan of ${where} failed (${err.message}); final.diff was removed, and changed files may be incomplete.`, { turn: true });
          return;
        }
        const drifted = mutatedPaths(verifiedSnapshot, after);
        if (mismatch) this.#voidApproval(run, mismatch);
        else if (drifted.length) this.#voidApproval(run, `${where} changed after the reviewer approved it: ${listPaths(drifted)}`);
        // The run is no longer approved, so its outputs show the tree as the last complete scan saw it.
        if (mismatch || drifted.length) {
          changes = run.tracker.changes(after);
          run.changes = changes;
          run.result.changes = changes;
          diff = run.tracker.diff({ changes });
        }
      } else {
        diff = run.tracker.diff({ changes });
      }
      run.tracker.writeRunFile("final.diff", diff);
    } catch (err) {
      try {
        run.tracker.removeRunFile("final.diff");
      } catch {}
      if (run.stopReason === STOP.APPROVED && run.controller.signal.aborted) this.#cancelApproval(run, "final.diff was removed");
      else if (run.stopReason === STOP.APPROVED) {
        this.#voidApproval(run, `final.diff could not be verified against the final scan (${err?.message ?? err})`);
        run.changes = undefined;
        if (run.result) run.result.changes = undefined;
      }
    }
    return changes;
  }

  #cancelApproval(run, detail) {
    run.stopReason = STOP.CANCELLED;
    run.result.stopReason = STOP.CANCELLED;
    addNote(run, `The run was cancelled while its approval was being settled, so it is not reported approved${detail ? `; ${detail}` : ""}. Review the files before using them.`, { turn: true });
  }

  #voidApproval(run, why) {
    run.stopReason = "error";
    run.error = `The approval was withdrawn: ${why}. Review the files again before using them.`;
    run.result.stopReason = "error";
    run.result.approvalInvalidated = true;
    addNote(run, run.error, { turn: true });
  }

  // Keeps a worktree that holds work for the caller to inspect, and removes one that holds none,
  // including its git metadata. The decision checks the whole worktree through git, not the change
  // tracker: the tracker sees only cwd's part of it and skips directories such as node_modules.
  // A worktree whose state cannot be read is kept: losing work is worse than leaving a directory.
  async #settleWorktree(run, finalChanges) {
    const tree = run.worktree;
    if (!tree || (tree.status !== "active" && tree.status !== "kept")) return;
    let changed = true;
    try {
      changed = await worktreeChanged(tree);
    } catch {}
    // closeAll may have removed it meanwhile.
    if (tree.status === "removed") return;
    if (changed) {
      tree.status = "kept";
      if (finalChanges?.length === 0) addNote(run, `The worktree holds changes that final.diff does not show (outside cwd or in a skipped directory); inspect them with \`git -C ${tree.path} status --ignored\`.`, { turn: true });
      return;
    }
    // Its sessions run in the directory about to go away.
    await Promise.all(run.sessionKeys.map((key) => this.pool.release(key, { wait: true })));
    removeWorktree(tree);
    this.#log(run, "worktree_removed", { path: tree.path, status: tree.status });
  }

  // After settling a kept worktree (which awaits git), make a fresh verified snapshot the last await
  // before publishing STOP.APPROVED so edits during worktree settlement cannot slip through.
  async #verifyKeptWorktree(run) {
    if (!run.worktree || run.stopReason !== STOP.APPROVED) return;
    if (run.worktree.status === "removed") {
      if (run.changes?.length) {
        this.#voidApproval(run, "the worktree changed after the reviewer approved it");
        run.changes = [];
        if (run.result) run.result.changes = [];
        try { run.tracker.writeRunFile("final.diff", ""); } catch {}
      }
      return;
    }
    if (run.worktree.status !== "kept") return;
    const signal = run.controller.signal;
    if (signal.aborted) {
      try { run.tracker.removeRunFile("final.diff"); } catch {}
      this.#cancelApproval(run, "final.diff was removed");
      return;
    }
    const timeoutMs = run.tracker.snapshotTimeoutMs ?? FINAL_SCAN_TIMEOUT_MS;
    const before = run.tracker.lastSnapshot;
    let after;
    try {
      after = await run.tracker.snapshotAsync({ timeoutMs, fresh: true, signal });
      const unread = snapshotErrors(after);
      if (unread.length) throw new Error(`could not read ${unread.slice(0, 5).join("; ")}`);
    } catch (err) {
      try { run.tracker.removeRunFile("final.diff"); } catch {}
      if (signal.aborted) {
        this.#cancelApproval(run, "final.diff was removed");
        return;
      }
      this.#voidApproval(run, `the final scan of the worktree could not verify the approved state (${err.message})`);
      run.changes = undefined;
      if (run.result) run.result.changes = undefined;
      addNote(run, `The final scan of the worktree failed (${err.message}); final.diff was removed, and changed files may be incomplete.`, { turn: true });
      return;
    }
    const drifted = before ? mutatedPaths(before, after) : [];
    if (!before || drifted.length) {
      this.#voidApproval(run, drifted.length ? `the worktree changed after the reviewer approved it: ${listPaths(drifted)}` : "the worktree state before settlement was missing");
      const changes = run.tracker.changes(after);
      run.changes = changes;
      if (run.result) run.result.changes = changes;
      try {
        run.tracker.writeRunFile("final.diff", run.tracker.diff({ changes }));
      } catch {
        try { run.tracker.removeRunFile("final.diff"); } catch {}
      }
    }
  }

  async #open(run, seat, key, agent, policy, model, mcpServers = []) {
    // Record the key first so a half-opened pair still releases both sessions.
    if (!run.sessionKeys.includes(key)) run.sessionKeys.push(key);
    run.seatKeys = { ...run.seatKeys, [seat]: key };
    const mcpKey = mcpServers.length ? JSON.stringify(mcpServers) : "";
    const existing = this.pool.get?.(key);
    // envCwd: an agy reads its gateway settings from the project's .envrc, which a worktree may lack.
    const notes = [];
    const session = await this.pool.acquire(key, agent.spec, run.workDir, { permissionPolicy: policy, signal: run.controller.signal, mcpServers, mcpKey, envCwd: run.realCwd, notes });
    for (const note of notes) addNote(run, note);
    // The pool may replace a live session whose MCP servers or agy environment no longer match.
    const reused = Boolean(existing && session === existing);
    session.setPermissionPolicy?.(policy);
    const mode = session.modeOutcome;
    if (mode && mode.status !== "selected" && mode.status !== "already_current") {
      const why = mode.error ?? mode.reason ?? mode.status;
      addNote(run, `${agent.name} (${seat}) was not switched to ${mode.requested} mode (${why}); the review policy still refuses its write requests.`);
    }
    await this.#applyModel(run, seat, key, agent.name, session, model, reused);
    return session;
  }

  // Applies an explicit model request to a session before any prompt and records the outcome.
  // Throws ModelSelectionError when the session does not end on the requested model. The session
  // is closed when this run opened it or a change request may have altered it; an earlier run's
  // session that nothing changed stays open for that run.
  async #applyModel(run, seat, key, agentName, session, model, reused) {
    let outcome;
    if (model) {
      try {
        outcome = (await session.configureModel?.(model, { signal: run.controller.signal, timeoutMs: this.configTimeoutMs })) ??{ requested: model, status: "unsupported", reason: "no_model_api" };
      } catch (err) {
        outcome = { requested: model, status: "failed", error: err?.message ?? String(err) };
      }
    } else {
      outcome = { requested: null, status: "not_requested", ...modelStateOf(session) };
    }
    run.models = { ...run.models, [seat]: { agent: agentName, ...outcome } };
    if (model && !MODEL_APPLIED.has(outcome.status)) {
      if (!reused || outcome.status === "failed" || outcome.status === "not_applied") this.pool.release(key);
      throw new ModelSelectionError(seat, modelNote(seat, agentName, outcome), outcome.status);
    }
  }

  // Refreshes each seat's reported model from its session, for example after a turn reported one.
  #refreshModels(run) {
    for (const [seat, key] of Object.entries(run.seatKeys ?? {})) {
      const record = run.models?.[seat];
      const session = this.pool.get(key);
      if (record && session) Object.assign(record, modelStateOf(session));
    }
  }

  // agent: { name, spec }. Reuses one live session per agent and cwd so finished runs can be steered.
  // A paired run owns its working directory and every directory above or below it: other runs'
  // edits would leak into its diff and state hash. Paths are compared after resolving symlinks.
  // A worktree run works in a fresh directory of its own, so it neither waits for nor blocks cwd.
  #cwdBusy(cwd, { exclusive }) {
    const real = canonicalDir(cwd);
    return this.live().find((r) => overlaps(r.workDir, real) && (exclusive || r.kind === "pair"));
  }

  startSolo({ cwd, agent, task, model, snapshotTimeoutMs, mcpServers = [], worktree = false }) {
    let key = `solo:${agent.name}@${canonicalDir(cwd)}`;
    if (!worktree) {
      const busy = this.live().find((r) => r.sessionKeys.includes(key));
      if (busy) throw Object.assign(new Error(`Agent '${agent.name}' is busy with ${busy.id}`), { code: "worker_busy", runId: busy.id });
      const pair = this.#cwdBusy(cwd, { exclusive: false });
      if (pair) throw Object.assign(new Error(`Paired run ${pair.id} owns ${cwd}`), { code: "cwd_busy", runId: pair.id });
    }
    const run = this.#create({ kind: "solo", cwd, task, seats: { worker: agent.name }, snapshotTimeoutMs, worktree });
    if (worktree) key = `solo:${agent.name}@${run.workDir}`;
    run.sessionKeys.push(key);
    return this.#settle(run, this.#solo(run, key, agent, task, model, mcpServers));
  }

  async #solo(run, key, agent, task, model, mcpServers) {
    let session;
    try {
      session = await this.#open(run, "worker", key, agent, "allow", model, mcpServers);
    } catch (err) {
      if (run.controller.cancelled) return { stopReason: "cancelled", text: "", step: null, changes: [] };
      throw err;
    }
    run.sessionId = session.sessionId;
    run.boundSession = session;
    const result = await runSolo({ task, session, tracker: run.tracker, controller: run.controller, quiesce: this.quiesce });
    run.output += result.text;
    return result;
  }

  // builder/reviewer: { name, spec }. Each pair run gets fresh sessions, so the reviewer starts clean.
  // artifact: optional research-artifact contract (see normalizeArtifactContract). Omitted, the
  // review packet is the code-pair clean-room packet.
  startPair({ cwd, builder, reviewer, task, checks = [], maxRounds = 2, builderModel, reviewerModel, snapshotTimeoutMs, artifact, mcpServers = [], worktree = false }) {
    const frozen = freezeChecks(checks);
    if (!Number.isInteger(maxRounds) || maxRounds < 1) throw new Error("maxRounds must be a positive integer");
    let contract;
    try {
      contract = normalizeArtifactContract(artifact);
    } catch (err) {
      throw Object.assign(err, { code: "invalid_artifact" });
    }
    const busy = !worktree && this.#cwdBusy(cwd, { exclusive: true });
    if (busy) throw Object.assign(new Error(`Run ${busy.id} is live in ${cwd}; a paired run needs the directory to itself`), { code: "cwd_busy", runId: busy.id });
    const run = this.#create({ kind: "pair", cwd, task, seats: { builder: builder.name, reviewer: reviewer.name }, snapshotTimeoutMs, worktree });
    run.checks = frozen;
    run.maxRounds = maxRounds;
    run.artifactContract = contract;
    return this.#settle(run, this.#pair(run, builder, reviewer, { builderModel, reviewerModel, mcpServers }));
  }

  async #pair(run, builder, reviewer, { builderModel, reviewerModel, mcpServers }) {
    // allSettled: if one open fails, wait for the other so the release at settle catches it.
    const opened = await Promise.allSettled([
      this.#open(run, "builder", `${run.id}:builder`, builder, "allow", builderModel, mcpServers),
      this.#open(run, "reviewer", `${run.id}:reviewer`, reviewer, "review", reviewerModel),
    ]);
    const failures = opened.filter((o) => o.status === "rejected").map((o) => o.reason);
    if (failures.length) {
      if (run.controller.cancelled) return { stopReason: "cancelled", rounds: [], changes: [], warnings: [] };
      // Both seats can fail model selection; report both, not only the first.
      const models = failures.filter((err) => err instanceof ModelSelectionError);
      if (models.length > 1) throw new ModelSelectionError(models[0].seat, models.map((err) => err.note).join(" "), models[0].status);
      throw failures.find((err) => !(err instanceof ModelSelectionError)) ?? failures[0];
    }
    const [builderSession, reviewerSession] = opened.map((o) => o.value);
    const result = await runPair({
      task: run.task,
      builder: builderSession,
      reviewer: reviewerSession,
      tracker: run.tracker,
      checks: run.checks,
      maxRounds: run.maxRounds,
      artifact: run.artifactContract,
      controller: run.controller,
      quiesce: this.quiesce,
      onEvent: (event) => this.#event(run, event),
    });
    run.output = result.output;
    return result;
  }

  // Waits for a run up to timeoutMs. Returns { done, run }.
  async wait(id, { timeoutMs = 300_000, signal } = {}) {
    const run = this.#runs.get(id);
    if (!run) throw new Error(`Unknown run: ${id}`);
    if (run.status !== "running") return { done: true, run };
    if (signal?.aborted) return { done: false, run };
    run.waiters++;
    let timer;
    let onAbort;
    try {
      const outcome = await Promise.race([
        run.promise.then(() => "done"),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve("timeout"), timeoutMs);
        }),
        new Promise((resolve) => {
          onAbort = () => resolve("aborted");
          signal?.addEventListener("abort", onAbort, { once: true });
        }),
      ]);
      return { done: outcome === "done", run };
    } finally {
      run.waiters--;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  async cancel(id) {
    const run = this.#runs.get(id);
    if (!run) throw new Error(`Unknown run: ${id}`);
    if (run.status !== "running") return run;
    await run.controller.cancel();
    await run.promise;
    return run;
  }

  // Steers a live run; a finished solo run gets a new turn on its still-open session.
  async steer(id, text) {
    const run = this.#runs.get(id);
    if (!run) throw new Error(`Unknown run: ${id}`);
    // Wait for any active finalization/teardown before reading terminal state or restarting.
    while (run.settling) await run.promise;
    if (run.status === "running") {
      await run.controller.steer(text);
      return { run, restarted: false };
    }
    if (run.kind !== "solo") throw new Error(`Run ${id} is ${run.status}; start a new pair run instead`);
    // Its model was never selected and no prompt ran; a new turn would run on whatever model the
    // session has, which is the fallback an explicit request rules out.
    if (run.stopReason === MODEL_UNAVAILABLE) {
      throw Object.assign(new Error(`Run ${id} stopped with ${MODEL_UNAVAILABLE} before any prompt, so it cannot be steered; dispatch again with an available model`), { code: MODEL_UNAVAILABLE });
    }
    const key = run.sessionKeys[0];
    const session = run.boundSession;
    this.#checkOwned(run, session);
    const envNotes = [];
    const stale = await this.pool.envStale?.(key, { notes: envNotes });
    // WARN: another run may have taken the session during the lookup. Everything from this check
    // to the restart below is synchronous, so no run can take it in between.
    this.#checkOwned(run, session);
    if (stale) {
      this.pool.release(key);
      throw Object.assign(new Error(`The agy gateway environment for ${id} changed (.envrc or its direnv approval), so its session was closed; dispatch again`), { code: "env_changed" });
    }
    // Notes about the previous turn's settlement would describe this one once it is clean.
    run.notes = run.notes.filter((note) => !run.turnNotes?.includes(note));
    run.turnNotes = [];
    for (const note of envNotes) addNote(run, note);
    Object.assign(run, { status: "running", settling: false, stopReason: null, finishedAt: null, result: null, changes: undefined, error: null, errorCode: undefined, delivered: false, controller: new RunController() });
    // A kept worktree is live again: if this turn leaves it clean, closeAll may remove it.
    if (run.worktree?.status === "kept") run.worktree.status = "active";
    this.#log(run, "run_steered", { text });
    const requested = run.models?.worker?.requested;
    this.#settle(
      run,
      (async () => {
        // A later run may have switched the shared session to another model: select this run's
        // explicit model again, or fail before the prompt. The run is live meanwhile, so no other
        // run can take the session.
        if (requested) {
          try {
            await this.#applyModel(run, "worker", key, run.seats.worker, session, requested, true);
          } catch (err) {
            if (run.controller.cancelled) return { stopReason: "cancelled", text: "", step: null, changes: run.tracker.changesCached(), warnings: [] };
            throw err;
          }
        }
        const result = await runSolo({ task: text, session, tracker: run.tracker, controller: run.controller, quiesce: this.quiesce });
        run.output += `\n\n[steer]\n${result.text}`;
        return result;
      })()
    );
    return { run, restarted: true };
  }

  // Throws unless `session` is still the live pooled session under the run's key and no live run
  // uses it or the run's directory: only the session this run ran on carries its conversation, and
  // a session another run is using must not be steered or closed.
  #checkOwned(run, session) {
    const key = run.sessionKeys[0];
    const current = this.pool.get(key);
    if (session && current === session) {
      const holder = this.live().find((r) => r.sessionKeys.includes(key));
      if (holder) throw new Error(`The session for ${run.id} is now used by ${holder.id}; steer that run instead`);
      const pair = !run.worktree && this.#cwdBusy(run.cwd, { exclusive: false });
      if (pair) throw new Error(`Paired run ${pair.id} owns ${run.cwd}`);
      return;
    }
    if (!session || !current) throw Object.assign(new Error(`The session for ${run.id} is closed; dispatch again`), { code: "session_closed" });
    const envChanged = (session.envKey ?? "") !== (current.envKey ?? "");
    const why = envChanged ? "its agy gateway environment changed" : "another run replaced it";
    throw Object.assign(new Error(`The session for ${run.id} was closed because ${why}; dispatch again`), { code: envChanged ? "env_changed" : "session_replaced" });
  }

  // Cancelling aborts session startups and running checks; closing the pool ends the turns. Waits
  // up to timeoutMs for the runs to settle, so their worktrees are kept or removed before the
  // process exits; past that, an active worktree without changes is removed synchronously.
  async closeAll({ timeoutMs = CLOSE_TIMEOUT_MS } = {}) {
    const live = this.live();
    for (const run of live) run.controller.cancel().catch(() => {});
    this.pool.closeAll();
    if (!live.length) return;
    let timer;
    const settled = await Promise.race([
      Promise.allSettled(live.map((run) => run.promise)).then(() => true),
      // Not unref'd: at shutdown this timer is what keeps the process alive for the wait.
      new Promise((resolve) => {
        timer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
    clearTimeout(timer);
    if (settled) return;
    for (const run of live) {
      const tree = run.worktree;
      if (tree?.status !== "active") continue;
      let changed = true;
      try {
        changed = worktreeChangedSync(tree);
      } catch {}
      if (!changed) removeWorktree(tree);
    }
  }
}

// turn: the note describes one settlement, so a steer that starts a new turn drops it.
function addNote(run, note, { turn = false } = {}) {
  if (!run.notes.includes(note)) run.notes.push(note);
  if (turn) (run.turnNotes ??= []).push(note);
}

function modelStateOf(session) {
  try {
    return session.modelState?.() ?? {};
  } catch {
    return {};
  }
}

// "opus (Opus 5.5)" from an advertised choice.
export function choiceLabel(choice) {
  if (!choice) return "unknown";
  const labels = [...new Set([choice.name, choice.description].filter((l) => l && l !== choice.value))];
  return labels.length ? `${choice.value} (${labels.join("; ")})` : choice.value;
}

function stays(outcome) {
  const parts = [];
  if (outcome.current) parts.push(`it reports ${choiceLabel(outcome.current)} as its current model`);
  if (outcome.observed) parts.push(`its last turn reported running ${outcome.observed}`);
  return parts.length ? ` The session was not changed: ${parts.join("; ")}.` : " The session was not changed.";
}

// A run note for a model request that did not end on the requested model; null when it did.
export function modelNote(seat, agent, outcome) {
  const who = `${agent} (${seat})`;
  const req = `'${outcome.requested}'`;
  const listed = (outcome.advertised ?? []).map(choiceLabel).join(", ");
  switch (outcome.status) {
    case "selected":
    case "already_current":
      return null;
    case "no_match":
      return `Model ${req} was not applied to ${who}: it matches none of the advertised model choices (${listed || "none"}).${stays(outcome)}`;
    case "ambiguous":
      return `Model ${req} was not applied to ${who}: it matches several advertised choices (${outcome.candidates.map(choiceLabel).join(", ")}); pass one of their values.${stays(outcome)}`;
    case "unsupported":
      if (outcome.reason === "legacy_models_only") {
        return `Model ${req} matches ${choiceLabel(outcome.target)}, but ${who} lists models only in the legacy session/new 'models' field, which this ACP client cannot change.${stays(outcome)}`;
      }
      return `Model ${req} was not applied to ${who}: the agent advertises no model option.${stays(outcome)}`;
    case "not_applied":
      return `Model ${req} resolved to ${choiceLabel(outcome.target)} and ${who} accepted the request, but it still reports ${choiceLabel(outcome.current)} as current.`;
    case "failed":
      return `Selecting model ${req}${outcome.target ? ` (${choiceLabel(outcome.target)})` : ""} on ${who} failed: ${outcome.error}.${stays(outcome)}`;
    default:
      return `Model ${req} on ${who}: ${outcome.status}.`;
  }
}

// One line per seat for status output: what was requested, what the agent reports, what ran.
export function describeModels(models, seatOrder = []) {
  if (!models) return [];
  const rank = (seat) => (seatOrder.includes(seat) ? seatOrder.indexOf(seat) : seatOrder.length);
  const entries = Object.entries(models).sort(([a], [b]) => rank(a) - rank(b));
  return entries.map(([seat, m]) => {
    const parts = [];
    if (m.requested) parts.push(`requested ${m.requested}: ${(m.status ?? "unknown").replace("_", " ")}${m.target ? ` ${choiceLabel(m.target)}` : ""}`);
    if (m.current) parts.push(`agent reports ${choiceLabel(m.current)}`);
    if (m.observed) parts.push(`last turn ran ${m.observed}`);
    if (!parts.length) parts.push("agent reports no model");
    return `${seat}=${m.agent}: ${parts.join("; ")}`;
  });
}

// The artifact's identity without its content; the content stays in run.result and the output.
function artifactMeta({ name, round, bytes, sha256 }) {
  return { name, round, bytes, sha256 };
}

// JSON-safe view of a run.
export function summarize(run, { full = false } = {}) {
  const result = run.result;
  return {
    id: run.id,
    kind: run.kind,
    status: run.status,
    stopReason: run.stopReason,
    seats: run.seats,
    task: run.task,
    cwd: run.cwd,
    runDir: run.runDir,
    startedAt: new Date(run.startedAt).toISOString(),
    finishedAt: run.finishedAt ? new Date(run.finishedAt).toISOString() : null,
    error: run.error,
    errorCode: run.errorCode,
    approvalInvalidated: result?.approvalInvalidated ? true : undefined,
    artifactContract: run.artifactContract ?? undefined,
    handoff: result?.handoff,
    artifact: result?.artifact ? artifactMeta(result.artifact) : undefined,
    rounds: result?.rounds ?? undefined,
    verdict: result?.verdict ?? undefined,
    step: result?.step ?? undefined,
    changedFiles: (result?.changes ?? run.changes)?.map((c) => `${c.status} ${c.path}`),
    warnings: result?.warnings,
    notes: run.notes.length ? run.notes : undefined,
    worktree: run.worktree ? { path: run.worktree.path, workDir: run.worktree.workDir, base: run.worktree.base, status: run.worktree.status, copiedFiles: run.worktree.copied.length } : undefined,
    models: run.models,
    oscillation: result?.oscillation,
    checks: result?.checks?.results?.map(({ command, passed, exitCode, timedOut }) => ({ command, passed, exitCode, timedOut })),
    lastEvent: run.events.at(-1),
    ...(full ? { output: run.output, events: run.events } : {}),
  };
}
