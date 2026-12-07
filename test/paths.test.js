import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { anchorRoot, confinedPath, contains, safeAppendFile, safeMkdir, safeWriteFile, safeUnlink, safeWriteFileAsync, testHooks } from "../src/core/paths.js";

const dir = (prefix) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

test("contains accepts the directory itself and its children only", () => {
  assert.equal(contains("/a/b", "/a/b"), true);
  assert.equal(contains("/a/b", "/a/b/c"), true);
  assert.equal(contains("/a/b", "/a/bc"), false);
  assert.equal(contains("/a/b", "/a"), false);
});

test("confinedPath allows missing paths and symlinks that stay inside the root", (t) => {
  if (process.platform === "win32") return t.skip("POSIX symlinks");
  const root = dir("pi-paths-");
  assert.equal(confinedPath(root, join(root, ".pi-dispatch", "runs", "r1")), join(root, ".pi-dispatch", "runs", "r1"));
  mkdirSync(join(root, "state"));
  symlinkSync(join(root, "state"), join(root, ".pi-dispatch"));
  assert.equal(confinedPath(root, join(root, ".pi-dispatch", "team.jsonl")), join(root, ".pi-dispatch", "team.jsonl"));
  assert.throws(() => confinedPath(root, join(root, "..", "elsewhere")), /outside/);
});

test("confinedPath refuses symlinks that leave the root or do not resolve", (t) => {
  if (process.platform === "win32") return t.skip("POSIX symlinks");
  const root = dir("pi-paths-");
  const outside = dir("pi-paths-outside-");
  symlinkSync(outside, join(root, ".pi-dispatch"));
  assert.throws(() => confinedPath(root, join(root, ".pi-dispatch", "team.jsonl")), /symlink to .*outside/);
  symlinkSync(join(outside, "missing.jsonl"), join(root, "team.jsonl"));
  assert.throws(() => confinedPath(root, join(root, "team.jsonl")), /does not resolve/);
});

test("confinedPath checks and returns the same spelling, so '..' after a symlink cannot escape", (t) => {
  if (process.platform === "win32") return t.skip("POSIX symlinks");
  const root = dir("pi-paths-");
  const outside = dir("pi-paths-outside-");
  mkdirSync(join(outside, "deep"));
  symlinkSync(join(outside, "deep"), join(root, "link"));
  // The kernel resolves root/link/../x to outside/x; the check reads it as root/x.
  const raw = `${join(root, "link")}/../x`;
  const checked = confinedPath(root, raw);
  assert.equal(checked, join(root, "x"));
  safeWriteFile(root, raw, "data");
  assert.equal(readFileSync(join(root, "x"), "utf8"), "data");
  assert.equal(existsSync(join(outside, "x")), false);
});

test("safe writes refuse a symlink or a non-regular file as the last component", (t) => {
  if (process.platform === "win32") return t.skip("POSIX symlinks");
  const root = dir("pi-paths-");
  const inside = join(root, "real.txt");
  writeFileSync(inside, "kept");
  symlinkSync(inside, join(root, "alias.txt"));
  assert.throws(() => safeWriteFile(root, join(root, "alias.txt"), "x"), /ELOOP/);
  assert.throws(() => safeAppendFile(root, join(root, "alias.txt"), "x"), /ELOOP/);
  assert.equal(readFileSync(inside, "utf8"), "kept");
  execFileSync("mkfifo", [join(root, "pipe")]);
  assert.throws(() => safeWriteFile(root, join(root, "pipe"), "x"), /not a regular file|ENXIO/);
  safeAppendFile(root, join(root, "log"), "a");
  safeAppendFile(root, join(root, "log"), "b\n", { terminate: true });
  assert.equal(readFileSync(join(root, "log"), "utf8"), "a\nb\n");
});

// Swaps root/sub for a symlink to `outside` once, at the given seam, as a racing writer would.
function swapOnce(t, phase, root, outside) {
  const swapped = { done: false };
  testHooks[phase] = () => {
    delete testHooks[phase];
    renameSync(join(root, "sub"), join(root, "moved"));
    symlinkSync(outside, join(root, "sub"));
    swapped.done = true;
  };
  t.after(() => delete testHooks[phase]);
  return swapped;
}

for (const phase of ["validated", "anchored"]) {
  test(`a parent directory swapped for a symlink ${phase === "validated" ? "after the check" : "while held open"} never redirects a write`, async (t) => {
    if (process.platform === "win32") return t.skip("POSIX symlinks");
    for (const write of [
      (root) => safeWriteFile(root, join(root, "sub", "f.txt"), "data"),
      (root) => safeAppendFile(root, join(root, "sub", "f.txt"), "data"),
      (root) => safeWriteFileAsync(root, join(root, "sub", "f.txt"), "data"),
      (root) => safeMkdir(root, join(root, "sub", "f.txt")),
    ]) {
      const startDir = process.cwd();
      const root = dir("pi-paths-");
      const outside = dir("pi-paths-outside-");
      mkdirSync(join(root, "sub"));
      const swapped = swapOnce(t, phase, root, outside);
      try {
        await write(root);
        // Only a write into the directory that was checked and held is acceptable.
        assert.equal(existsSync(join(root, "moved", "f.txt")), true);
      } catch (err) {
        assert.match(err.code, /^(ELOOP|ENOTDIR|path_changed|outside_root)$/);
      }
      assert.equal(swapped.done, true);
      assert.deepEqual(readdirSync(outside), []);
      assert.equal(process.cwd(), startDir);
    }
  });
}

test("safeUnlink removes a file or a symlink in place and never follows a swapped parent", (t) => {
  if (process.platform === "win32") return t.skip("POSIX symlinks");
  const root = dir("pi-paths-");
  const outside = dir("pi-paths-outside-");
  writeFileSync(join(outside, "f.txt"), "victim");
  mkdirSync(join(root, "sub"));
  writeFileSync(join(root, "sub", "f.txt"), "mine");
  symlinkSync(join(outside, "f.txt"), join(root, "sub", "link"));
  safeUnlink(root, join(root, "sub", "link"));
  safeUnlink(root, join(root, "sub", "missing"));
  assert.equal(existsSync(join(root, "sub", "link")), false);
  swapOnce(t, "anchored", root, outside);
  safeUnlink(root, join(root, "sub", "f.txt"));
  assert.equal(existsSync(join(root, "moved", "f.txt")), false);
  assert.equal(readFileSync(join(outside, "f.txt"), "utf8"), "victim");
});

test("an anchored root refuses writes once its path names another directory", (t) => {
  if (process.platform === "win32") return t.skip("POSIX symlinks");
  for (const replace of [(other, root) => symlinkSync(other, root), (other, root) => renameSync(other, root)]) {
    const root = dir("pi-paths-");
    mkdirSync(join(root, "state"));
    const anchor = anchorRoot(root);
    safeWriteFile(anchor, join(root, "state", "a.txt"), "ok");
    assert.equal(readFileSync(join(root, "state", "a.txt"), "utf8"), "ok");
    const other = dir("pi-paths-other-");
    mkdirSync(join(other, "state"));
    writeFileSync(join(other, "state", "a.txt"), "theirs");
    renameSync(root, `${root}-moved`);
    replace(other, root);
    for (const write of [
      () => safeWriteFile(anchor, join(root, "state", "b.txt"), "x"),
      () => safeAppendFile(anchor, join(root, "state", "b.txt"), "x"),
      () => safeMkdir(anchor, join(root, "state", "sub")),
      () => safeUnlink(anchor, join(root, "state", "a.txt")),
      () => confinedPath(anchor, join(root, "state", "b.txt")),
    ]) {
      assert.throws(write, { code: "root_replaced" });
    }
    assert.deepEqual(readdirSync(join(root, "state")), ["a.txt"]);
  }
});
