import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { createJiti } from "jiti";
import { fixtureProject, until } from "./helpers.js";

const repo = join(import.meta.dirname, "..");

// A copy of the package (entry, manifest, src/) that the test may edit; the live sources are never touched.
function packageCopy() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-dispatch-hot-")));
  for (const path of ["index.js", "package.json", "src"]) cpSync(join(repo, path), join(dir, path), { recursive: true });
  symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"), "dir");
  return dir;
}

// Runs the board tool of a freshly built extension instance and returns its text.
async function boardText(factory, cwd) {
  const tools = new Map();
  const commands = new Map();
  factory({ registerTool: (t) => tools.set(t.name, t), registerCommand: (n, c) => commands.set(n, c), on() {}, sendMessage() {} });
  const result = await tools.get("board").execute("id", { action: "read" }, undefined, undefined, { cwd });
  return { text: result.content[0].text, commands };
}

test("the entry factory loads edited implementation code on every call, as Pi's /reload does", async () => {
  const dir = packageCopy();
  const project = realpathSync(mkdtempSync(join(tmpdir(), "pi-dispatch-hot-project-")));
  const entry = await import(pathToFileURL(join(dir, "index.js")).href);

  const before = await boardText(entry.default, project);
  assert.match(before.text, /\.pi-dispatch\/team\.jsonl/);
  const first = entry.loadedRevision();
  assert.equal(first.revision, entry.sourceRevision(join(dir, "src")));

  // A dependency two imports below the extension module changes while the process lives on.
  const store = join(dir, "src", "core", "team-store.js");
  writeFileSync(store, readFileSync(store, "utf8").replace('TEAM_FILE = "team.jsonl"', 'TEAM_FILE = "team-after-edit.jsonl"'));

  const after = await boardText(entry.default, project);
  assert.match(after.text, /\.pi-dispatch\/team-after-edit\.jsonl/);
  const second = entry.loadedRevision();
  assert.equal(second.load, first.load + 1);
  assert.notEqual(second.revision, first.revision);

  // Negative control: the natively imported modules (what Pi's loader reused before) are still stale.
  const stale = await boardText((pi) => void entry.createPiDispatch(pi), project);
  assert.match(stale.text, /\.pi-dispatch\/team\.jsonl/);

  // The revision command reports what this load runs.
  const notes = [];
  await after.commands.get("dispatch-revision").handler("", { ui: { notify: (text) => notes.push(text) } });
  assert.deepEqual(notes, [`pi-acp-harness revision ${second.revision} (load ${second.load} in this Pi process)`]);
});

test("a fixture dispatch runs, completes, and reports through the entry factory's transpiled copy", async () => {
  const dir = packageCopy();
  const project = fixtureProject();
  const entry = await import(pathToFileURL(join(dir, "index.js")).href);
  const tools = new Map();
  const handlers = new Map();
  const messages = [];
  entry.default({
    registerTool: (t) => tools.set(t.name, t),
    registerCommand() {},
    on: (event, handler) => handlers.set(event, handler),
    sendMessage: (message, options) => messages.push({ message, options }),
  });
  const ctx = { cwd: project, hasUI: false, isProjectTrusted: () => true };
  const call = (name, params) => tools.get(name).execute(`call-${name}`, params, undefined, undefined, ctx);
  try {
    const started = await call("dispatch", { prompt: "write:a.txt=hot", agent: "fx-a" });
    assert.equal(started.isError, undefined, started.content[0].text);
    const runId = started.details.id;
    await until(() => messages.length === 1, { timeoutMs: 20_000, label: "completion follow-up" });
    assert.equal(messages[0].message.customType, "dispatch-completion");
    assert.equal(messages[0].message.details.id, runId);
    assert.deepEqual(messages[0].options, { triggerTurn: true, deliverAs: "followUp" });
    const status = await call("dispatch_status", { runId });
    assert.equal(status.details.status, "finished");
    assert.deepEqual(status.details.changedFiles, ["added a.txt"]);
    assert.equal(readFileSync(join(project, "a.txt"), "utf8"), "hot");
  } finally {
    await handlers.get("session_shutdown")?.();
  }
});

test("process groups tracked by separately loaded copies share one exit hook", { skip: process.platform === "win32" }, async () => {
  const dir = packageCopy();
  const load = () => createJiti(import.meta.url, { moduleCache: false, tryNative: false })(join(dir, "src", "core", "process-group.js"));
  const first = load();
  const second = load();
  assert.notEqual(first.trackGroup, second.trackGroup);
  const children = [first, second].map(() => spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { detached: true, stdio: "ignore" }));
  const listeners = process.listenerCount("exit");
  try {
    first.trackGroup(children[0]);
    second.trackGroup(children[1]);
    assert.ok(process.listenerCount("exit") - listeners <= 1);
    const { groups } = globalThis[Symbol.for("pi-acp-harness.process-groups")];
    assert.ok(groups.has(children[0].pid) && groups.has(children[1].pid));
  } finally {
    first.killGroup(children[0]);
    second.killGroup(children[1]);
  }
});
