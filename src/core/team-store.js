import { existsSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { confinedPath, rootPath, safeAppendFile, safeMkdir, safeWriteFile } from "./paths.js";

export const TEAM_FILE = "team.jsonl";
export const STATE_DIR = ".pi-dispatch";

// `<cwd>/team.jsonl` when one already exists there, else `<cwd>/.pi-dispatch/team.jsonl`.
// Either way the path may not lead outside cwd through a symlink. `cwd` may be an anchored root.
export function defaultTeamPath(cwd = process.cwd()) {
  const inCwd = join(rootPath(cwd), TEAM_FILE);
  let present = false;
  try {
    present = Boolean(lstatSync(inCwd));
  } catch {}
  return confinedPath(cwd, present ? inCwd : join(rootPath(cwd), STATE_DIR, TEAM_FILE));
}

// Creates `<cwd>/.pi-dispatch` with a `.gitignore` that ignores everything in it, so run
// baselines, diffs, and logs are never staged by accident. An existing `.gitignore` is kept.
export function prepareStateDir(cwd) {
  const spelled = join(rootPath(cwd), STATE_DIR);
  const dir = safeMkdir(cwd, spelled);
  try {
    // `dir` is resolved; when cwd is spelled through a symlink (macOS /var), only `spelled` is under it.
    safeWriteFile(cwd, join(spelled, ".gitignore"), "*\n", { exclusive: true });
  } catch (err) {
    if (err.code !== "EEXIST") throw err;
  }
  return dir;
}

// `ts` and `type` lead each line and cannot be overridden by fields.
function event(type, { ts: _ts, type: _type, ...fields }) {
  return { ts: new Date().toISOString(), type, ...fields };
}

function required(fields, names, action) {
  for (const name of names) {
    if (fields[name] === undefined || fields[name] === null || fields[name] === "") throw new Error(`${action} needs ${name}`);
  }
}

// A document is the append-only event list plus how many events are already on disk.
export function load(file) {
  if (!existsSync(file)) return { events: [], persisted: 0, invalidLines: 0 };
  const events = [];
  let invalidLines = 0;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed.type === "string") events.push(parsed);
      else invalidLines++;
    } catch {
      invalidLines++;
    }
  }
  return { events, persisted: events.length, invalidLines };
}

// Appends lines to the log; the file and, for `<cwd>/.pi-dispatch/team.jsonl`, the state directory
// are checked against symlinks out of cwd right before the write. `root`, an anchored cwd, keeps
// the appends in the directory it was anchored to; without it cwd is derived from `file`.
function appendLines(file, lines, root) {
  const dir = dirname(file);
  const stateLog = basename(dir) === STATE_DIR;
  root ??= stateLog ? dirname(dir) : dir;
  if (stateLog) prepareStateDir(root);
  else if (typeof root === "string") mkdirSync(dir, { recursive: true });
  safeAppendFile(root, file, lines, { terminate: true });
}

// Appends only the events added since load, so concurrent writers do not overwrite each other.
// A partial last line is ended first, so it stays one invalid line instead of swallowing the next event.
export function save(file, doc) {
  const pending = doc.events.slice(doc.persisted);
  if (pending.length) appendLines(file, pending.map((e) => `${JSON.stringify(e)}\n`).join(""));
  return { ...doc, persisted: doc.events.length };
}

export function record(doc, type, fields = {}) {
  return { ...doc, events: [...doc.events, event(type, fields)] };
}

// Writes one event without reading the log, so its cost does not grow with the log. Returns it.
export function append(file, type, fields = {}, { root } = {}) {
  const e = event(type, fields);
  appendLines(file, `${JSON.stringify(e)}\n`, root);
  return e;
}

export function claim(doc, { id, title, owner }) {
  required({ id, owner }, ["id", "owner"], "claim");
  return record(doc, "claim", { taskId: id, ...(title ? { title } : {}), owner });
}

export function status(doc, { id, status: next, note }) {
  required({ id, status: next }, ["id", "status"], "status");
  if (!read(doc).tasks.some((task) => task.id === id)) throw new Error(`Unknown task: ${id}`);
  return record(doc, "status", { taskId: id, status: next, ...(note !== undefined ? { note } : {}) });
}

export function review(doc, { id, author, text }) {
  required({ id, text }, ["id", "text"], "review");
  return record(doc, "review", { taskId: id, author, text });
}

// Folds the event log into the current board state.
export function read(doc) {
  const tasks = new Map();
  const reviews = [];
  const runs = new Map();
  for (const e of doc.events) {
    switch (e.type) {
      case "claim": {
        const task = tasks.get(e.taskId);
        // A re-claim without a title keeps the original one.
        if (task) Object.assign(task, { title: e.title ?? task.title, owner: e.owner, status: "in_progress" });
        else tasks.set(e.taskId, { id: e.taskId, title: e.title ?? e.taskId, owner: e.owner, status: "in_progress", note: "" });
        break;
      }
      case "status": {
        const task = tasks.get(e.taskId);
        if (!task) break;
        task.status = e.status;
        if (e.note !== undefined) task.note = e.note;
        break;
      }
      case "review":
        reviews.push({ taskId: e.taskId, author: e.author, text: e.text });
        break;
      case "run_started":
        runs.set(e.runId, { id: e.runId, kind: e.kind, task: e.task, seats: e.seats, status: "running", startedAt: e.ts });
        break;
      case "run_round": {
        const run = runs.get(e.runId);
        if (run) run.rounds = e.round;
        break;
      }
      case "run_steered": {
        const run = runs.get(e.runId);
        if (run) Object.assign(run, { status: "running", finishedAt: undefined });
        break;
      }
      case "run_finished": {
        const run = runs.get(e.runId);
        if (run) Object.assign(run, { status: e.stopReason, finishedAt: e.ts });
        break;
      }
    }
  }
  return { tasks: [...tasks.values()], reviews, runs: [...runs.values()] };
}
