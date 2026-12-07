import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, relative, sep } from "node:path";
import test from "node:test";
import { ChangeTracker, gitCeilings, isGitRepo, parseGitEnvBool, readBudget, readHandle, sha256, snapshot, snapshotAsync, snapshotErrors, unifiedDiff } from "../src/core/change-tracker.js";

function project(files) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-tracker-")));
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(join(cwd, path, ".."), { recursive: true });
    writeFileSync(join(cwd, path), content);
  }
  return cwd;
}

function tracker(cwd, opts = {}) {
  return new ChangeTracker({ cwd, runDir: join(cwd, ".pi-dispatch", "runs", "r1"), ...opts }).begin();
}

test("snapshots skip build output, dependencies, logs, and pi-dispatch state", () => {
  const cwd = project({
    "src/a.js": "a",
    "node_modules/x/index.js": "x",
    "dist/out.js": "o",
    "debug.log": "l",
    ".pi-dispatch/team.jsonl": "{}",
    ".git/HEAD": "ref",
  });
  assert.deepEqual([...snapshot(cwd).keys()], ["src/a.js"]);
});

test("a plain directory gets added, modified, and deleted files with a baseline diff", () => {
  const cwd = project({ "keep.txt": "same\n", "edit.txt": "one\ntwo\nthree\n", "gone.txt": "bye\n" });
  const t = tracker(cwd);
  assert.equal(t.git, false);
  assert.equal(readdirSync(join(t.baselineDir, "objects")).length, 3);
  writeFileSync(join(cwd, "edit.txt"), "one\nTWO\nthree\n");
  writeFileSync(join(cwd, "new.txt"), "hello\n");
  rmSync(join(cwd, "gone.txt"));
  const changes = t.changes();
  assert.deepEqual(changes.map((c) => [c.path, c.status]), [["edit.txt", "modified"], ["gone.txt", "deleted"], ["new.txt", "added"]]);
  const diff = t.diff();
  assert.match(diff, /--- a\/edit.txt\n\+\+\+ b\/edit.txt\n@@ -1,3 \+1,3 @@\n one\n-two\n\+TWO\n three/);
  assert.match(diff, /--- \/dev\/null\n\+\+\+ b\/new.txt\n@@ -0,0 \+1,1 @@\n\+hello/);
  assert.match(diff, /--- a\/gone.txt\n\+\+\+ \/dev\/null\n@@ -1,1 \+0,0 @@\n-bye/);
  assert.doesNotMatch(diff, /keep.txt/);
});

test("reverting a file removes it from the change set", () => {
  const cwd = project({ "f.txt": "v1" });
  const t = tracker(cwd);
  writeFileSync(join(cwd, "f.txt"), "v2");
  assert.equal(t.changes().length, 1);
  writeFileSync(join(cwd, "f.txt"), "v1");
  assert.equal(t.changes().length, 0);
});

test("files over the cap get their baseline from ACP edit events", () => {
  const old2 = "y".repeat(20) + "\n";
  const cwd = project({ "big.txt": "x".repeat(100) + "\n", "big2.txt": old2 });
  const t = tracker(cwd, { maxFileBytes: 10 });
  assert.equal(existsSync(join(t.baselineDir, "objects")), true);
  assert.equal(readdirSync(join(t.baselineDir, "objects")).length, 0);
  t.observe({ sessionUpdate: "tool_call", toolCallId: "1", kind: "edit", locations: [{ path: join(cwd, "big.txt") }] });
  writeFileSync(join(cwd, "big2.txt"), "z\n");
  // The file is already changed on disk; only the ACP diff's oldText can supply the baseline.
  t.observe({ sessionUpdate: "tool_call_update", toolCallId: "2", content: [{ type: "diff", path: "big2.txt", oldText: old2, newText: "z\n" }] });
  writeFileSync(join(cwd, "big.txt"), "changed\n");
  assert.equal(readdirSync(join(t.baselineDir, "objects")).length, 2);
  const diff = t.diff();
  assert.match(diff, /-x{100}\n\+changed/);
  assert.match(diff, /-y{20}\n\+z/);
});

test("a file without any baseline is reported without a diff outside Git", () => {
  const cwd = project({ "big.txt": "x".repeat(100) });
  const t = tracker(cwd, { maxFileBytes: 10 });
  writeFileSync(join(cwd, "big.txt"), "changed");
  assert.match(t.diff(), /no baseline copy was captured/);
});

test("inside a Git repo a missing baseline falls back to git diff", (t) => {
  if (spawnSync("git", ["--version"]).status !== 0) return t.skip("git not installed");
  const cwd = project({ "big.txt": "old line\n".repeat(5) });
  const git = (...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" });
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "init");
  assert.equal(isGitRepo(cwd), true);
  const tr = tracker(cwd, { maxFileBytes: 10 });
  assert.equal(tr.git, true);
  writeFileSync(join(cwd, "big.txt"), "new line\n");
  assert.match(tr.diff(), /run-start commit[\s\S]*-old line[\s\S]*\+new line/);
});

test("quiesce waits for a stable tree", async () => {
  const cwd = project({ "f.txt": "1" });
  const t = tracker(cwd);
  const late = setTimeout(() => writeFileSync(join(cwd, "late.txt"), "late"), 30);
  const result = await t.quiesce({ intervalMs: 50, maxMs: 1000 });
  clearTimeout(late);
  assert.equal(result.stable, true);
  assert.equal(t.changes(result.snapshot).some((c) => c.path === "late.txt"), true);
});

test("unifiedDiff merges nearby hunks and splits distant ones", () => {
  const a = Array.from({ length: 20 }, (_, i) => `l${i}`).join("\n") + "\n";
  const b = a.replace("l2\n", "L2\n").replace("l4\n", "L4\n").replace("l17\n", "L17\n");
  const diff = unifiedDiff(a, b, "a/f", "b/f");
  assert.equal(diff.match(/^@@/gm).length, 2);
  assert.match(diff, /@@ -1,8 \+1,8 @@/);
  assert.match(diff, /@@ -15,6 \+15,6 @@/);
  assert.equal(unifiedDiff("same\n", "same\n", "a", "b"), "");
});

test("executable-bit changes and symlinks are tracked without following links", (t) => {
  if (process.platform === "win32") return t.skip("POSIX modes and symlinks");
  const outside = realpathSync(mkdtempSync(join(tmpdir(), "pi-outside-")));
  writeFileSync(join(outside, "secret.txt"), "TOP-SECRET-CONTENT\n");
  const cwd = project({ "run.sh": "echo hi\n", "tool.sh": "echo tool\n", "a.txt": "a\n" });
  // WARN: the expected `old mode 100644` must not depend on the runner's umask.
  chmodSync(join(cwd, "run.sh"), 0o644);
  chmodSync(join(cwd, "tool.sh"), 0o755);
  symlinkSync("a.txt", join(cwd, "link"));
  const tr = tracker(cwd);
  chmodSync(join(cwd, "run.sh"), 0o755);
  chmodSync(join(cwd, "tool.sh"), 0o644);
  symlinkSync(join(outside, "secret.txt"), join(cwd, "leak"));
  symlinkSync(outside, join(cwd, "dirlink"));
  rmSync(join(cwd, "link"));
  symlinkSync("b.txt", join(cwd, "link"));
  assert.deepEqual(
    tr.changes().map((c) => [c.path, c.status]),
    [["dirlink", "added"], ["leak", "added"], ["link", "modified"], ["run.sh", "modified"], ["tool.sh", "modified"]]
  );
  assert.equal(snapshot(cwd).has("dirlink/secret.txt"), false);
  const diff = tr.diff();
  assert.match(diff, /a\/run.sh b\/run.sh \(modified\)\nold mode 100644\nnew mode 100755\n(?!---)/);
  assert.match(diff, /a\/tool.sh b\/tool.sh \(modified\)\nold mode 100755\nnew mode 100644\n/);
  assert.match(diff, /\(modified\)\nwas: symlink -> a.txt\nnow: symlink -> b.txt\n/);
  assert.match(diff, /b\/leak \(added\)\nnow: symlink -> .*secret.txt\n/);
  assert.doesNotMatch(diff, /TOP-SECRET-CONTENT/);
  // A mode-only change is a new state for the checks and anti-thrashing comparisons too.
  chmodSync(join(cwd, "run.sh"), 0o644);
  assert.equal(tr.changes().some((c) => c.path === "run.sh"), false);
});

test("a symlink replaced by a regular file, or the reverse, still shows the file's content", (t) => {
  if (process.platform === "win32") return t.skip("POSIX symlinks");
  const cwd = project({ "a.txt": "a\n", "plain.txt": "OLD-CONTENT\n" });
  symlinkSync("a.txt", join(cwd, "sym"));
  const tr = tracker(cwd);
  rmSync(join(cwd, "sym"));
  writeFileSync(join(cwd, "sym"), "NEW-CONTENT\n");
  rmSync(join(cwd, "plain.txt"));
  symlinkSync("a.txt", join(cwd, "plain.txt"));
  const diff = tr.diff();
  assert.match(diff, /b\/sym \(modified\)\nwas: symlink -> a.txt\nnow: regular file\n--- \/dev\/null\n\+\+\+ b\/sym\n@@ -0,0 \+1,1 @@\n\+NEW-CONTENT\n/);
  assert.match(diff, /b\/plain.txt \(modified\)\nwas: regular file\nnow: symlink -> a.txt\n--- a\/plain.txt\n\+\+\+ \/dev\/null\n@@ -1,1 \+0,0 @@\n-OLD-CONTENT\n/);
});

test("files over the diff limit are reported without being read", () => {
  const cwd = project({ "small.txt": "a\n", "grown.txt": "g\n" });
  const tr = tracker(cwd, { maxDiffFileBytes: 1024 });
  writeFileSync(join(cwd, "huge.txt"), "HUGE-LINE\n".repeat(10_000));
  writeFileSync(join(cwd, "grown.txt"), "GROWN-LINE\n".repeat(10_000));
  writeFileSync(join(cwd, "small.txt"), "b\n");
  const diff = tr.diff();
  assert.match(diff, /b\/huge.txt \(added\)\n\(file added; 100000 bytes is over the 1024-byte diff limit, so no diff is shown\)\n/);
  assert.match(diff, /b\/grown.txt \(modified\)\n\(file modified; 110000 bytes is over the 1024-byte diff limit/);
  assert.doesNotMatch(diff, /HUGE-LINE|GROWN-LINE/);
  assert.match(diff, /-a\n\+b/);
});

test("the root team log is ignored and the pi-dispatch config is tracked", () => {
  const cwd = project({ "team.jsonl": "{}\n", ".pi-dispatch/config.json": "{}", "src/team.jsonl": "x" });
  const t = tracker(cwd);
  writeFileSync(join(cwd, "team.jsonl"), "{}\n{}\n");
  writeFileSync(join(cwd, ".pi-dispatch", "config.json"), '{"agents":{}}');
  writeFileSync(join(cwd, ".pi-dispatch", "team.jsonl"), "{}\n");
  assert.deepEqual(t.changes().map((c) => c.path), [".pi-dispatch/config.json"]);
  assert.equal(snapshot(cwd).has("src/team.jsonl"), true);
});

test("a change to the final newline shows in the diff", () => {
  assert.equal(unifiedDiff("a\nb", "a\nb\n", "a/f", "b/f"), "--- a/f\n+++ b/f\n@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+b\n");
});

test("generated diffs apply cleanly with patch", (t) => {
  if (spawnSync("patch", ["--version"]).status !== 0) return t.skip("patch not installed");
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-patch-")));
  let seed = 7;
  const rand = (n) => (seed = (seed * 1103515245 + 12345) % 2 ** 31) % n;
  for (let i = 0; i < 40; i++) {
    const lines = Array.from({ length: 5 + rand(30) }, (_, k) => `line ${k} ${rand(4)}`);
    const changed = lines.flatMap((l) => (rand(6) === 0 ? [] : rand(6) === 0 ? [l, `new ${rand(100)}`] : [rand(8) === 0 ? `${l}!` : l]));
    const before = lines.join("\n") + (rand(2) ? "\n" : "");
    const after = changed.join("\n") + (rand(2) ? "\n" : "");
    writeFileSync(join(dir, "f.txt"), before);
    const diff = unifiedDiff(before, after, "a/f.txt", "b/f.txt");
    if (!diff) continue;
    writeFileSync(join(dir, "f.diff"), diff);
    const run = spawnSync("patch", ["-s", "-p1", "-i", "f.diff"], { cwd: dir, encoding: "utf8" });
    assert.equal(run.status, 0, `${run.stdout}${run.stderr}\n${diff}`);
    assert.equal(readFileSync(join(dir, "f.txt"), "utf8"), after);
  }
});

test("a snapshot of a missing root fails instead of looking empty", async () => {
  const missing = join(project({}), "gone");
  assert.throws(() => snapshot(missing), /ENOENT/);
  await assert.rejects(snapshotAsync(missing), /ENOENT/);
});

test("an unreadable subtree marks the snapshot incomplete instead of looking deleted", async (t) => {
  if (process.platform === "win32" || process.getuid?.() === 0) return t.skip("needs POSIX permissions as a non-root user");
  const cwd = project({ "sub/a.txt": "a\n", "b.txt": "b\n" });
  const tr = tracker(cwd);
  assert.deepEqual(tr.incomplete, []);
  chmodSync(join(cwd, "sub"), 0o000);
  t.after(() => chmodSync(join(cwd, "sub"), 0o755));
  for (const snap of [snapshot(cwd), await snapshotAsync(cwd)]) {
    assert.deepEqual(snapshotErrors(snap), ["sub: EACCES"]);
    assert.equal(snap.has("b.txt"), true);
  }
  await tr.snapshotAsync();
  assert.deepEqual(tr.incomplete, ["sub: EACCES"]);
  chmodSync(join(cwd, "sub"), 0o755);
  chmodSync(join(cwd, "sub", "a.txt"), 0o000);
  assert.deepEqual(snapshotErrors(await snapshotAsync(cwd)), ["sub/a.txt: EACCES"]);
});

test("the git fallback reads a file name as a literal path, not a glob", (t) => {
  if (spawnSync("git", ["--version"]).status !== 0) return t.skip("git not installed");
  const cwd = project({ "a[1].js": "old bracket\n", "a1.js": "old plain\n" });
  const git = (...args) => spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...args], { cwd, encoding: "utf8" });
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "init");
  const tr = tracker(cwd, { maxFileBytes: 0 });
  writeFileSync(join(cwd, "a[1].js"), "new bracket\n");
  writeFileSync(join(cwd, "a1.js"), "new plain\n");
  const bracket = tr.diff({ changes: tr.changes().filter((c) => c.path === "a[1].js") });
  assert.match(bracket, /\+new bracket/);
  assert.doesNotMatch(bracket, /plain/);
});

test("a same-size rewrite within the timestamp resolution is not hidden by a reused hash", async () => {
  const cwd = project({ "a.txt": "one\n" });
  const tr = tracker(cwd);
  const seconds = Math.floor(Date.now() / 1000);
  utimesSync(join(cwd, "a.txt"), seconds, seconds);
  for (const [scan, next] of [[() => tr.snapshot(), "two\n"], [() => tr.snapshotAsync(), "six\n"]]) {
    const before = (await scan()).get("a.txt").hash;
    writeFileSync(join(cwd, "a.txt"), next);
    utimesSync(join(cwd, "a.txt"), seconds, seconds);
    assert.notEqual((await scan()).get("a.txt").hash, before);
  }
  assert.deepEqual(tr.changes().map((c) => c.path), ["a.txt"]);
});

test("agent paths are matched after normalization, and root names starting with '..' are inside cwd", () => {
  const big = "x".repeat(100) + "\n";
  const cwd = project({ "big.txt": big, "..env": big, "sub/c.txt": big });
  const t = tracker(cwd, { maxFileBytes: 10 });
  t.observe({ sessionUpdate: "tool_call", toolCallId: "1", kind: "edit", locations: [{ path: "./big.txt" }, { path: join(cwd, "..env") }, { path: "sub/../sub/./c.txt" }, { path: "../outside.txt" }] });
  for (const name of ["big.txt", "..env", "sub/c.txt"]) writeFileSync(join(cwd, name), "changed\n");
  const diff = t.diff();
  assert.equal(readdirSync(join(t.baselineDir, "objects")).length, 1);
  for (const name of ["big.txt", "..env", "sub/c.txt"]) assert.match(diff, new RegExp(`--- a/${name.replace(/\./g, "\\.")}\\n\\+\\+\\+ b/[^\\n]+\\n@@[^\\n]+\\n-x{100}\\n\\+changed`));
});

test("reading a path that became a FIFO is refused without blocking on the open", { skip: process.platform === "win32" }, () => {
  const cwd = project({});
  const fifo = join(cwd, "pipe");
  assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
  const script = `import { readVerified } from ${JSON.stringify(new URL("../src/core/change-tracker.js", import.meta.url).href)};
try { readVerified(${JSON.stringify(fifo)}, 1024); console.log("read"); } catch (err) { console.log(err.code); }`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 5000 });
  assert.equal(child.signal, null, "the read blocked on the FIFO");
  assert.equal(child.stdout.trim(), "EINVAL");
});

test("verifiedDiff reads files asynchronously within its deadline and still verifies an oversized file", async () => {
  const cwd = project({ "big.bin": "" });
  const t = tracker(cwd, { maxDiffFileBytes: 1024 });
  writeFileSync(join(cwd, "big.bin"), Buffer.alloc(64 * 1024 * 1024, 0x61));
  const changes = await t.changesAsync({ fresh: true });
  const snap = t.lastSnapshot;
  const pending = t.verifiedDiff({ changes, snapshot: snap, timeoutMs: 1 });
  assert.ok(pending instanceof Promise, "verification runs on the bounded async path");
  await assert.rejects(pending, (err) => err.code === "snapshot_timeout");
  const aborted = new AbortController();
  aborted.abort(new Error("stop"));
  await assert.rejects(t.verifiedDiff({ changes, snapshot: snap, signal: aborted.signal }), /stop/);
  const ok = await t.verifiedDiff({ changes, snapshot: snap });
  assert.deepEqual(ok.mismatched, []);
  assert.match(ok.text, /over the 1024-byte diff limit/);
  writeFileSync(join(cwd, "big.bin"), Buffer.alloc(64 * 1024 * 1024, 0x62));
  assert.deepEqual((await t.verifiedDiff({ changes, snapshot: snap })).mismatched, ["big.bin"]);
});

// A file handle whose content is `total` bytes of `byte`, read `chunk` bytes at a time, whatever its stat said.
function growingHandle(total, chunk, byte = 0x61) {
  let left = total;
  const reads = [];
  return {
    reads,
    async read(buffer, offset, length) {
      const n = Math.min(left, length, chunk);
      buffer.fill(byte, offset, offset + n);
      left -= n;
      reads.push(n);
      return { bytesRead: n };
    },
  };
}

test("readHandle keeps content only within its limit, even when the file grows past it while read, and hashes it all", async () => {
  const buffer = Buffer.alloc(1024);
  const small = await readHandle(growingHandle(3000, 1024), buffer, undefined, 4096);
  assert.equal(small.size, 3000);
  assert.equal(small.data.length, 3000);
  assert.equal(small.blob, sha256(Buffer.alloc(3000, 0x61)));
  const grown = await readHandle(growingHandle(10_000, 1024), buffer, undefined, 4096);
  assert.equal(grown.data, undefined, "content past the limit is dropped, not kept");
  assert.equal(grown.size, 10_000);
  assert.equal(grown.blob, sha256(Buffer.alloc(10_000, 0x61)));
  const hashOnly = await readHandle(growingHandle(3000, 1024), buffer, undefined, -1);
  assert.equal(hashOnly.data, undefined);
  assert.equal(hashOnly.blob, sha256(Buffer.alloc(3000, 0x61)));
  const aborted = new AbortController();
  aborted.abort(new Error("stop"));
  await assert.rejects(readHandle(growingHandle(3000, 1024), buffer, aborted.signal, 4096), /stop/);
});

test("verifiedDiff within a small budget truncates the text but still verifies every changed file", async () => {
  const files = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`f${i}.txt`, "old\n"]));
  const cwd = project(files);
  const t = tracker(cwd);
  for (const name of Object.keys(files)) writeFileSync(join(cwd, name), `${"x".repeat(400)}\n`);
  const changes = await t.changesAsync({ fresh: true });
  const snap = t.lastSnapshot;
  writeFileSync(join(cwd, "f5.txt"), `${"y".repeat(400)}\n`);
  const verified = await t.verifiedDiff({ changes, snapshot: snap, maxBytes: 500 });
  assert.match(verified.text, /diff truncated at 500 characters; 6 files changed/);
  assert.doesNotMatch(verified.text, /f5\.txt/);
  assert.deepEqual(verified.mismatched, ["f5.txt"]);
});

test("verifiedDiff refuses a captured baseline copy that is missing or no longer matches its hash", async () => {
  for (const tamper of ["replace", "remove", "symlink"]) {
    const cwd = project({ "a.txt": "original\n" });
    const t = tracker(cwd);
    const object = join(t.objectsDir, sha256("original\n"));
    writeFileSync(join(cwd, "a.txt"), "edited\n");
    const changes = await t.changesAsync({ fresh: true });
    if (tamper === "replace") writeFileSync(object, "FORGED BEFORE\n");
    if (tamper === "remove") rmSync(object);
    if (tamper === "symlink") {
      writeFileSync(join(cwd, "decoy"), "FORGED BEFORE\n");
      rmSync(object);
      symlinkSync(join(cwd, "decoy"), object);
    }
    await assert.rejects(t.verifiedDiff({ changes, snapshot: t.lastSnapshot }), (err) => err.code === "baseline_mismatch" && /a\.txt/.test(err.message), tamper);
    const diff = t.diff({ changes });
    assert.doesNotMatch(diff, /FORGED/, tamper);
    assert.match(diff, /baseline copy is missing or does not match/, tamper);
  }
});

test("the verification deadline covers file reads, not diff rendering", async (t) => {
  const cwd = project({ "first.txt": "old\n", "second.txt": "a\n" });
  const tr = tracker(cwd);
  writeFileSync(join(cwd, "first.txt"), "new\n");
  writeFileSync(join(cwd, "second.txt"), "b\n");
  const [first, second] = await tr.changesAsync({ fresh: true });
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const timeoutMs = 10;
  let clock = 0;
  const changes = {
    *[Symbol.iterator]() {
      yield first;
      // The first file was rendered before iteration resumed.
      clock += 2 * timeoutMs;
      t.mock.timers.tick(2 * timeoutMs);
      yield second;
    },
  };
  const verified = await tr.verifiedDiff({ changes, snapshot: tr.lastSnapshot, timeoutMs, now: () => clock });
  assert.deepEqual(verified.mismatched, []);
  assert.match(verified.text, /\+new/);
  assert.match(verified.text, /\+b/);
});

test("verifiedDiff still checks captured baseline copies past the truncation point", async () => {
  const files = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`f${i}.txt`, `old ${i}\n`]));
  const cwd = project(files);
  const t = tracker(cwd);
  for (const name of Object.keys(files)) writeFileSync(join(cwd, name), `${"x".repeat(400)}\n`);
  const changes = await t.changesAsync({ fresh: true });
  writeFileSync(join(t.objectsDir, sha256("old 5\n")), "FORGED BEFORE\n");
  await assert.rejects(t.verifiedDiff({ changes, snapshot: t.lastSnapshot, maxBytes: 500 }), (err) => err.code === "baseline_mismatch" && /f5\.txt/.test(err.message));
  rmSync(join(t.objectsDir, sha256("old 5\n")));
  await assert.rejects(t.verifiedDiff({ changes, snapshot: t.lastSnapshot, maxBytes: 500 }), (err) => err.code === "baseline_mismatch" && /f5\.txt/.test(err.message));
});

test("a read step that ends past the verification deadline fails even before its timer fires", async () => {
  const io = readBudget({ timeoutMs: 20, label: "Diff verification" });
  const busy = async () => {
    const until = performance.now() + 40;
    while (performance.now() < until);
    return "done";
  };
  await assert.rejects(io(busy), (err) => err.code === "snapshot_timeout" && /Diff verification exceeded 20ms/.test(err.message));
  assert.equal(await readBudget({ timeoutMs: 1000, label: "Diff verification" })(async () => "done"), "done");
});

function gitProject(files) {
  const cwd = project(files);
  const git = (...args) => {
    const run = spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "init.defaultRefFormat=files", ...args], {
      cwd,
      encoding: "utf8",
      env: { ...process.env, GIT_DEFAULT_REF_FORMAT: "files" },
    });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim();
  };
  git("init", "-q");
  git("add", ".");
  git("commit", "-qm", "init");
  return { cwd, git };
}

test("an uncaptured file's diff compares with the run-start commit even after the builder commits its edit", async (t) => {
  if (spawnSync("git", ["--version"]).status !== 0) return t.skip("git not installed");
  const { cwd, git } = gitProject({ "big.txt": "old line\n".repeat(5) });
  const tr = tracker(cwd, { maxFileBytes: 10 });
  writeFileSync(join(cwd, "big.txt"), "new line\n");
  git("commit", "-qam", "builder edit");
  const changes = await tr.changesAsync({ fresh: true });
  const verified = await tr.verifiedDiff({ changes, snapshot: tr.lastSnapshot });
  assert.deepEqual(verified.mismatched, []);
  assert.match(verified.text, /-old line[\s\S]*\+new line/);
  assert.match(tr.diff({ changes }), /-old line[\s\S]*\+new line/);
});

test("an uncaptured file's diff still shows the reviewed change after HEAD advances", async (t) => {
  if (spawnSync("git", ["--version"]).status !== 0) return t.skip("git not installed");
  const { cwd, git } = gitProject({ "big.txt": "old line\n".repeat(5) });
  const tr = tracker(cwd, { maxFileBytes: 10 });
  writeFileSync(join(cwd, "big.txt"), "new line\n");
  const changes = await tr.changesAsync({ fresh: true });
  const reviewed = await tr.verifiedDiff({ changes, snapshot: tr.lastSnapshot });
  git("commit", "-qam", "after review");
  const settled = await tr.verifiedDiff({ changes, snapshot: tr.lastSnapshot });
  assert.match(settled.text, /-old line[\s\S]*\+new line/);
  assert.equal(settled.text, reviewed.text);
});

test("an uncaptured file whose run-start commit copy differs from the baseline fails verification", async (t) => {
  if (spawnSync("git", ["--version"]).status !== 0) return t.skip("git not installed");
  const { cwd } = gitProject({ "big.txt": "committed line\n".repeat(5) });
  writeFileSync(join(cwd, "big.txt"), "uncommitted line\n".repeat(5));
  const tr = tracker(cwd, { maxFileBytes: 10 });
  writeFileSync(join(cwd, "big.txt"), "new line\n");
  const changes = await tr.changesAsync({ fresh: true });
  await assert.rejects(
    tr.verifiedDiff({ changes, snapshot: tr.lastSnapshot }),
    (err) => err.code === "baseline_mismatch" && /The run-start commit baseline for big\.txt could not be verified/.test(err.message),
  );
  const diff = tr.diff({ changes });
  assert.doesNotMatch(diff, /committed line/);
});

test("an uncaptured file that is not in the run-start commit is reported without a diff", async (t) => {
  if (spawnSync("git", ["--version"]).status !== 0) return t.skip("git not installed");
  const { cwd, git } = gitProject({ "tracked.txt": "t\n" });
  writeFileSync(join(cwd, "big.txt"), "old line\n".repeat(5));
  const tr = tracker(cwd, { maxFileBytes: 10 });
  git("add", "big.txt");
  git("commit", "-qm", "builder adds the untracked file");
  writeFileSync(join(cwd, "big.txt"), "new line\n");
  const changes = await tr.changesAsync({ fresh: true });
  const verified = await tr.verifiedDiff({ changes, snapshot: tr.lastSnapshot });
  assert.match(verified.text, /no baseline copy was captured/);
  assert.doesNotMatch(verified.text, /\+new line/);
});

test("the verification budget is shared: steps that each fit fail once their sum passes it", async () => {
  let clock = 0;
  const now = () => clock;
  const step = async () => {
    clock += 60;
    return "read";
  };
  assert.equal(await readBudget({ timeoutMs: 100, label: "Diff verification", now })(step), "read");
  const io = readBudget({ timeoutMs: 100, label: "Diff verification", now });
  assert.equal(await io(step), "read");
  await assert.rejects(io(step), (err) => err.code === "snapshot_timeout" && /Diff verification exceeded 100ms/.test(err.message));
});

test("verifiedDiff fails with baseline_mismatch when Git becomes unavailable for an uncaptured file", async (t) => {
  if (spawnSync("git", ["--version"]).status !== 0) return t.skip("git not installed");
  const { cwd } = gitProject({ "big.txt": "old line\n".repeat(5) });
  const tr = tracker(cwd, { maxFileBytes: 10 });
  writeFileSync(join(cwd, "big.txt"), "new line\n");
  const changes = await tr.changesAsync({ fresh: true });
  const reviewed = await tr.verifiedDiff({ changes, snapshot: tr.lastSnapshot });
  assert.match(reviewed.text, /-old line/);
  rmSync(join(cwd, ".git"), { recursive: true, force: true });
  await assert.rejects(
    tr.verifiedDiff({ changes, snapshot: tr.lastSnapshot }),
    (err) => err.code === "baseline_mismatch" && /The run-start commit baseline for big\.txt could not be verified/.test(err.message),
  );
});

test("verifiedDiff still checks a previously verified Git baseline copy even after truncation drops its diff", async (t) => {
  if (spawnSync("git", ["--version"]).status !== 0) return t.skip("git not installed");
  const { cwd } = gitProject({ "b.txt": "old line\n".repeat(5) });
  const tr = tracker(cwd, { maxFileBytes: 10 });
  writeFileSync(join(cwd, "b.txt"), "new line\n");
  const firstChanges = await tr.changesAsync({ fresh: true });
  const reviewed = await tr.verifiedDiff({ changes: firstChanges, snapshot: tr.lastSnapshot });
  assert.match(reviewed.text, /-old line/);
  // Force truncation before b.txt with an earlier file, confirm b.txt is omitted, then break Git.
  writeFileSync(join(cwd, "a.txt"), `${"x".repeat(400)}\n`);
  const changes = await tr.changesAsync({ fresh: true });
  const truncated = await tr.verifiedDiff({ changes, snapshot: tr.lastSnapshot, maxBytes: 200 });
  assert.match(truncated.text, /diff truncated/);
  assert.doesNotMatch(truncated.text, /b\.txt/);
  rmSync(join(cwd, ".git"), { recursive: true, force: true });
  await assert.rejects(
    tr.verifiedDiff({ changes, snapshot: tr.lastSnapshot, maxBytes: 200 }),
    (err) => err.code === "baseline_mismatch" && /b\.txt/.test(err.message),
  );
});

test("verifiedDiff fails when a previously verified Git baseline entry becomes unreadable via git replace", async (t) => {
  if (spawnSync("git", ["--version"]).status !== 0) return t.skip("git not installed");
  const { cwd, git } = gitProject({ "b.txt": "old line\n".repeat(5), "keep.txt": "k\n" });
  const startHead = git("rev-parse", "HEAD");
  const tr = tracker(cwd, { maxFileBytes: 10 });
  writeFileSync(join(cwd, "b.txt"), "new line\n");
  const changes = await tr.changesAsync({ fresh: true });
  const first = await tr.verifiedDiff({ changes, snapshot: tr.lastSnapshot });
  assert.match(first.text, /-old line/);
  // Hide b.txt in a replacement commit for startHead so ls-tree succeeds with empty stdout.
  git("rm", "--cached", "-q", "b.txt");
  git("commit", "-qm", "drop b");
  const withoutB = git("rev-parse", "HEAD");
  git("replace", startHead, withoutB);
  await assert.rejects(
    tr.verifiedDiff({ changes, snapshot: tr.lastSnapshot }),
    (err) => err.code === "baseline_mismatch" && /The run-start commit baseline for b\.txt could not be verified.*is no longer readable/.test(err.message),
  );
  const syncFallback = tr.diff({ changes });
  assert.match(syncFallback, /does not match the baseline/);
  assert.doesNotMatch(syncFallback, /no baseline copy was captured/);
});

test("an uncaptured file fails verification when the repository's existing HEAD or ref store is corrupt", async (t) => {
  if (spawnSync("git", ["--version"]).status !== 0) return t.skip("git not installed");
  const cases = [
    ["corrupt-oid", ({ cwd, git }) => writeFileSync(join(cwd, ".git", git("symbolic-ref", "HEAD")), "corrupt-oid\n")],
    ["zero-oid", ({ cwd, git }) => writeFileSync(join(cwd, ".git", git("symbolic-ref", "HEAD")), "0000000000000000000000000000000000000000\n")],
    ["malformed detached HEAD", ({ cwd }) => writeFileSync(join(cwd, ".git", "HEAD"), "corrupt-head\n")],
    ["detached nonexistent OID", ({ cwd }) => writeFileSync(join(cwd, ".git", "HEAD"), `${"a".repeat(40)}\n`)],
    [
      "corrupt gitfile in linked worktree",
      ({ cwd, git, cleanup }) => {
        const wt = realpathSync(mkdtempSync(join(tmpdir(), "pi-tracker-wt-")));
        cleanup.push(wt);
        git("worktree", "add", "-q", "-b", "wt", wt);
        writeFileSync(join(wt, ".git"), "corrupt-gitfile\n");
        return wt;
      },
    ],
    [
      "dangling .git symlink",
      ({ cwd }) => {
        rmSync(join(cwd, ".git"), { recursive: true, force: true });
        symlinkSync(join(cwd, "missing-git"), join(cwd, ".git"));
      },
    ],
    [
      "packed repo missing .git/refs with corrupt HEAD",
      ({ cwd, git }) => {
        git("pack-refs", "--all");
        rmSync(join(cwd, ".git", "refs"), { recursive: true, force: true });
        writeFileSync(join(cwd, ".git", "HEAD"), "corrupt-head\n");
      },
    ],
    [
      "dangling loose ref symlink",
      ({ cwd, git }) => {
        const refPath = join(cwd, ".git", git("symbolic-ref", "HEAD"));
        rmSync(refPath);
        symlinkSync(join(cwd, "missing-target"), refPath);
      },
    ],
    [
      "linked worktree private ref dangling symlink",
      ({ cwd, git, cleanup }) => {
        const wt = realpathSync(mkdtempSync(join(tmpdir(), "pi-tracker-wt-")));
        cleanup.push(wt);
        git("worktree", "add", "-q", "-b", "wt", wt);
        spawnSync("git", ["symbolic-ref", "HEAD", "refs/worktree/local"], { cwd: wt, encoding: "utf8" });
        const gitDir = spawnSync("git", ["rev-parse", "--git-dir"], { cwd: wt, encoding: "utf8" }).stdout.trim();
        const refPath = join(gitDir, "refs", "worktree", "local");
        mkdirSync(join(refPath, ".."), { recursive: true });
        symlinkSync(join(wt, "missing-target"), refPath);
        return wt;
      },
    ],
    [
      "ENOTDIR intermediate loose ref path",
      ({ cwd, git }) => {
        const refPath = join(cwd, ".git", git("symbolic-ref", "HEAD"));
        rmSync(refPath);
        rmSync(join(cwd, ".git", "refs", "heads"), { recursive: true, force: true });
        writeFileSync(join(cwd, ".git", "refs", "heads"), "not-a-dir\n");
      },
    ],
    [
      "malformed packed-refs record",
      ({ cwd, git }) => {
        git("pack-refs", "--all");
        const packed = join(cwd, ".git", "packed-refs");
        writeFileSync(packed, `${readFileSync(packed, "utf8").trimEnd()} garbage\n`);
      },
    ],
    [
      "malformed packed-refs peel line",
      ({ cwd, git }) => {
        git("pack-refs", "--all");
        git("symbolic-ref", "HEAD", "refs/heads/unborn");
        const packed = join(cwd, ".git", "packed-refs");
        writeFileSync(packed, `${readFileSync(packed, "utf8")}^badpeel\n`);
      },
    ],
    [
      "malformed packed-refs oid length",
      ({ cwd, git }) => {
        git("pack-refs", "--all");
        git("symbolic-ref", "HEAD", "refs/heads/unborn");
        writeFileSync(join(cwd, ".git", "packed-refs"), `${"a".repeat(41)} refs/heads/other\n`);
      },
    ],
    [
      "dangling packed-refs symlink",
      ({ cwd, git }) => {
        git("pack-refs", "--all");
        git("symbolic-ref", "HEAD", "refs/heads/unborn");
        const packed = join(cwd, ".git", "packed-refs");
        rmSync(packed);
        symlinkSync(join(cwd, "missing-packed"), packed);
      },
    ],
    ["missing tag ref in HEAD", ({ cwd }) => writeFileSync(join(cwd, ".git", "HEAD"), "ref: refs/tags/missing\n")],
    [
      "non-commit HEAD branch ref",
      ({ cwd, git }) => {
        const blobOid = git("rev-parse", "HEAD:big.txt");
        git("pack-refs", "--all");
        const packed = join(cwd, ".git", "packed-refs");
        writeFileSync(packed, `${readFileSync(packed, "utf8")}${blobOid} refs/heads/blobbranch\n`);
        writeFileSync(join(cwd, ".git", "HEAD"), "ref: refs/heads/blobbranch\n");
      },
    ],
    [
      "dangling loose ref and packed-refs symlinks in gitdir ending with space or CR",
      ({ cleanup }) => {
        const workDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-tracker-work-")));
        const baseTmp = realpathSync(mkdtempSync(join(tmpdir(), "pi-tracker-spbase-")));
        const spaceDir = join(baseTmp, "gitdir ");
        cleanup.push(baseTmp, workDir);
        writeFileSync(join(workDir, "big.txt"), "old line\n".repeat(5));
        const runGit = (...args) =>
          spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultRefFormat=files", ...args], {
            cwd: workDir,
            encoding: "utf8",
            env: { ...process.env, GIT_DEFAULT_REF_FORMAT: "files" },
          });
        assert.equal(runGit("init", "-q", `--separate-git-dir=${spaceDir}`).status, 0);
        assert.equal(runGit("add", ".").status, 0);
        assert.equal(runGit("commit", "-qm", "init").status, 0);
        assert.equal(runGit("pack-refs", "--all").status, 0);
        assert.equal(runGit("symbolic-ref", "HEAD", "refs/heads/unborn").status, 0);
        const packed = join(spaceDir, "packed-refs");
        rmSync(packed);
        symlinkSync(join(workDir, "missing-packed"), packed);
        return workDir;
      },
    ],
    [
      "dangling loose ref symlink in gitdir ending with space",
      ({ cleanup }) => {
        const workDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-tracker-work2-")));
        const baseTmp = realpathSync(mkdtempSync(join(tmpdir(), "pi-tracker-sp2-")));
        const spaceDir = join(baseTmp, "gitdir ");
        cleanup.push(baseTmp, workDir);
        writeFileSync(join(workDir, "big.txt"), "old line\n".repeat(5));
        const runGit = (...args) =>
          spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultRefFormat=files", ...args], {
            cwd: workDir,
            encoding: "utf8",
            env: { ...process.env, GIT_DEFAULT_REF_FORMAT: "files" },
          });
        assert.equal(runGit("init", "-q", `--separate-git-dir=${spaceDir}`).status, 0);
        assert.equal(runGit("add", ".").status, 0);
        assert.equal(runGit("commit", "-qm", "init").status, 0);
        const branchRef = runGit("symbolic-ref", "HEAD").stdout.trim();
        const refFile = join(spaceDir, branchRef);
        rmSync(refFile);
        symlinkSync(join(workDir, "missing-ref"), refFile);
        return workDir;
      },
    ],
    [
      "malformed detached HEAD in relative GIT_DIR without .git entry",
      ({ cleanup }) => {
        const workDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-tracker-gitdir-")));
        cleanup.push(workDir);
        writeFileSync(join(workDir, "big.txt"), "old line\n".repeat(5));
        const oldGitDir = process.env.GIT_DIR;
        const oldWorkTree = process.env.GIT_WORK_TREE;
        cleanup.push({
          restore() {
            if (oldGitDir === undefined) delete process.env.GIT_DIR;
            else process.env.GIT_DIR = oldGitDir;
            if (oldWorkTree === undefined) delete process.env.GIT_WORK_TREE;
            else process.env.GIT_WORK_TREE = oldWorkTree;
          },
        });
        process.env.GIT_DIR = "custom-git";
        process.env.GIT_WORK_TREE = ".";
        const runGit = (...args) =>
          spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultRefFormat=files", ...args], {
            cwd: workDir,
            encoding: "utf8",
            env: { ...process.env, GIT_DEFAULT_REF_FORMAT: "files" },
          });
        assert.equal(runGit("init", "-q").status, 0);
        assert.equal(runGit("add", ".").status, 0);
        assert.equal(runGit("commit", "-qm", "init").status, 0);
        writeFileSync(join(workDir, "custom-git", "HEAD"), "corrupt-head\n");
        return workDir;
      },
    ],
    [
      "dangling loose ref symlink in relative GIT_DIR with leading space",
      ({ cleanup }) => {
        const workDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-tracker-lead-")));
        cleanup.push(workDir);
        writeFileSync(join(workDir, "big.txt"), "old line\n".repeat(5));
        const oldGitDir = process.env.GIT_DIR;
        const oldWorkTree = process.env.GIT_WORK_TREE;
        cleanup.push({
          restore() {
            if (oldGitDir === undefined) delete process.env.GIT_DIR;
            else process.env.GIT_DIR = oldGitDir;
            if (oldWorkTree === undefined) delete process.env.GIT_WORK_TREE;
            else process.env.GIT_WORK_TREE = oldWorkTree;
          },
        });
        process.env.GIT_DIR = " .git-lead";
        process.env.GIT_WORK_TREE = ".";
        const runGit = (...args) =>
          spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultRefFormat=files", ...args], {
            cwd: workDir,
            encoding: "utf8",
            env: { ...process.env, GIT_DEFAULT_REF_FORMAT: "files" },
          });
        assert.equal(runGit("init", "-q").status, 0);
        assert.equal(runGit("add", ".").status, 0);
        assert.equal(runGit("commit", "-qm", "init").status, 0);
        const branchRef = runGit("symbolic-ref", "HEAD").stdout.trim();
        const refFile = join(workDir, " .git-lead", branchRef);
        rmSync(refFile);
        symlinkSync(join(workDir, "missing-ref"), refFile);
        return workDir;
      },
    ],
    ...["dangling-ref", "dangling-packed", "malformed-head"].map((kind) => [
      `GIT_DIR via symlink parent (${kind})`,
      ({ cleanup }) => {
        const root = realpathSync(mkdtempSync(join(tmpdir(), `pi-tracker-symlink-${kind}-`)));
        const workDir = join(root, "work");
        const metadata = join(root, "real", "metadata");
        const child = join(root, "real", "child");
        mkdirSync(workDir, { recursive: true });
        mkdirSync(child, { recursive: true });
        symlinkSync(child, join(workDir, "via"));
        cleanup.push(root);
        writeFileSync(join(workDir, "big.txt"), "old line\n".repeat(5));
        const oldGitDir = process.env.GIT_DIR;
        const oldWorkTree = process.env.GIT_WORK_TREE;
        cleanup.push({
          restore() {
            if (oldGitDir === undefined) delete process.env.GIT_DIR;
            else process.env.GIT_DIR = oldGitDir;
            if (oldWorkTree === undefined) delete process.env.GIT_WORK_TREE;
            else process.env.GIT_WORK_TREE = oldWorkTree;
          },
        });
        process.env.GIT_DIR = "via/../metadata";
        process.env.GIT_WORK_TREE = ".";
        const runGit = (...args) =>
          spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultRefFormat=files", ...args], {
            cwd: workDir,
            encoding: "utf8",
            env: { ...process.env, GIT_DEFAULT_REF_FORMAT: "files" },
          });
        assert.equal(runGit("init", "-q").status, 0);
        const ref = runGit("symbolic-ref", "HEAD").stdout.trim();
        if (kind === "dangling-ref") symlinkSync(join(root, "missing"), join(metadata, ref));
        if (kind === "dangling-packed") symlinkSync(join(root, "missing"), join(metadata, "packed-refs"));
        if (kind === "malformed-head") writeFileSync(join(metadata, "HEAD"), "corrupt-head\n");
        return workDir;
      },
    ]),
    ...(process.platform === "win32"
      ? []
      : [
          [
            "dangling packed-refs symlink in gitdir ending with carriage return",
            ({ cleanup }) => {
              const workDir = realpathSync(mkdtempSync(join(tmpdir(), "pi-tracker-work3-")));
              const baseTmp = realpathSync(mkdtempSync(join(tmpdir(), "pi-tracker-cr-")));
              const crDir = join(baseTmp, "gitdir\r");
              cleanup.push(baseTmp, workDir);
              writeFileSync(join(workDir, "big.txt"), "old line\n".repeat(5));
              const oldGitDir = process.env.GIT_DIR;
              const oldWorkTree = process.env.GIT_WORK_TREE;
              cleanup.push({
                restore() {
                  if (oldGitDir === undefined) delete process.env.GIT_DIR;
                  else process.env.GIT_DIR = oldGitDir;
                  if (oldWorkTree === undefined) delete process.env.GIT_WORK_TREE;
                  else process.env.GIT_WORK_TREE = oldWorkTree;
                },
              });
              process.env.GIT_DIR = crDir;
              process.env.GIT_WORK_TREE = workDir;
              const runGit = (...args) =>
                spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "init.defaultRefFormat=files", ...args], {
            cwd: workDir,
            encoding: "utf8",
            env: { ...process.env, GIT_DEFAULT_REF_FORMAT: "files" },
          });
              assert.equal(runGit("init", "-q").status, 0);
              assert.equal(runGit("add", ".").status, 0);
              assert.equal(runGit("commit", "-qm", "init").status, 0);
              assert.equal(runGit("pack-refs", "--all").status, 0);
              assert.equal(runGit("symbolic-ref", "HEAD", "refs/heads/unborn").status, 0);
              const packed = join(crDir, "packed-refs");
              rmSync(packed);
              symlinkSync(join(workDir, "missing-packed"), packed);
              return workDir;
            },
          ],
        ]),
    [
      "relative GIT_CEILING_DIRECTORIES ignores ceiling and detects corrupt parent",
      ({ cleanup }) => {
        const parent = realpathSync(mkdtempSync(join(tmpdir(), "pi-tracker-relceil-")));
        const sub = join(parent, "sub");
        mkdirSync(sub);
        cleanup.push(parent);
        writeFileSync(join(sub, "big.txt"), "old line\n".repeat(5));
        spawnSync("git", ["init", "-q"], { cwd: parent });
        writeFileSync(join(parent, ".git", "HEAD"), "corrupt-head\n");
        const oldCeiling = process.env.GIT_CEILING_DIRECTORIES;
        cleanup.push({
          restore() {
            if (oldCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
            else process.env.GIT_CEILING_DIRECTORIES = oldCeiling;
          },
        });
        process.env.GIT_CEILING_DIRECTORIES = relative(process.cwd(), parent);
        return sub;
      },
    ],
    [
      "empty component in GIT_CEILING_DIRECTORIES skips symlink resolution and path cleanup",
      ({ cleanup }) => {
        const base = realpathSync(mkdtempSync(join(tmpdir(), "pi-tracker-symceil-")));
        const parent = join(base, "realparent");
        const link = join(base, "linkparent");
        const sub = join(parent, "sub");
        mkdirSync(sub, { recursive: true });
        symlinkSync(parent, link);
        cleanup.push(base);
        writeFileSync(join(sub, "big.txt"), "old line\n".repeat(5));
        spawnSync("git", ["init", "-q"], { cwd: parent });
        writeFileSync(join(parent, ".git", "HEAD"), "corrupt-head\n");
        const oldCeiling = process.env.GIT_CEILING_DIRECTORIES;
        cleanup.push({
          restore() {
            if (oldCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
            else process.env.GIT_CEILING_DIRECTORIES = oldCeiling;
          },
        });
        process.env.GIT_CEILING_DIRECTORIES = `${delimiter}${link}${delimiter}${parent}/.${delimiter}${parent}//`;
        return sub;
      },
    ],
    [
      "symlink/.. in GIT_CEILING_DIRECTORIES resolves symlink before .. and detects corrupt parent",
      ({ cleanup }) => {
        const base = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-tracker-linkdotdot-")));
        const parent = join(base, "parent");
        const sub = join(parent, "sub");
        const elsewhere = join(base, "elsewhere");
        const target = join(elsewhere, "target");
        mkdirSync(sub, { recursive: true });
        mkdirSync(target, { recursive: true });
        symlinkSync(target, join(parent, "link"));
        cleanup.push(base);
        writeFileSync(join(sub, "big.txt"), "old line\n".repeat(5));
        spawnSync("git", ["init", "-q"], { cwd: parent });
        writeFileSync(join(parent, ".git", "HEAD"), "corrupt-head\n");
        const oldCeiling = process.env.GIT_CEILING_DIRECTORIES;
        cleanup.push({
          restore() {
            if (oldCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
            else process.env.GIT_CEILING_DIRECTORIES = oldCeiling;
          },
        });
        process.env.GIT_CEILING_DIRECTORIES = `${parent}/link/..`;
        assert.deepEqual([...gitCeilings(`${parent}/link/..`)], [elsewhere]);
        return sub;
      },
    ],
    ...(process.platform === "win32"
      ? []
      : [
          [
            "non-regular packed-refs symlink target",
            ({ cwd, git }) => {
              git("pack-refs", "--all");
              git("symbolic-ref", "HEAD", "refs/heads/unborn");
              const packed = join(cwd, ".git", "packed-refs");
              rmSync(packed);
              symlinkSync("/dev/null", packed);
            },
          ],
        ]),
  ];
  for (const [label, corrupt] of cases) {
    const cleanup = [];
    try {
      const { cwd, git } = gitProject({ "big.txt": "old line\n".repeat(5) });
      cleanup.push(cwd);
      const target = corrupt({ cwd, git, cleanup }) ?? cwd;
      const tr = tracker(target, { maxFileBytes: 10 });
      writeFileSync(join(target, "big.txt"), "new line\n");
      const changes = await tr.changesAsync({ fresh: true });
      await assert.rejects(tr.verifiedDiff({ changes, snapshot: tr.lastSnapshot }), (err) => err.code === "baseline_mismatch" && /big\.txt/.test(err.message), label);
      assert.doesNotMatch(tr.diff({ changes }), /no baseline copy was captured/, label);

      const trAsync = new ChangeTracker({ cwd: target, runDir: join(target, ".pi-dispatch", "runs", "r2"), maxFileBytes: 10 });
      writeFileSync(join(target, "big.txt"), "old line\n".repeat(5));
      await trAsync.beginAsync();
      writeFileSync(join(target, "big.txt"), "new line\n");
      const asyncChanges = await trAsync.changesAsync({ fresh: true });
      await assert.rejects(trAsync.verifiedDiff({ changes: asyncChanges, snapshot: trAsync.lastSnapshot }), (err) => err.code === "baseline_mismatch" && /big\.txt/.test(err.message), `${label} async`);
    } finally {
      for (const item of cleanup.reverse()) {
        if (typeof item === "string") rmSync(item, { recursive: true, force: true });
        else item.restore();
      }
    }
  }
});

test("genuine unborn branches (empty, large packed-refs) and minimal .git/HEAD stub allow uncaptured edits", async (t) => {
  if (spawnSync("git", ["--version"]).status !== 0) return t.skip("git not installed");
  const assertCleanUnborn = async (cwd, expectedGit, label) => {
    const trSync = tracker(cwd, { maxFileBytes: 10 });
    assert.equal(trSync.git, expectedGit, label);
    writeFileSync(join(cwd, "big.txt"), "new line\n");
    const syncChanges = await trSync.changesAsync({ fresh: true });
    const syncDiff = await trSync.verifiedDiff({ changes: syncChanges, snapshot: trSync.lastSnapshot });
    assert.deepEqual(syncDiff.mismatched, [], label);
    assert.match(syncDiff.text, /no baseline copy was captured/, label);

    const trAsync = new ChangeTracker({ cwd, runDir: join(cwd, ".pi-dispatch", "runs", "r2"), maxFileBytes: 10 });
    writeFileSync(join(cwd, "big.txt"), "old line\n".repeat(5));
    await trAsync.beginAsync();
    assert.equal(trAsync.git, expectedGit, `${label} async`);
    writeFileSync(join(cwd, "big.txt"), "new line\n");
    const asyncChanges = await trAsync.changesAsync({ fresh: true });
    const asyncDiff = await trAsync.verifiedDiff({ changes: asyncChanges, snapshot: trAsync.lastSnapshot });
    assert.deepEqual(asyncDiff.mismatched, [], `${label} async`);
    assert.match(asyncDiff.text, /no baseline copy was captured/, `${label} async`);
  };

  // Freshly initialized empty repository (git show-ref exits 1)
  const emptyRepo = project({ "big.txt": "old line\n".repeat(5) });
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: emptyRepo }).status, 0);
  await assertCleanUnborn(emptyRepo, true, "empty repo");

  // Large packed-refs (>1MB normal show-ref output) with unborn HEAD
  const { cwd: packedRepo, git } = gitProject({ "big.txt": "old line\n".repeat(5) });
  const commitOid = git("rev-parse", "HEAD");
  const manyTags = Array.from({ length: 20_000 }, (_, i) => `${commitOid} refs/tags/tag-${String(i).padStart(5, "0")}\n`).join("");
  writeFileSync(join(packedRepo, ".git", "packed-refs"), manyTags);
  git("symbolic-ref", "HEAD", "refs/heads/unborn");
  await assertCleanUnborn(packedRepo, true, "large packed-refs");

  // Healthy unborn repository accessed via symlink parent in GIT_DIR
  const symRoot = realpathSync(mkdtempSync(join(tmpdir(), "pi-tracker-symclean-")));
  const symWork = join(symRoot, "work");
  const symChild = join(symRoot, "real", "child");
  mkdirSync(symWork, { recursive: true });
  mkdirSync(symChild, { recursive: true });
  symlinkSync(symChild, join(symWork, "via"));
  writeFileSync(join(symWork, "big.txt"), "old line\n".repeat(5));
  const oldGitDir = process.env.GIT_DIR;
  const oldWorkTree = process.env.GIT_WORK_TREE;
  try {
    process.env.GIT_DIR = "via/../metadata";
    process.env.GIT_WORK_TREE = ".";
    assert.equal(spawnSync("git", ["init", "-q"], { cwd: symWork }).status, 0);
    await assertCleanUnborn(symWork, true, "GIT_DIR via symlink parent");
  } finally {
    if (oldGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = oldGitDir;
    if (oldWorkTree === undefined) delete process.env.GIT_WORK_TREE;
    else process.env.GIT_WORK_TREE = oldWorkTree;
    rmSync(symRoot, { recursive: true, force: true });
  }

  // Readable symlinked packed-refs targeting a regular file with unborn HEAD
  const { cwd: symPackedRepo, git: symPackedGit } = gitProject({ "big.txt": "old line\n".repeat(5) });
  symPackedGit("pack-refs", "--all");
  symPackedGit("symbolic-ref", "HEAD", "refs/heads/unborn");
  const packedFile = join(symPackedRepo, ".git", "packed-refs");
  const packedTarget = join(symPackedRepo, ".git", "real-packed-refs");
  writeFileSync(packedTarget, readFileSync(packedFile));
  rmSync(packedFile);
  symlinkSync(packedTarget, packedFile);
  await assertCleanUnborn(symPackedRepo, true, "readable packed-refs symlink");

  // Reftable repository on unborn branch
  const reftableRepo = project({ "big.txt": "old line\n".repeat(5) });
  if (spawnSync("git", ["init", "-q", "--ref-format=reftable"], { cwd: reftableRepo }).status === 0) {
    await assertCleanUnborn(reftableRepo, true, "reftable unborn repo");
  }

  // Non-Git subdirectory separated from a corrupt parent repository by GIT_CEILING_DIRECTORIES
  const ceilingRoot = realpathSync(mkdtempSync(join(tmpdir(), "pi-tracker-ceil-")));
  const ceilingSub = join(ceilingRoot, "sub");
  mkdirSync(ceilingSub);
  writeFileSync(join(ceilingSub, "big.txt"), "old line\n".repeat(5));
  spawnSync("git", ["init", "-q"], { cwd: ceilingRoot });
  writeFileSync(join(ceilingRoot, ".git", "HEAD"), "corrupt-head\n");
  const oldCeiling = process.env.GIT_CEILING_DIRECTORIES;
  try {
    process.env.GIT_CEILING_DIRECTORIES = ceilingRoot;
    await assertCleanUnborn(ceilingSub, false, "GIT_CEILING_DIRECTORIES stops corrupt parent walk");
  } finally {
    if (oldCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = oldCeiling;
    rmSync(ceilingRoot, { recursive: true, force: true });
  }

  // Explicit missing GIT_DIR stops discovery before walking corrupt ancestor repositories
  const missingEnvRoot = realpathSync(mkdtempSync(join(tmpdir(), "pi-tracker-missgitdir-")));
  const missingEnvSub = join(missingEnvRoot, "sub");
  mkdirSync(missingEnvSub);
  writeFileSync(join(missingEnvSub, "big.txt"), "old line\n".repeat(5));
  spawnSync("git", ["init", "-q"], { cwd: missingEnvRoot });
  writeFileSync(join(missingEnvRoot, ".git", "HEAD"), "corrupt-head\n");
  const prevGitDir = process.env.GIT_DIR;
  try {
    process.env.GIT_DIR = join(missingEnvRoot, "missing-gitdir");
    await assertCleanUnborn(missingEnvSub, false, "missing GIT_DIR skips ancestor corrupt parent");
    process.env.GIT_DIR = "";
    writeFileSync(join(missingEnvSub, "big.txt"), "old line\n".repeat(5));
    await assertCleanUnborn(missingEnvSub, false, "empty GIT_DIR skips ancestor corrupt parent");
  } finally {
    if (prevGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = prevGitDir;
    rmSync(missingEnvRoot, { recursive: true, force: true });
  }

  // Trailing single slash after empty ceiling entry still acts as a valid ceiling
  const slashRoot = realpathSync(mkdtempSync(join(tmpdir(), "pi-tracker-slashceil-")));
  const slashSub = join(slashRoot, "sub");
  mkdirSync(slashSub);
  writeFileSync(join(slashSub, "big.txt"), "old line\n".repeat(5));
  spawnSync("git", ["init", "-q"], { cwd: slashRoot });
  writeFileSync(join(slashRoot, ".git", "HEAD"), "corrupt-head\n");
  const prevSlashCeiling = process.env.GIT_CEILING_DIRECTORIES;
  try {
    process.env.GIT_CEILING_DIRECTORIES = `${delimiter}${slashRoot}/`;
    await assertCleanUnborn(slashSub, false, "single trailing slash after empty ceiling still stops");
  } finally {
    if (prevSlashCeiling === undefined) delete process.env.GIT_CEILING_DIRECTORIES;
    else process.env.GIT_CEILING_DIRECTORIES = prevSlashCeiling;
    rmSync(slashRoot, { recursive: true, force: true });
  }

  // Healthy bare repository nested inside a healthy worktree (git returns false cleanly)
  const { cwd: outerWorktree } = gitProject({ "outer.txt": "outer\n" });
  const nestedBare = join(outerWorktree, "bare.git");
  mkdirSync(nestedBare);
  assert.equal(spawnSync("git", ["init", "-q", "--bare"], { cwd: nestedBare }).status, 0);
  writeFileSync(join(nestedBare, "big.txt"), "old line\n".repeat(5));
  await assertCleanUnborn(nestedBare, false, "healthy bare repo inside worktree");

  assert.equal(parseGitEnvBool(""), false);
  assert.equal(parseGitEnvBool("0"), false);
  assert.equal(parseGitEnvBool("0x0"), false);
  assert.equal(parseGitEnvBool("0b"), false);
  assert.equal(parseGitEnvBool("0b0"), false);
  assert.equal(parseGitEnvBool("0b2"), false);
  assert.equal(parseGitEnvBool("0k"), false);
  assert.equal(parseGitEnvBool("off"), false);
  assert.equal(parseGitEnvBool("invalid"), false);
  assert.equal(parseGitEnvBool("\u00a02"), false);
  assert.equal(parseGitEnvBool(" 2 "), false);
  assert.equal(parseGitEnvBool("2 "), false);
  assert.equal(parseGitEnvBool(" true "), false);
  assert.equal(parseGitEnvBool("2g"), false);
  assert.equal(parseGitEnvBool("2147483648"), false);
  assert.equal(parseGitEnvBool("-2147483648"), false);
  assert.equal(parseGitEnvBool("1"), true);
  assert.equal(parseGitEnvBool(" 2"), true);
  assert.equal(parseGitEnvBool("-1"), true);
  assert.equal(parseGitEnvBool("0x2"), true);
  assert.equal(parseGitEnvBool("-0x2"), true);
  assert.equal(parseGitEnvBool("0b1"), true);
  assert.equal(parseGitEnvBool("0B1"), true);
  assert.equal(parseGitEnvBool("-0b1"), true);
  assert.equal(parseGitEnvBool("0b1k"), true);
  assert.equal(parseGitEnvBool("1k"), true);
  assert.equal(parseGitEnvBool("1g"), true);
  assert.equal(parseGitEnvBool("2147483647"), true);
  assert.equal(parseGitEnvBool("-2147483647"), true);
  assert.equal(parseGitEnvBool("yes"), true);
  assert.deepEqual([...gitCeilings(`${delimiter}${sep}`)], [sep]);
  assert.deepEqual([...gitCeilings(`${delimiter}${sep}${sep}`)], []);
  assert.deepEqual([...gitCeilings(`${delimiter}${sep}${sep}${sep}`)], [`${sep}${sep}`]);

  // Non-Git minimal .git/HEAD stub
  const stub = project({ ".git/HEAD": "ref", "big.txt": "old line\n".repeat(5) });
  await assertCleanUnborn(stub, false, "minimal .git/HEAD stub");
});

test("git helper failures and non-ENOENT packed-refs inspection errors fail closed", async (t) => {
  if (spawnSync("git", ["--version"]).status !== 0) return t.skip("git not installed");
  const { cwd } = gitProject({ "big.txt": "old line\n".repeat(5) });
  const binDir = mkdtempSync(join(tmpdir(), "pi-fake-git-"));
  const notADir = join(cwd, "regular-file");
  writeFileSync(notADir, "file");
  const realGit = "/usr/bin/git";
  const modes = ["fail-git-path", "fail-common-dir", "enotdir-loose-ref", "enotdir-packed-refs", "kill-show-ref", "kill-show-ref-verify"];
  const oldPath = process.env.PATH ?? "";
  try {
    for (const mode of modes) {
      writeFileSync(
        join(binDir, "git"),
        `#!/bin/sh
if [ "$1" = "rev-parse" ] && [ "$2" = "--is-inside-work-tree" ]; then echo true; exit 0; fi
if [ "$1" = "rev-parse" ] && [ "$2" = "--verify" ]; then exit 1; fi
if [ "$1" = "symbolic-ref" ]; then echo refs/heads/unborn; exit 0; fi
if [ "$1" = "rev-parse" ] && [ "$2" = "--git-path" ]; then
  if [ "$mode" = "fail-git-path" ]; then echo .git/refs/heads/unborn; exit 1; fi
  if [ "$mode" = "enotdir-loose-ref" ]; then echo "$notADir/sub"; exit 0; fi
  echo .git/refs/heads/unborn; exit 0
fi
if [ "$1" = "rev-parse" ] && [ "$2" = "--git-common-dir" ]; then
  if [ "$mode" = "fail-common-dir" ]; then echo .git; exit 1; fi
  if [ "$mode" = "enotdir-packed-refs" ]; then echo "$notADir/sub"; exit 0; fi
  echo .git; exit 0
fi
if [ "$1" = "show-ref" ]; then
  if [ "$mode" = "kill-show-ref" ]; then kill -KILL $$; fi
  if [ "$mode" = "kill-show-ref-verify" ]; then
    if [ "$2" = "--verify" ]; then kill -KILL $$; fi
    exit 0
  fi
  exit 1
fi
exec "${realGit}" "$@"
`.replace(/\$mode/g, mode).replace(/\$notADir/g, notADir),
      );
      chmodSync(join(binDir, "git"), 0o755);
      process.env.PATH = `${binDir}:${oldPath}`;
      writeFileSync(join(cwd, "big.txt"), "old line\n".repeat(5));
      const trSync = new ChangeTracker({ cwd, runDir: join(cwd, ".pi-dispatch", "runs", `s-${mode}`), maxFileBytes: 10 }).begin();
      writeFileSync(join(cwd, "big.txt"), "new line\n");
      const syncChanges = await trSync.changesAsync({ fresh: true });
      await assert.rejects(trSync.verifiedDiff({ changes: syncChanges, snapshot: trSync.lastSnapshot }), (err) => err.code === "baseline_mismatch", mode);

      const trAsync = new ChangeTracker({ cwd, runDir: join(cwd, ".pi-dispatch", "runs", `a-${mode}`), maxFileBytes: 10 });
      writeFileSync(join(cwd, "big.txt"), "old line\n".repeat(5));
      await trAsync.beginAsync();
      writeFileSync(join(cwd, "big.txt"), "new line\n");
      const asyncChanges = await trAsync.changesAsync({ fresh: true });
      await assert.rejects(trAsync.verifiedDiff({ changes: asyncChanges, snapshot: trAsync.lastSnapshot }), (err) => err.code === "baseline_mismatch", `${mode} async`);
    }
  } finally {
    process.env.PATH = oldPath;
    rmSync(binDir, { recursive: true, force: true });
  }
});

test("literal symlink/.. cwd uses native realpath in realCwd, hasGitRepoMarker, and classifyMissingHead", async (t) => {
  if (spawnSync("git", ["--version"]).status !== 0) return t.skip("git not installed");

  // 1. ChangeTracker#realCwd, snapshots, captures, diffs, and default stateRoot resolve symlink before ..
  const realBase = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-tracker-cwdreal-")));
  t.after(() => rmSync(realBase, { recursive: true, force: true }));
  const realParent = join(realBase, "parent");
  const realElsewhere = join(realBase, "elsewhere");
  const realOutside = join(realBase, "outside");
  mkdirSync(realParent, { recursive: true });
  mkdirSync(join(realElsewhere, "target"), { recursive: true });
  mkdirSync(realOutside, { recursive: true });
  symlinkSync(join(realElsewhere, "target"), join(realParent, "link"));
  writeFileSync(join(realParent, "a.txt"), "DECOY-PARENT\n");
  writeFileSync(join(realParent, "big.txt"), "DECOY-GIT-BIG\n".repeat(4));
  writeFileSync(join(realElsewhere, "a.txt"), "REAL-BEFORE\n");
  writeFileSync(join(realElsewhere, "onlyreal.txt"), "ONLY-BEFORE\n");
  writeFileSync(join(realElsewhere, "big.txt"), "REAL-GIT-BIG\n".repeat(4));
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: realElsewhere }).status, 0);
  assert.equal(spawnSync("git", ["add", "big.txt"], { cwd: realElsewhere }).status, 0);
  assert.equal(spawnSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-qm", "init"], { cwd: realElsewhere }).status, 0);
  const realLinkCwd = `${realParent}/link/..`;

  const trCwd = new ChangeTracker({ cwd: realLinkCwd, runDir: join(realElsewhere, ".pi-dispatch", "runs", "r-real"), maxFileBytes: 20 }).begin();
  assert.equal(trCwd.realCwd, realElsewhere);
  writeFileSync(join(realElsewhere, "a.txt"), "REAL-AFTER\n");
  writeFileSync(join(realElsewhere, "onlyreal.txt"), "ONLY-AFTER\n");
  writeFileSync(join(realElsewhere, "big.txt"), "REAL-GIT-AFTER\n");
  const syncSnap = trCwd.snapshot();
  assert.deepEqual(trCwd.changes(syncSnap).map((c) => [c.path, c.status]), [["a.txt", "modified"], ["big.txt", "modified"], ["onlyreal.txt", "modified"]]);
  const syncDiff = trCwd.diff({ changes: trCwd.changes(syncSnap) });
  assert.match(syncDiff, /-REAL-BEFORE[\s\S]*\+REAL-AFTER/);
  assert.match(syncDiff, /-ONLY-BEFORE[\s\S]*\+ONLY-AFTER/);
  assert.match(syncDiff, /-REAL-GIT-BIG[\s\S]*\+REAL-GIT-AFTER/);
  assert.doesNotMatch(syncDiff, /DECOY-/);
  const syncVerified = await trCwd.verifiedDiff({ changes: trCwd.changes(syncSnap), snapshot: syncSnap });
  assert.match(syncVerified.text, /-REAL-BEFORE[\s\S]*\+REAL-AFTER/);
  assert.match(syncVerified.text, /-REAL-GIT-BIG[\s\S]*\+REAL-GIT-AFTER/);

  writeFileSync(join(realElsewhere, "a.txt"), "REAL-BEFORE\n");
  writeFileSync(join(realElsewhere, "onlyreal.txt"), "ONLY-BEFORE\n");
  writeFileSync(join(realElsewhere, "big.txt"), "REAL-GIT-BIG\n".repeat(4));
  const trAsyncCwd = new ChangeTracker({ cwd: realLinkCwd, runDir: join(realElsewhere, ".pi-dispatch", "runs", "r-async-real"), maxFileBytes: 20 });
  await trAsyncCwd.beginAsync();
  writeFileSync(join(realElsewhere, "a.txt"), "REAL-AFTER\n");
  writeFileSync(join(realElsewhere, "onlyreal.txt"), "ONLY-AFTER\n");
  writeFileSync(join(realElsewhere, "big.txt"), "REAL-GIT-AFTER\n");
  const asyncChanges = await trAsyncCwd.changesAsync({ fresh: true });
  assert.deepEqual(asyncChanges.map((c) => [c.path, c.status]), [["a.txt", "modified"], ["big.txt", "modified"], ["onlyreal.txt", "modified"]]);
  const asyncVerified = await trAsyncCwd.verifiedDiff({ changes: asyncChanges, snapshot: trAsyncCwd.lastSnapshot });
  assert.match(asyncVerified.text, /-REAL-BEFORE[\s\S]*\+REAL-AFTER/);
  assert.match(asyncVerified.text, /-ONLY-BEFORE[\s\S]*\+ONLY-AFTER/);
  assert.match(asyncVerified.text, /-REAL-GIT-BIG[\s\S]*\+REAL-GIT-AFTER/);

  // Default stateRoot uses resolved fsCwd so an escaping .pi-dispatch symlink inside it is refused.
  rmSync(join(realElsewhere, ".pi-dispatch"), { recursive: true, force: true });
  symlinkSync(realOutside, join(realElsewhere, ".pi-dispatch"));
  assert.throws(() => new ChangeTracker({ cwd: realLinkCwd, runDir: join(realElsewhere, ".pi-dispatch", "runs", "r-esc") }).begin(), { code: "outside_root" });

  // 2. hasGitRepoMarker detects corrupt ancestor via symlink/.. cwd when parent has no .git
  const markerBase = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-tracker-cwdmarker-")));
  t.after(() => rmSync(markerBase, { recursive: true, force: true }));
  const markerParent = join(markerBase, "parent");
  const markerRepo = join(markerBase, "elsewhere");
  const markerSub = join(markerRepo, "sub");
  mkdirSync(markerParent, { recursive: true });
  mkdirSync(join(markerSub, "nested"), { recursive: true });
  symlinkSync(join(markerSub, "nested"), join(markerParent, "link"));
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: markerRepo }).status, 0);
  writeFileSync(join(markerRepo, ".git", "HEAD"), "corrupt-head\n");
  const markerCwd = `${markerParent}/link/..`;

  writeFileSync(join(markerSub, "big.txt"), "old line\n".repeat(5));
  const markerSync = new ChangeTracker({ cwd: markerCwd, runDir: join(markerSub, ".pi-dispatch", "runs", "r-sync"), maxFileBytes: 10 }).begin();
  writeFileSync(join(markerSub, "big.txt"), "new line\n");
  const markerSyncChanges = await markerSync.changesAsync({ fresh: true });
  await assert.rejects(markerSync.verifiedDiff({ changes: markerSyncChanges, snapshot: markerSync.lastSnapshot }), (err) => err.code === "baseline_mismatch", "hasGitRepoMarker symlink/.. cwd sync");

  writeFileSync(join(markerSub, "big.txt"), "old line\n".repeat(5));
  const markerAsync = new ChangeTracker({ cwd: markerCwd, runDir: join(markerSub, ".pi-dispatch", "runs", "r-async"), maxFileBytes: 10 });
  await markerAsync.beginAsync();
  writeFileSync(join(markerSub, "big.txt"), "new line\n");
  const markerAsyncChanges = await markerAsync.changesAsync({ fresh: true });
  await assert.rejects(markerAsync.verifiedDiff({ changes: markerAsyncChanges, snapshot: markerAsync.lastSnapshot }), (err) => err.code === "baseline_mismatch", "hasGitRepoMarker symlink/.. cwd async");

  // 3. classifyMissingHead resolves relative git-path ref against native realpath of symlink/.. cwd
  const classBase = realpathSync.native(mkdtempSync(join(tmpdir(), "pi-tracker-cwdclass-")));
  t.after(() => rmSync(classBase, { recursive: true, force: true }));
  const classParent = join(classBase, "parent");
  const classRepo = join(classBase, "elsewhere");
  mkdirSync(classParent, { recursive: true });
  mkdirSync(join(classRepo, "sub"), { recursive: true });
  symlinkSync(join(classRepo, "sub"), join(classParent, "link"));
  assert.equal(spawnSync("git", ["init", "-q"], { cwd: classRepo, env: { ...process.env, GIT_DEFAULT_REF_FORMAT: "files" } }).status, 0);
  assert.equal(spawnSync("git", ["symbolic-ref", "HEAD", "refs/heads/main"], { cwd: classRepo }).status, 0);
  mkdirSync(join(classRepo, ".git", "refs", "heads"), { recursive: true });
  symlinkSync("missing-ref", join(classRepo, ".git", "refs", "heads", "main"));
  const classCwd = `${classParent}/link/..`;

  writeFileSync(join(classRepo, "big.txt"), "old line\n".repeat(5));
  const classSync = new ChangeTracker({ cwd: classCwd, runDir: join(classRepo, ".pi-dispatch", "runs", "r-sync"), maxFileBytes: 10 }).begin();
  writeFileSync(join(classRepo, "big.txt"), "new line\n");
  const classSyncChanges = await classSync.changesAsync({ fresh: true });
  await assert.rejects(classSync.verifiedDiff({ changes: classSyncChanges, snapshot: classSync.lastSnapshot }), (err) => err.code === "baseline_mismatch", "classifyMissingHead symlink/.. cwd sync");

  writeFileSync(join(classRepo, "big.txt"), "old line\n".repeat(5));
  const classAsync = new ChangeTracker({ cwd: classCwd, runDir: join(classRepo, ".pi-dispatch", "runs", "r-async"), maxFileBytes: 10 });
  await classAsync.beginAsync();
  writeFileSync(join(classRepo, "big.txt"), "new line\n");
  const classAsyncChanges = await classAsync.changesAsync({ fresh: true });
  await assert.rejects(classAsync.verifiedDiff({ changes: classAsyncChanges, snapshot: classAsync.lastSnapshot }), (err) => err.code === "baseline_mismatch", "classifyMissingHead symlink/.. cwd async");
});
