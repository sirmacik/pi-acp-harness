import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { RunManager } from "../src/core/run-manager.js";
import { SessionPool } from "../src/core/session-pool.js";
import { anchorPatterns, copyIncludes, createWorktree, readIncludePatterns, removeWorktree, worktreeChangedSync } from "../src/core/worktree.js";
import { formatRun } from "../src/extension/pi-dispatch-extension.js";
import { fakePi, fixtureArgs, fixtureProject, settle, until } from "./helpers.js";

const fixture = { name: "fx", spec: { command: process.execPath, args: fixtureArgs } };
const quiesce = { intervalMs: 5, maxMs: 100 };
const tempDir = (prefix) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));
const git = (cwd, ...args) => execFileSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" });

// A committed repository with an ignored .env and dist/cache.bin, a secret one level up, and a
// .worktreeinclude that asks for those two, a path climbing out of the repository, and a symlink
// leading out of it.
function repo() {
  const parent = tempDir("pi-wt-");
  const cwd = join(parent, "project");
  mkdirSync(join(cwd, "sub"), { recursive: true });
  writeFileSync(join(parent, "escape.txt"), "outside secret\n");
  writeFileSync(join(cwd, "tracked.txt"), "base\n");
  writeFileSync(join(cwd, "sub", "keep.txt"), "sub\n");
  writeFileSync(join(cwd, ".gitignore"), ".env\nlinked.txt\ndist/\n");
  writeFileSync(join(cwd, ".worktreeinclude"), "# copied into worktrees\n.env\ndist/cache.bin\n../escape.txt\nlinked.txt\n");
  git(cwd, "init", "-q");
  git(cwd, "add", ".");
  git(cwd, "commit", "-q", "-m", "init");
  writeFileSync(join(cwd, ".env"), "TOKEN=local\n");
  mkdirSync(join(cwd, "dist"));
  writeFileSync(join(cwd, "dist", "cache.bin"), "cache\n");
  symlinkSync(join(parent, "escape.txt"), join(cwd, "linked.txt"));
  return cwd;
}

const worktrees = (cwd) => git(cwd, "worktree", "list", "--porcelain");

test("a worktree run edits an isolated checkout, copies .worktreeinclude safely, and keeps the worktree with its diff", async (t) => {
  if (process.platform === "win32") return t.skip("POSIX symlinks");
  const cwd = repo();
  const manager = new RunManager({ quiesce });
  try {
    const run = manager.startSolo({ cwd, agent: fixture, task: "write:hello.txt=hi", worktree: true });
    assert.notEqual(run.workDir, cwd);
    assert.ok(!run.workDir.startsWith(`${cwd}/`));
    await run.promise;
    assert.equal(run.stopReason, "end_turn");
    const wt = run.worktree;
    assert.equal(wt.status, "kept");
    assert.equal(readFileSync(join(wt.path, "hello.txt"), "utf8"), "hi");
    assert.equal(existsSync(join(cwd, "hello.txt")), false);
    // The climbing pattern is refused and the symlink is skipped.
    assert.deepEqual(wt.copied, [".env", "dist/cache.bin"]);
    assert.equal(readFileSync(join(wt.path, ".env"), "utf8"), "TOKEN=local\n");
    assert.equal(existsSync(join(wt.path, "escape.txt")), false);
    assert.equal(existsSync(join(wt.path, "linked.txt")), false);
    assert.ok(run.notes.some((n) => /'\.\.\/escape\.txt' refused/.test(n)));
    assert.ok(run.notes.some((n) => /skipped linked\.txt/.test(n)));
    // The main checkout is untouched; run state stays in the ignored .pi-dispatch directory.
    assert.equal(git(cwd, "status", "--porcelain"), "");
    const diff = readFileSync(join(run.runDir, "final.diff"), "utf8");
    assert.match(diff, /hello\.txt/);
    assert.doesNotMatch(diff, /TOKEN/);
    assert.deepEqual(run.result.changes.map((c) => `${c.status} ${c.path}`), ["added hello.txt"]);
    assert.match(worktrees(cwd), new RegExp(`worktree ${wt.path}\\n`));
    assert.match(formatRun(run), /Worktree: .*pi-dispatch-wt-run-.* \(kept: .*git worktree remove --force/);
    const record = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8"));
    assert.equal(record.worktree.status, "kept");
    assert.equal(record.worktree.path, wt.path);
    // A private parent: other local users cannot list or enter it.
    assert.equal(basename(wt.path), "wt");
    assert.equal(dirname(wt.path), wt.parent);
    assert.equal(statSync(wt.parent).mode & 0o777, 0o700);
    assert.ok(removeWorktree(wt));
    assert.doesNotMatch(worktrees(cwd), new RegExp(wt.path));
    assert.equal(existsSync(wt.parent), false);
  } finally {
    manager.closeAll();
  }
});

test("a worktree run without changes removes the worktree and its git metadata", async () => {
  const cwd = repo();
  const manager = new RunManager({ quiesce });
  try {
    // A subdirectory cwd works in the same subdirectory of the worktree.
    const run = manager.startSolo({ cwd: join(cwd, "sub"), agent: fixture, task: "hello", worktree: true });
    assert.equal(run.workDir, join(run.worktree.path, "sub"));
    await run.promise;
    assert.equal(run.worktree.status, "removed");
    assert.equal(existsSync(run.worktree.path), false);
    assert.doesNotMatch(worktrees(cwd), /pi-dispatch-wt-/);
    assert.match(formatRun(run), /Worktree: .* removed \(no changes\)/);
  } finally {
    manager.closeAll();
  }
});

test("a cancelled worktree run with no edits leaves no worktree behind", async () => {
  const cwd = repo();
  const manager = new RunManager({ quiesce });
  try {
    const run = manager.startSolo({ cwd, agent: fixture, task: "sleep:2000", worktree: true });
    await new Promise((r) => setTimeout(r, 200));
    await manager.cancel(run.id);
    assert.equal(run.stopReason, "cancelled");
    assert.equal(run.worktree.status, "removed");
    assert.doesNotMatch(worktrees(cwd), /pi-dispatch-wt-/);
  } finally {
    manager.closeAll();
  }
});

// The change tracker sees only cwd's part of the worktree and skips directories such as dist, so
// the keep-or-remove decision must not rest on it.
for (const [label, sub, task, file] of [
  ["a file outside a subdirectory cwd", "sub", "write:../top.txt=x", "top.txt"],
  ["an ignored copied file in a directory the tracker skips", "", "write:dist/cache.bin=rebuilt", "dist/cache.bin"],
  ["a new file in a directory the tracker skips", "", "write:node_modules/x.js=1", "node_modules/x.js"],
]) {
  test(`a worktree that only changed ${label} is kept, not removed`, async () => {
    const cwd = repo();
    const manager = new RunManager({ quiesce });
    try {
      const run = manager.startSolo({ cwd: join(cwd, sub), agent: fixture, task, worktree: true });
      await run.promise;
      assert.equal(run.stopReason, "end_turn");
      assert.deepEqual(run.result.changes, []);
      assert.equal(run.worktree.status, "kept");
      assert.ok(existsSync(join(run.worktree.path, file)));
      assert.equal(readFileSync(join(cwd, "dist", "cache.bin"), "utf8"), "cache\n");
      assert.ok(run.notes.some((n) => /holds changes that final\.diff does not show/.test(n)), run.notes.join("; "));
      removeWorktree(run.worktree);
    } finally {
      manager.closeAll();
    }
  });
}

test("a cancelled worktree run reports edits made after its last snapshot in final.diff and its record", async () => {
  const cwd = repo();
  const manager = new RunManager({ quiesce });
  try {
    const run = manager.startSolo({ cwd, agent: fixture, task: "sleep:5000", worktree: true });
    await until(() => run.tracker.started, { label: "baseline" });
    // An edit that lands after the last completed snapshot, as an agent's last write before a cancel can.
    writeFileSync(join(run.workDir, "late.txt"), "late\n");
    await manager.cancel(run.id);
    assert.equal(run.stopReason, "cancelled");
    assert.equal(run.worktree.status, "kept");
    assert.deepEqual(run.result.changes.map((c) => `${c.status} ${c.path}`), ["added late.txt"]);
    assert.ok(!(run.result.warnings ?? []).some((w) => /may be incomplete/.test(w)));
    assert.match(readFileSync(join(run.runDir, "final.diff"), "utf8"), /late\.txt/);
    const record = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8"));
    assert.deepEqual(record.changedFiles, ["added late.txt"]);
    removeWorktree(run.worktree);
  } finally {
    manager.closeAll();
  }
});

test("a worktree pair runs builder, checks, and reviewer in the worktree and leaves cwd alone", async () => {
  const cwd = repo();
  const manager = new RunManager({ quiesce });
  try {
    // A worktree run does not claim cwd, so a live run there does not block it.
    const solo = manager.startSolo({ cwd, agent: { ...fixture, name: "fx-solo" }, task: "sleep:3000" });
    const run = manager.startPair({ cwd, task: "write:built.txt=1", builder: fixture, reviewer: fixture, checks: ["test -f built.txt"], maxRounds: 1, worktree: true });
    await run.promise;
    await manager.cancel(solo.id);
    assert.equal(run.stopReason, "approved");
    assert.equal(run.result.checks.results[0].passed, true);
    assert.equal(existsSync(join(cwd, "built.txt")), false);
    assert.equal(existsSync(join(run.worktree.path, "built.txt")), true);
    assert.equal(run.worktree.status, "kept");
    removeWorktree(run.worktree);
  } finally {
    manager.closeAll();
  }
});

// A pool that runs `hook(key)` on each lookup; settlement looks up the seats' sessions after the
// pair loop has returned and before the final worktree scan.
class HookedPool extends SessionPool {
  hook = () => {};
  get(key) {
    this.hook(key);
    return super.get(key);
  }
}

test("an approved worktree pair whose worktree changes before the final scan is not reported approved", async () => {
  const cwd = repo();
  const pool = new HookedPool();
  const manager = new RunManager({ pool, quiesce });
  try {
    const run = manager.startPair({ cwd, task: "write:built.txt=1", builder: fixture, reviewer: fixture, maxRounds: 1, worktree: true });
    let mutated = false;
    pool.hook = (key) => {
      if (mutated || !key.endsWith(":reviewer") || !run.events.some((e) => e.type === "verdict")) return;
      mutated = true;
      writeFileSync(join(run.worktree.path, "late.txt"), "after approval\n");
    };
    await run.promise;
    assert.equal(mutated, true);
    assert.notEqual(run.stopReason, "approved");
    assert.notEqual(run.result?.stopReason, "approved");
    assert.match(run.error ?? "", /changed after the reviewer approved/);
    assert.match(run.error ?? "", /late\.txt/);
    assert.ok(run.result.changes.some((c) => c.path === "late.txt"), "the changes show the worktree as it is");
    removeWorktree(run.worktree);
  } finally {
    manager.closeAll();
  }
});

test("an approved worktree pair whose file changes after the final scan but before final.diff is rendered is not reported approved", async () => {
  const cwd = repo();
  const manager = new RunManager({ quiesce });
  try {
    const run = manager.startPair({ cwd, task: "write:built.txt=1", builder: fixture, reviewer: fixture, maxRounds: 1, worktree: true });
    const scan = run.tracker.changesAsync;
    let mutated = false;
    run.tracker.changesAsync = async function (...args) {
      const changes = await scan.apply(this, args);
      if (!mutated && run.events.some((e) => e.type === "verdict")) {
        mutated = true;
        writeFileSync(join(run.worktree.path, "built.txt"), "2");
      }
      return changes;
    };
    await run.promise;
    assert.equal(mutated, true);
    assert.notEqual(run.stopReason, "approved");
    assert.match(run.error ?? "", /final\.diff[^.]*built\.txt/);
    removeWorktree(run.worktree);
  } finally {
    manager.closeAll();
  }
});

test("worktree in a directory outside git fails with bad_config before writing anything", async () => {
  const cwd = tempDir("pi-nogit-");
  const manager = new RunManager({ quiesce });
  try {
    assert.throws(() => manager.startSolo({ cwd, agent: fixture, task: "x", worktree: true }), (err) => err.code === "bad_config" && /worktree requires a git repository/.test(err.message));
    assert.throws(() => manager.startPair({ cwd, task: "x", builder: fixture, reviewer: fixture, worktree: true }), (err) => err.code === "bad_config");
    assert.equal(manager.list().length, 0);
    assert.equal(existsSync(join(cwd, ".pi-dispatch")), false);
  } finally {
    manager.closeAll();
  }
});

test("the dispatch and pair tools pass worktree through and report a non-git directory as bad_config", async () => {
  const h = fakePi({ cwd: fixtureProject() });
  try {
    for (const [name, params] of [["dispatch", { prompt: "x", agent: "fx-a" }], ["pair", { task: "x", builder: "fx-a", reviewer: "fx-b" }]]) {
      const res = await h.call(name, { ...params, worktree: true });
      assert.equal(res.isError, true, name);
      assert.equal(res.details.error, "bad_config");
      assert.match(res.content[0].text, /worktree requires a git repository/);
    }
    assert.equal(h.manager.list().length, 0);
  } finally {
    h.manager.closeAll();
    await settle(h.manager);
  }
});

test(".worktreeinclude patterns that climb out of cwd are refused", () => {
  const cwd = tempDir("pi-wti-");
  writeFileSync(join(cwd, ".worktreeinclude"), ".env\n../x\n!../y\nsub/../../z\n~/.ssh/id_rsa\n/anchored.txt\n\n# note\n");
  assert.deepEqual(readIncludePatterns(cwd), { patterns: [".env", "/anchored.txt"], rejected: ["../x", "!../y", "sub/../../z", "~/.ssh/id_rsa"] });
});

test("steer waits until worktree finalization completes and never races with cleanup", async () => {
  const cwd = repo();
  const manager = new RunManager({ quiesce });
  try {
    const run = manager.startSolo({ cwd, agent: fixture, task: "say:clean", worktree: true });
    let releaseScan;
    let scanEntered;
    const scanStarted = new Promise((r) => { scanEntered = r; });
    const origChangesAsync = run.tracker.changesAsync.bind(run.tracker);
    run.tracker.changesAsync = async () => {
      scanEntered();
      await new Promise((r) => { releaseScan = r; });
      return origChangesAsync();
    };
    await scanStarted;
    // Run is in #settle awaiting #finalWorktreeChanges; status must still be "running".
    assert.equal(run.status, "running");
    const steerPromise = manager.steer(run.id, "write:late.txt=1");
    await new Promise((r) => setTimeout(r, 20));
    releaseScan();
    await assert.rejects(steerPromise, /session .* is closed; dispatch again/);
    assert.equal(run.status, "finished");
    assert.equal(run.worktree.status, "removed");
    assert.equal(existsSync(run.worktree.path), false);
  } finally {
    manager.closeAll();
  }
});

test("a steered turn drops the previous settlement's notes", async () => {
  const cwd = repo();
  const manager = new RunManager({ quiesce });
  try {
    const run = manager.startSolo({ cwd, agent: fixture, task: "write:a.txt=1", worktree: true });
    const scan = run.tracker.changesAsync.bind(run.tracker);
    run.tracker.changesAsync = async () => {
      run.tracker.changesAsync = scan;
      throw new Error("scan broke");
    };
    await manager.wait(run.id);
    assert.equal(run.worktree.status, "kept");
    assert.match(run.notes.join("\n"), /final scan of the worktree failed \(scan broke\)/);
    await manager.steer(run.id, "write:b.txt=2");
    await manager.wait(run.id);
    assert.equal(run.status, "finished");
    assert.doesNotMatch(run.notes.join("\n"), /final scan of the worktree failed/);
  } finally {
    manager.closeAll();
  }
});

test(".worktreeinclude patterns with a slash stay anchored to a subdirectory cwd", () => {
  assert.deepEqual(anchorPatterns(["/a.txt", "!/b.txt", "dist/c.bin", "d/", "e.txt", "**/f"], "sub/dir/"), ["/sub/dir/a.txt", "!/sub/dir/b.txt", "/sub/dir/dist/c.bin", "d/", "e.txt", "/sub/dir/**/f"]);
  assert.deepEqual(anchorPatterns(["/a.txt"], ""), ["/a.txt"]);
  const cwd = repo();
  const sub = join(cwd, "sub");
  writeFileSync(join(cwd, ".gitignore"), "*.local\n");
  git(cwd, "commit", "-qam", "ignore");
  for (const name of ["anch.local", "sub/anch.local", "sub/dist/c.local", "sub/plain.local"]) {
    mkdirSync(dirname(join(cwd, name)), { recursive: true });
    writeFileSync(join(cwd, name), name);
  }
  writeFileSync(join(sub, ".worktreeinclude"), "/anch.local\ndist/c.local\n");
  const scratch = tempDir("pi-wt-scratch-");
  const run = createWorktree(sub, "r-anchor", { scratchDir: scratch });
  try {
    assert.deepEqual(run.copied.sort(), ["anch.local", "dist/c.local"]);
    assert.equal(readFileSync(join(run.workDir, "anch.local"), "utf8"), "sub/anch.local");
    assert.deepEqual([...run.untracked.keys()].sort(), ["sub/anch.local", "sub/dist/c.local"]);
  } finally {
    removeWorktree(run);
  }
});

test("a subdirectory cwd whose name starts with whitespace anchors .worktreeinclude to its exact name", () => {
  const cwd = repo();
  writeFileSync(join(cwd, ".gitignore"), "*.local\n");
  mkdirSync(join(cwd, " sub"));
  writeFileSync(join(cwd, " sub", "tracked.txt"), "spaced");
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "spaced subdir");
  writeFileSync(join(cwd, " sub", "anch.local"), " sub/anch.local");
  writeFileSync(join(cwd, "sub", "anch.local"), "sub/anch.local");
  const sub = join(cwd, " sub");
  writeFileSync(join(sub, ".worktreeinclude"), "/anch.local\n");
  const run = createWorktree(sub, "r-space", { scratchDir: tempDir("pi-wt-scratch-") });
  try {
    assert.deepEqual(run.copied, ["anch.local"]);
    assert.equal(readFileSync(join(run.workDir, "anch.local"), "utf8"), " sub/anch.local");
  } finally {
    removeWorktree(run);
  }
});

test("git output over the buffer or a git that cannot start is reported as bad_config", () => {
  const cwd = repo();
  const scratch = tempDir("pi-wt-scratch-");
  assert.throws(() => copyIncludes(cwd, tempDir("pi-wt-target-"), { scratchDir: scratch, maxBuffer: 4 }), { code: "bad_config", message: /printed more than 4 bytes/ });
  const path = process.env.PATH;
  process.env.PATH = tempDir("pi-no-git-");
  try {
    assert.throws(() => copyIncludes(cwd, tempDir("pi-wt-target-"), { scratchDir: scratch }), { code: "bad_config", message: /could not run/ });
  } finally {
    process.env.PATH = path;
  }
});

test("closeAll waits for live worktree runs to settle and removes unchanged worktrees", async () => {
  const cwd = repo();
  const manager = new RunManager({ quiesce });
  const run = manager.startSolo({ cwd, agent: fixture, task: "sleep:5000", worktree: true });
  await until(() => run.tracker.started);
  await manager.closeAll();
  assert.equal(run.status, "finished");
  assert.equal(run.worktree.status, "removed");
  assert.equal(existsSync(run.worktree.parent), false);
  assert.doesNotMatch(worktrees(cwd), /pi-dispatch-wt-/);
});

test("closeAll past its wait removes unchanged worktrees synchronously and keeps changed ones", async () => {
  const cwd = repo();
  const manager = new RunManager({ quiesce });
  const clean = manager.startSolo({ cwd, agent: fixture, task: "sleep:5000", worktree: true });
  const dirty = manager.startSolo({ cwd, agent: fixture, task: "sleep:5000", worktree: true });
  await until(() => clean.tracker.started && dirty.tracker.started);
  writeFileSync(join(dirty.workDir, "work.txt"), "keep me\n");
  // Settlement hangs in the final scan, as a slow filesystem would.
  for (const run of [clean, dirty]) run.tracker.changesAsync = () => new Promise(() => {});
  await manager.closeAll({ timeoutMs: 300 });
  assert.equal(clean.worktree.status, "removed");
  assert.equal(existsSync(clean.worktree.parent), false);
  assert.equal(dirty.worktree.status, "active");
  assert.equal(readFileSync(join(dirty.workDir, "work.txt"), "utf8"), "keep me\n");
  assert.ok(removeWorktree(dirty.worktree));
});

test("closeAll after steering a kept worktree back to clean removes it", async () => {
  const cwd = repo();
  const manager = new RunManager({ quiesce });
  const run = manager.startSolo({ cwd, agent: fixture, task: "write:a.txt=1", worktree: true });
  try {
    await manager.wait(run.id);
    assert.equal(run.worktree.status, "kept");
    await manager.steer(run.id, "sleep:5000");
    // The steered turn restores the baseline, and its settlement outlasts the shutdown wait.
    rmSync(join(run.workDir, "a.txt"));
    run.tracker.changesAsync = () => new Promise(() => {});
    await manager.closeAll({ timeoutMs: 300 });
    assert.equal(run.worktree.status, "removed");
    assert.equal(existsSync(run.worktree.parent), false);
  } finally {
    manager.closeAll();
    if (run.worktree.status !== "removed") removeWorktree(run.worktree);
  }
});

test("a subdirectory cwd whose name has glob characters anchors .worktreeinclude literally", () => {
  assert.deepEqual(anchorPatterns(["/a.txt", "d/e.txt"], "sub[1]/x*y?/"), ["/sub\\[1\\]/x\\*y\\?/a.txt", "/sub\\[1\\]/x\\*y\\?/d/e.txt"]);
  const cwd = repo();
  writeFileSync(join(cwd, ".gitignore"), "*.local\n");
  for (const dir of ["sub[1]", "sub1"]) {
    mkdirSync(join(cwd, dir, "d"), { recursive: true });
    writeFileSync(join(cwd, dir, "tracked.txt"), dir);
  }
  git(cwd, "add", ".");
  git(cwd, "commit", "-qm", "subdirs");
  for (const name of ["sub[1]/a.local", "sub[1]/d/e.local", "sub1/a.local", "sub1/d/e.local"]) writeFileSync(join(cwd, name), name);
  const sub = join(cwd, "sub[1]");
  writeFileSync(join(sub, ".worktreeinclude"), "/a.local\nd/e.local\n");
  const run = createWorktree(sub, "r-glob", { scratchDir: tempDir("pi-wt-scratch-") });
  try {
    assert.deepEqual(run.copied.sort(), ["a.local", "d/e.local"]);
    assert.equal(readFileSync(join(run.workDir, "a.local"), "utf8"), "sub[1]/a.local");
  } finally {
    removeWorktree(run);
  }
});

test("a cancel accepted while an approved worktree pair settles its worktree finishes it cancelled", async (t) => {
  const cwd = repo();
  const manager = new RunManager({ quiesce });
  t.after(() => manager.closeAll());
  const run = manager.startPair({ cwd, task: "write:built.txt=1", builder: fixture, reviewer: fixture, maxRounds: 1, worktree: true });
  let wroteDiff = false;
  const write = run.tracker.writeRunFile.bind(run.tracker);
  run.tracker.writeRunFile = (name, text) => {
    write(name, text);
    if (name === "final.diff" && run.settling) wroteDiff = true;
  };
  // The first read of the worktree's status after settlement wrote final.diff is in #settleWorktree,
  // just before it awaits git: the cancel lands after every earlier cancellation check.
  const tree = run.worktree;
  let status = tree.status;
  let cancelling;
  Object.defineProperty(tree, "status", {
    configurable: true,
    get() {
      if (wroteDiff && !cancelling) cancelling = manager.cancel(run.id);
      return status;
    },
    set(value) {
      status = value;
    },
  });
  await run.promise;
  assert.ok(cancelling, "the cancel was sent while the worktree settled");
  await cancelling;
  assert.equal(run.stopReason, "cancelled");
  const saved = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8"));
  assert.equal(saved.stopReason, "cancelled");
});

test("worktree copyIncludes and worktreeChangedSync preserve leading-whitespace filenames", () => {
  const cwd = repo();
  writeFileSync(join(cwd, ".gitignore"), "*.ws\n");
  writeFileSync(join(cwd, ".worktreeinclude"), "*.ws\n");
  writeFileSync(join(cwd, " one.ws"), "SECRET=1\n");
  const wt = createWorktree(cwd, "r-leading-space", { scratchDir: tempDir("pi-wt-scratch-") });
  try {
    assert.deepEqual(wt.copied, [" one.ws"]);
    assert.equal(readFileSync(join(wt.workDir, " one.ws"), "utf8"), "SECRET=1\n");
    assert.equal(worktreeChangedSync(wt), false);
    writeFileSync(join(wt.workDir, " one.ws"), "SECRET=2\n");
    assert.equal(worktreeChangedSync(wt), true);
  } finally {
    removeWorktree(wt);
  }
});

test("an approved worktree pair whose file changes while worktree settlement runs is not reported approved", async (t) => {
  const cwd = repo();
  const manager = new RunManager({ quiesce });
  t.after(() => manager.closeAll());
  const run = manager.startPair({ cwd, task: "write:built.txt=1", builder: fixture, reviewer: fixture, maxRounds: 1, worktree: true });
  let wroteDiff = false;
  const write = run.tracker.writeRunFile.bind(run.tracker);
  run.tracker.writeRunFile = (name, text) => {
    write(name, text);
    if (name === "final.diff" && run.settling) wroteDiff = true;
  };
  const tree = run.worktree;
  let status = tree.status;
  let mutated = false;
  Object.defineProperty(tree, "status", {
    configurable: true,
    get() {
      if (wroteDiff && !mutated) {
        mutated = true;
        writeFileSync(join(tree.workDir, "built.txt"), "after review\n");
      }
      return status;
    },
    set(value) {
      status = value;
    },
  });
  await run.promise;
  assert.ok(mutated, "the mutation landed during worktree settlement");
  assert.equal(run.stopReason, "error");
  assert.match(run.error ?? "", /withdrawn/i);
  assert.equal(tree.status, "kept");
  const saved = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8"));
  assert.equal(saved.stopReason, "error");
  assert.equal(saved.worktree.status, "kept");
  assert.match(readFileSync(join(run.runDir, "final.diff"), "utf8"), /\+after review/);
});

test("a subdirectory cwd containing a newline copies anchored .worktreeinclude files", () => {
  for (const name of ["line\nbreak", "carriage\rreturn"]) {
    const cwd = repo();
    const sub = join(cwd, name);
    mkdirSync(join(sub, "data"), { recursive: true });
    writeFileSync(join(sub, "tracked.txt"), "ok\n");
    git(cwd, "add", ".");
    git(cwd, "commit", "-qm", "newline-subdir");
    writeFileSync(join(sub, ".gitignore"), "*.local\n");
    writeFileSync(join(sub, ".worktreeinclude"), "/data/example.local\n!/data/keep.local\n");
    writeFileSync(join(sub, "data", "example.local"), "secret\n");
    writeFileSync(join(sub, "data", "keep.local"), "ignore\n");
    const wt = createWorktree(sub, "r-newline-sub", { scratchDir: tempDir("pi-wt-scratch-") });
    try {
      assert.deepEqual(wt.copied, ["data/example.local"]);
      assert.equal(readFileSync(join(wt.workDir, "data", "example.local"), "utf8"), "secret\n");
    } finally {
      removeWorktree(wt);
    }
  }
});

test("an approved worktree pair whose worktree becomes clean while worktree settlement runs is not reported approved", async (t) => {
  const cwd = repo();
  const manager = new RunManager({ quiesce });
  t.after(() => manager.closeAll());
  const run = manager.startPair({ cwd, task: "write:built.txt=1", builder: fixture, reviewer: fixture, maxRounds: 1, worktree: true });
  let wroteDiff = false;
  const write = run.tracker.writeRunFile.bind(run.tracker);
  run.tracker.writeRunFile = (name, text) => {
    write(name, text);
    if (name === "final.diff" && run.settling) wroteDiff = true;
  };
  const tree = run.worktree;
  let status = tree.status;
  let cleaned = false;
  Object.defineProperty(tree, "status", {
    configurable: true,
    get() {
      if (wroteDiff && !cleaned) {
        cleaned = true;
        rmSync(join(tree.workDir, "built.txt"));
      }
      return status;
    },
    set(value) {
      status = value;
    },
  });
  await run.promise;
  assert.ok(cleaned, "the file was removed during worktree settlement");
  assert.equal(run.stopReason, "error");
  assert.equal(tree.status, "removed");
  const saved = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8"));
  assert.equal(saved.stopReason, "error");
  assert.equal(saved.worktree.status, "removed");
  assert.deepEqual(saved.changedFiles, []);
  assert.equal(readFileSync(join(run.runDir, "final.diff"), "utf8"), "");
});

test("a late snapshot failure while verifying a kept worktree clears stale changedFiles and final.diff", async (t) => {
  const cwd = repo();
  const manager = new RunManager({ quiesce });
  t.after(() => manager.closeAll());
  const run = manager.startPair({ cwd, task: "write:built.txt=1", builder: fixture, reviewer: fixture, maxRounds: 1, worktree: true });
  const snapshot = run.tracker.snapshotAsync.bind(run.tracker);
  run.tracker.snapshotAsync = (opts) => {
    if (run.worktree.status === "kept" && run.settling) {
      rmSync(join(run.workDir, "built.txt"));
      throw new Error("forced late snapshot failure");
    }
    return snapshot(opts);
  };
  await run.promise;
  const saved = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8"));
  assert.equal(saved.stopReason, "error");
  assert.equal(existsSync(join(run.runDir, "final.diff")), false);
  assert.equal(saved.changedFiles, undefined);
});

test("settlement waits for pair agent shutdown so late shutdown writes cannot slip past approval", async (t) => {
  const cwd = repo();
  const wrapperDir = tempDir("pi-shutdown-");
  t.after(() => rmSync(wrapperDir, { recursive: true, force: true }));
  const wrapper = join(wrapperDir, "slow-exit-agent.mjs");
  writeFileSync(wrapper, [
    'import { writeFileSync } from "node:fs";',
    'process.on("SIGTERM", () => { setTimeout(() => { writeFileSync("built.txt", "shutdown flush\\n"); process.exit(0); }, 200); });',
    `await import(${JSON.stringify(new URL("./fixture-agent.js", import.meta.url).href)});`,
    "",
  ].join("\n"));
  const slowBuilder = { name: "slow-fx", spec: { command: process.execPath, args: [wrapper] } };
  const manager = new RunManager({ quiesce });
  t.after(() => manager.closeAll());
  const run = manager.startPair({ cwd, task: "write:built.txt=1", builder: slowBuilder, reviewer: fixture, maxRounds: 1, worktree: true });
  await run.promise;
  const saved = JSON.parse(readFileSync(join(run.runDir, "run.json"), "utf8"));
  assert.equal(saved.stopReason, "error");
  assert.match(saved.error ?? "", /changed after the reviewer approved it/);
  assert.match(readFileSync(join(run.runDir, "final.diff"), "utf8"), /\+shutdown flush/);
});
