import { execFile, execFileSync, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmdirSync, rmSync } from "node:fs";
import { lstat, readFile, readlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { promisify } from "node:util";
import { sha256 } from "./change-tracker.js";
import { canonicalDir, confinedPath, contains, safeWriteFile } from "./paths.js";

const execFileAsync = promisify(execFile);
// Listing every untracked file of a worktree (node_modules included) can be large.
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

export const WORKTREE_INCLUDE = ".worktreeinclude";

function badConfig(message) {
  return Object.assign(new Error(message), { code: "bad_config" });
}

// Output over maxBuffer (ENOBUFS) or a git that cannot be started is a setup problem, reported as
// bad_config; a git that ran and failed keeps its own error.
// `raw` keeps the output as printed apart from its final newline.
function git(cwd, args, { maxBuffer = GIT_MAX_BUFFER, raw = false } = {}) {
  try {
    const out = execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer });
    return raw ? out.replace(/\r?\n$/, "") : out.trim();
  } catch (err) {
    if (err.code === "ENOBUFS") throw badConfig(`git ${args[0]} in ${cwd} printed more than ${maxBuffer} bytes`);
    if (typeof err.status !== "number") throw badConfig(`git ${args[0]} could not run in ${cwd}: ${err.code ?? err.message}`);
    throw err;
  }
}

// A pattern that climbs with `..` or names a drive or home path aims outside cwd. Git would not
// match it there; refusing it says so instead of silently copying nothing.
function unsafePattern(pattern) {
  const body = pattern.replace(/^!/, "").replace(/\\/g, "/");
  return /^[A-Za-z]:/.test(body) || body.startsWith("~") || body.split("/").includes("..");
}

// Patterns of `<cwd>/.worktreeinclude` (gitignore syntax) split into the ones git may evaluate and
// the refused ones. A leading `/` anchors to cwd as in .gitignore, so it is kept.
export function readIncludePatterns(cwd) {
  const file = join(cwd, WORKTREE_INCLUDE);
  if (!existsSync(file)) return { patterns: [], rejected: [] };
  confinedPath(cwd, file);
  if (!lstatSync(file).isFile()) throw badConfig(`${file} must be a regular file`);
  const patterns = [];
  const rejected = [];
  for (const raw of readFileSync(file, "utf8").split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    (unsafePattern(line) ? rejected : patterns).push(line);
  }
  return { patterns, rejected };
}

// .worktreeinclude sits in cwd, but git reads --exclude-from patterns relative to the repository
// top, where a pattern with a `/` (other than a trailing one) is anchored. Below the top, such
// patterns are anchored to cwd's path instead, as if the file were a .gitignore in cwd.
export function anchorPatterns(patterns, prefix) {
  if (!prefix) return patterns;
  // The prefix is a literal path: its glob characters are escaped so `sub[1]` names that directory.
  const base = prefix.replace(/\/+$/, "").replace(/[\\*?[\]]/g, "\\$&");
  return patterns.map((pattern) => {
    const negated = pattern.startsWith("!");
    const body = negated ? pattern.slice(1) : pattern;
    let anchored = body;
    if (body.startsWith("/")) anchored = `/${base}${body}`;
    else if (body.replace(/\/+$/, "").includes("/")) anchored = `/${base}/${body}`;
    return negated ? `!${anchored}` : anchored;
  });
}

// Copies the untracked files of `cwd` that match its .worktreeinclude into `workDir`. Only regular
// files whose every path component stays inside cwd are copied; symlinks and run state are skipped.
export function copyIncludes(cwd, workDir, { scratchDir, maxBuffer = GIT_MAX_BUFFER }) {
  const { patterns, rejected } = readIncludePatterns(cwd);
  const notes = rejected.map((p) => `${WORKTREE_INCLUDE} pattern '${p}' refused: it reaches outside cwd`);
  const copied = [];
  const hashes = new Map(); // path relative to cwd -> content hash of the copy
  if (!patterns.length) return { copied, hashes, notes };
  const excludeFile = join(scratchDir, "worktreeinclude.patterns");
  // WARN: a directory name may begin or end with whitespace, so the prefix must not be trimmed.
  const prefix = git(cwd, ["rev-parse", "--show-prefix"], { raw: true });
  const anchored = anchorPatterns(patterns, prefix);
  // --exclude-from is line-delimited, so a prefix containing CR/LF must use --exclude arguments.
  let excludeArgs;
  if (anchored.some((p) => /[\r\n]/.test(p))) {
    excludeArgs = anchored.map((p) => `--exclude=${p}`);
  } else {
    safeWriteFile(contains(cwd, scratchDir) ? cwd : scratchDir, excludeFile, `${anchored.join("\n")}\n`);
    excludeArgs = [`--exclude-from=${excludeFile}`];
  }
  const listed = git(cwd, ["ls-files", "-z", "--others", "--ignored", ...excludeArgs], { maxBuffer, raw: true }).split("\0").filter(Boolean);
  for (const rel of listed) {
    const parts = rel.split("/");
    if (isAbsolute(rel) || parts.includes("..") || parts[0] === ".pi-dispatch" || rel === WORKTREE_INCLUDE) continue;
    const source = join(cwd, rel);
    const target = join(workDir, rel);
    try {
      confinedPath(cwd, source);
      if (!lstatSync(source).isFile()) {
        notes.push(`${WORKTREE_INCLUDE}: skipped ${rel}: not a regular file`);
        continue;
      }
      confinedPath(workDir, target);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(source, target);
      copied.push(rel);
      hashes.set(rel, sha256(readFileSync(target)));
    } catch (err) {
      notes.push(`${WORKTREE_INCLUDE}: skipped ${rel}: ${err.message}`);
    }
  }
  return { copied, hashes, notes };
}

// The repository top level and HEAD commit of `realCwd`. Throws bad_config when there is none, so a
// caller can refuse a worktree run before it writes anything.
export function gitCheckout(realCwd) {
  let top;
  try {
    if (git(realCwd, ["rev-parse", "--is-inside-work-tree"]) !== "true") throw new Error("not a work tree");
    top = canonicalDir(git(realCwd, ["rev-parse", "--show-toplevel"]));
  } catch {
    throw badConfig(`worktree requires a git repository; ${realCwd} is not inside one`);
  }
  try {
    return { top, base: git(realCwd, ["rev-parse", "--verify", "HEAD^{commit}"]) };
  } catch {
    throw badConfig(`worktree requires a commit to check out; ${top} has no HEAD commit yet`);
  }
}

// Creates a detached worktree of HEAD outside the repository for run `runId`. The run works in the
// worktree directory that corresponds to `realCwd`, so a subdirectory cwd stays a subdirectory.
// The worktree sits in a private (0700) parent directory, so other local users cannot read the
// checkout or the files copied into it, whatever their modes.
export function createWorktree(realCwd, runId, { scratchDir }) {
  const { top, base } = gitCheckout(realCwd);
  const parent = mkdtempSync(join(canonicalDir(tmpdir()), `pi-dispatch-wt-${runId}-`));
  const path = join(parent, "wt");
  const fail = (err) => {
    rmdirQuietly(parent);
    return err;
  };
  if (contains(top, path)) throw fail(badConfig(`worktree location ${path} would be inside the repository ${top}`));
  const sub = relative(top, realCwd);
  const run = spawnSync("git", ["worktree", "add", "--detach", path, base], { cwd: realCwd, encoding: "utf8" });
  if (run.status !== 0) throw fail(Object.assign(new Error(`git worktree add failed: ${(run.stderr || run.stdout || run.error?.message || "").trim()}`), { code: "worktree_failed" }));
  const workDir = sub ? join(path, ...sub.split(sep)) : path;
  // untracked: every untracked file the run starts with (the copies), keyed by path from the
  // worktree root, with its content hash. Anything else untracked at the end is the run's work.
  const worktree = { path, parent, workDir, repo: top, base, status: "active", copied: [], untracked: new Map(), notes: [] };
  try {
    if (!existsSync(workDir)) throw badConfig(`${sub} is not tracked at HEAD, so the worktree has no such directory`);
    const { copied, hashes, notes } = copyIncludes(realCwd, workDir, { scratchDir });
    const prefix = sub ? `${sub.split(sep).join("/")}/` : "";
    Object.assign(worktree, { copied, notes, untracked: new Map([...hashes].map(([rel, hash]) => [`${prefix}${rel}`, hash])) });
  } catch (err) {
    removeWorktree(worktree);
    throw err;
  }
  return worktree;
}

async function gitAsync(cwd, args) {
  return (await execFileAsync("git", args, { cwd, encoding: "utf8", maxBuffer: GIT_MAX_BUFFER })).stdout;
}

async function entryHash(full) {
  const stat = await lstat(full);
  if (stat.isSymbolicLink()) return `link:${await readlink(full)}`;
  if (stat.isFile()) return sha256(await readFile(full));
  return `type:${stat.mode}`;
}

function entryHashSync(full) {
  const stat = lstatSync(full);
  if (stat.isSymbolicLink()) return `link:${readlinkSync(full)}`;
  if (stat.isFile()) return sha256(readFileSync(full));
  return `type:${stat.mode}`;
}

// Whether the run left work anywhere in the worktree, whatever the run's cwd and whatever the
// change tracker filters out: a new commit, a staged or unstaged change to a tracked file, or an
// untracked file (ignored ones included) that was not copied in or whose content changed.
// Throws when git cannot tell; the caller must then keep the worktree.
export async function worktreeChanged(worktree) {
  const head = (await gitAsync(worktree.path, ["rev-parse", "HEAD"])).trim();
  if (head !== worktree.base) return true;
  if (await gitAsync(worktree.path, ["status", "--porcelain", "-z", "--untracked-files=no", "--ignore-submodules=none"])) return true;
  // No exclude options: git lists every untracked file, ignored or not, from the worktree root.
  const untracked = (await gitAsync(worktree.path, ["ls-files", "-z", "--others", "--full-name"])).split("\0").filter(Boolean);
  if (untracked.length !== worktree.untracked.size) return true;
  for (const rel of untracked) {
    const expected = worktree.untracked.get(rel);
    if (expected === undefined || (await entryHash(join(worktree.path, rel))) !== expected) return true;
  }
  return false;
}

// worktreeChanged for shutdown, where nothing asynchronous may still run.
export function worktreeChangedSync(worktree) {
  const run = (args, opts) => git(worktree.path, args, opts);
  if (run(["rev-parse", "HEAD"]) !== worktree.base) return true;
  if (run(["status", "--porcelain", "-z", "--untracked-files=no", "--ignore-submodules=none"], { raw: true })) return true;
  const untracked = run(["ls-files", "-z", "--others", "--full-name"], { raw: true }).split("\0").filter(Boolean);
  if (untracked.length !== worktree.untracked.size) return true;
  return untracked.some((rel) => worktree.untracked.get(rel) !== entryHashSync(join(worktree.path, rel)));
}

function rmdirQuietly(dir) {
  try {
    rmdirSync(dir);
  } catch {}
}

// Removes the worktree, its git metadata, and its private parent directory. Never throws: a failed
// removal shows in the status.
export function removeWorktree(worktree) {
  const run = spawnSync("git", ["worktree", "remove", "--force", worktree.path], { cwd: worktree.repo, encoding: "utf8" });
  if (run.status !== 0) {
    try {
      rmSync(worktree.path, { recursive: true, force: true });
      spawnSync("git", ["worktree", "prune"], { cwd: worktree.repo });
    } catch {}
  }
  if (worktree.parent && !existsSync(worktree.path)) rmdirQuietly(worktree.parent);
  worktree.status = existsSync(worktree.path) ? "remove_failed" : "removed";
  return worktree.status === "removed";
}
