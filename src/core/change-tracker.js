import { execFile, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, statSync } from "node:fs";
import { lstat, open, readdir, readlink } from "node:fs/promises";
import { delimiter, isAbsolute, join, normalize, relative, resolve, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { contains, safeMkdir, safeUnlink, safeWriteFile, safeWriteFileAsync } from "./paths.js";

const execFileAsync = promisify(execFile);

// Build output, dependencies, caches, and VCS data. Changes here are not tracked or reviewed.
export const IGNORED_DIRS = new Set([
  ".git", ".hg", ".svn", "node_modules", "bower_components",
  "dist", "build", "out", "target", "coverage", ".next", ".nuxt", ".cache", ".turbo", ".gradle",
  "__pycache__", ".venv", "venv", ".tox", ".pytest_cache", ".mypy_cache", ".ruff_cache",
  ".stversions", ".stfolder", ".playwright-mcp", ".openhands", ".hermes", ".claude", ".codex",
]);
export const IGNORED_FILES = [/\.log$/, /^\.DS_Store$/, /\.pyc$/, /^\.pi-board\.bin$/];
// pi-dispatch's own state: only the config is tracked, since it changes which agents run.
const STATE_DIR = ".pi-dispatch";
const TRACKED_STATE = ["config.json"];
const ROOT_TEAM_LOG = "team.jsonl";

// A file whose mtime is this close to the start of the snapshot that hashed it may have been
// rewritten within the timestamp's resolution after it was read, so that hash is not reused.
const RACY_WINDOW_MS = 2000;
const DIFF_CELL_LIMIT = 4_000_000;

export function sha256(data) {
  return createHash("sha256").update(data).digest("hex");
}

function toPosix(path) {
  return sep === "/" ? path : path.split(sep).join("/");
}

function ignoredFile(name) {
  return IGNORED_FILES.some((re) => re.test(name));
}

// WARN: a path checked by lstat may be swapped for a FIFO or device before it is opened, and a
// blocking open of a FIFO stalls the event loop until a writer appears. Files are opened without
// blocking or following a symlink, and only a regular file's descriptor is read.
const READ_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

function notRegular(full) {
  return Object.assign(new Error(`${full} is not a regular file`), { code: "EINVAL" });
}

function openRegular(full) {
  const fd = openSync(full, READ_FLAGS);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile()) throw notRegular(full);
    return { fd, stat };
  } catch (err) {
    closeSync(fd);
    throw err;
  }
}

// Reads a regular file without following a symlink that replaced it after lstat.
function readRegular(full) {
  const { fd } = openRegular(full);
  try {
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

// Hashes a regular file through one descriptor that does not follow a symlink, in bounded chunks,
// with the file's own fstat. `data` is its content when it is at most `keepBytes`.
export function readVerified(full, keepBytes = -1) {
  const { fd, stat } = openRegular(full);
  try {
    if (stat.size <= keepBytes) {
      const data = readFileSync(fd);
      return { stat, data, blob: sha256(data) };
    }
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (let n; (n = readSync(fd, buffer, 0, buffer.length, null)) > 0; ) hash.update(buffer.subarray(0, n));
    return { stat, blob: hash.digest("hex") };
  } finally {
    closeSync(fd);
  }
}

// A file's compared state: its content hash plus any executable bits.
function fileHash(blob, mode) {
  const exec = mode & 0o111; // chmod +x changes neither content nor mtime
  return exec ? `${blob}:x${exec.toString(8)}` : blob;
}

// What a path is now: { mode, size } for a regular file, { mode, size, target } for a symlink.
function describePath(full) {
  const stat = lstatSync(full);
  if (stat.isSymbolicLink()) return { mode: stat.mode, size: stat.size, target: readlinkSync(full) };
  return stat.isFile() ? { mode: stat.mode, size: stat.size } : null;
}

// A path that vanished between listing and reading is simply gone; any other failure leaves the
// snapshot incomplete, since an unreadable file or directory would otherwise look deleted.
function gone(err) {
  return err?.code === "ENOENT" || err?.code === "ENOTDIR";
}

function scanError(cwd, full, err) {
  return `${toPosix(relative(cwd, full)) || "."}: ${err?.code ?? err?.message ?? err}`;
}

// Errors and the start time are attached without becoming part of the map's contents or its deep
// equality.
function finished(files, errors, startedAt) {
  Object.defineProperty(files, "startedAt", { value: startedAt, enumerable: false });
  return Object.defineProperty(files, "errors", { value: errors, enumerable: false });
}

// The previous snapshot's entry for a file whose size, mtime, and mode are unchanged, unless the
// file was modified so close to that snapshot's start that its hash may predate a later rewrite.
function reusable(previous, rel, stat) {
  const prev = previous?.get(rel);
  const cleanBefore = (previous?.startedAt ?? -Infinity) - RACY_WINDOW_MS;
  return prev?.blob && prev.size === stat.size && prev.mtimeMs === stat.mtimeMs && prev.mode === stat.mode && stat.mtimeMs < cleanBefore ? prev : null;
}

// What a snapshot could not read; empty for a complete one.
export function snapshotErrors(files) {
  return files?.errors ?? [];
}

// Git-style file mode, e.g. 100644 or 100755.
function fileMode(mode) {
  return (0o100000 | (mode & 0o777)).toString(8);
}

// path -> { size, mtimeMs, mode, hash, blob?, target? }. `hash` is the state compared between
// snapshots: the content hash plus any executable bits for a file, the link target for a symlink.
// `blob` is a file's content hash, which addresses its baseline copy. Symlinks are recorded, never
// followed, so nothing outside cwd is read. Hashes are reused from `previous` when size, mtime,
// and mode match. Throws when cwd itself cannot be listed; other read failures are listed in
// snapshotErrors() of the result.
export function snapshot(cwd, { previous } = {}) {
  const startedAt = Date.now();
  const files = new Map();
  const errors = [];
  const visit = (full) => {
    let stat;
    try {
      stat = lstatSync(full);
    } catch (err) {
      if (!gone(err)) errors.push(scanError(cwd, full, err));
      return;
    }
    const rel = toPosix(relative(cwd, full));
    if (stat.isSymbolicLink()) {
      try {
        const target = readlinkSync(full);
        files.set(rel, { size: stat.size, mtimeMs: stat.mtimeMs, mode: stat.mode, target, hash: `symlink:${sha256(target)}` });
      } catch (err) {
        if (!gone(err)) errors.push(scanError(cwd, full, err));
      }
      return;
    }
    if (!stat.isFile()) return;
    const prev = reusable(previous, rel, stat);
    if (prev) {
      files.set(rel, prev);
      return;
    }
    try {
      // Every size is content-hashed: a size-and-mtime stand-in would miss a rewrite that keeps both.
      const { blob } = readVerified(full);
      files.set(rel, { size: stat.size, mtimeMs: stat.mtimeMs, mode: stat.mode, blob, hash: fileHash(blob, stat.mode) });
    } catch (err) {
      if (!gone(err)) errors.push(scanError(cwd, full, err));
    }
  };
  const walk = (dir) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch (err) {
      if (dir === cwd) throw err;
      if (!gone(err)) errors.push(scanError(cwd, dir, err));
      return;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        if (dir === cwd && entry.name === STATE_DIR) for (const name of TRACKED_STATE) visit(join(full, name));
        else if (!IGNORED_DIRS.has(entry.name)) walk(full);
        continue;
      }
      // The team log in cwd changes on every round and is not part of the work.
      if ((!entry.isFile() && !entry.isSymbolicLink()) || ignoredFile(entry.name) || (dir === cwd && entry.name === ROOT_TEAM_LOG)) continue;
      visit(full);
    }
  };
  walk(cwd);
  return finished(files, errors, startedAt);
}

export function validateSnapshotTimeout(timeoutMs) {
  if (timeoutMs !== undefined && (!Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2 ** 31 - 1)) {
    throw Object.assign(new RangeError("snapshotTimeoutMs must be an integer between 1 and 2147483647, or omitted"), { code: "bad_snapshot_timeout" });
  }
}

async function withDeadline({ signal, timeoutMs, code = "snapshot_timeout", label = "Workspace snapshot" }, work) {
  signal?.throwIfAborted();
  validateSnapshotTimeout(timeoutMs);
  const controller = timeoutMs === undefined ? null : new AbortController();
  const scoped = controller ? (signal ? AbortSignal.any([signal, controller.signal]) : controller.signal) : signal;
  const timer = controller ? setTimeout(() => controller.abort(Object.assign(
    new Error(`${label} exceeded ${timeoutMs}ms`), { code }
  )), timeoutMs) : undefined;
  try {
    const result = await work(scoped);
    scoped?.throwIfAborted();
    return result;
  } catch (error) {
    scoped?.throwIfAborted();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

// Runs I/O steps under one deadline of `timeoutMs` shared by all of them: each step gets what is
// left, and time between steps does not count. A step that ends past the deadline fails even when
// it finished before its timer could fire. `now` is the clock that measures each step.
export function readBudget({ signal, timeoutMs, code = "snapshot_timeout", label, now = () => performance.now() }) {
  let left = timeoutMs;
  const expired = () => Object.assign(new Error(`${label} exceeded ${timeoutMs}ms`), { code });
  return async (work) => {
    signal?.throwIfAborted();
    if (timeoutMs === undefined) return work(signal);
    if (left <= 0) throw expired();
    const controller = new AbortController();
    const scoped = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
    const timer = setTimeout(() => controller.abort(expired()), Math.ceil(left));
    const startedAt = now();
    try {
      const result = await work(scoped);
      scoped.throwIfAborted();
      if (left - (now() - startedAt) <= 0) throw expired();
      return result;
    } catch (error) {
      scoped.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(timer);
      left -= now() - startedAt;
    }
  };
}

function baselineMismatch(path, why) {
  return Object.assign(new Error(`The baseline copy of ${path} is missing or does not match its recorded hash (${why}); the diff cannot show its original content`), { code: "baseline_mismatch" });
}

function gitBaselineMismatch(path, why) {
  return Object.assign(new Error(`The run-start commit baseline for ${path} could not be verified (${why}); the diff cannot show its original content`), { code: "baseline_mismatch" });
}

// Reads an open file to its end in `buffer`-sized chunks, checking `signal` between reads, and
// hashes every byte. `data` holds the content only when it all fits in `keepBytes` (none when
// negative); content read past that limit, as from a file that grew after its stat, is dropped and
// only hashed. `size` is the number of bytes read.
export async function readHandle(file, buffer, signal, keepBytes = -1) {
  const hash = createHash("sha256");
  const chunks = [];
  let keep = keepBytes >= 0;
  let size = 0;
  for (;;) {
    signal?.throwIfAborted();
    const { bytesRead } = await file.read(buffer, 0, buffer.length, null);
    signal?.throwIfAborted();
    if (!bytesRead) break;
    const chunk = buffer.subarray(0, bytesRead);
    hash.update(chunk);
    size += bytesRead;
    if (keep && size > keepBytes) {
      keep = false;
      chunks.length = 0;
    } else if (keep) {
      chunks.push(Buffer.from(chunk));
    }
  }
  return { blob: hash.digest("hex"), size, data: keep ? Buffer.concat(chunks, size) : undefined };
}

// Async reads and bounded hash chunks let Pi process input between filesystem operations.
// Bounded concurrency (16) saturates NVMe queues while avoiding macOS APFS catalog lock contention.
const SCAN_CONCURRENCY = 16;

// `fresh` hashes every file again instead of reusing `previous` entries whose size, mtime, and mode
// match: a rewrite that keeps all three would otherwise go unseen.
export async function snapshotAsync(cwd, { previous, signal, timeoutMs, fresh = false } = {}) {
  if (fresh) previous = undefined;
  return withDeadline({ signal, timeoutMs }, async (signal) => {
    const startedAt = Date.now();
    const files = new Map();
    const errors = [];
    const hashRegular = async (full, buffer) => {
      const file = await open(full, READ_FLAGS);
      try {
        if (!(await file.stat()).isFile()) throw notRegular(full);
        return (await readHandle(file, buffer, signal)).blob;
      } finally {
        await file.close();
      }
    };
    const visit = async (full, buffer) => {
      signal?.throwIfAborted();
      try {
        const stat = await lstat(full);
        signal?.throwIfAborted();
        const rel = toPosix(relative(cwd, full));
        if (stat.isSymbolicLink()) {
          const target = await readlink(full);
          files.set(rel, { size: stat.size, mtimeMs: stat.mtimeMs, mode: stat.mode, target, hash: `symlink:${sha256(target)}` });
        } else if (stat.isFile()) {
          const prev = reusable(previous, rel, stat);
          if (prev) {
            files.set(rel, prev);
            return;
          }
          const blob = await hashRegular(full, buffer);
          files.set(rel, { size: stat.size, mtimeMs: stat.mtimeMs, mode: stat.mode, blob, hash: fileHash(blob, stat.mode) });
        }
      } catch (err) {
        signal?.throwIfAborted();
        if (!gone(err)) errors.push(scanError(cwd, full, err));
      }
    };
    const dirQueue = [cwd];
    const fileQueue = [];
    let activeDirs = 0;
    await new Promise((resolve, reject) => {
      let settled = false;
      const fail = (err) => { if (!settled) { settled = true; reject(err); } };
      const onAbort = () => fail(signal?.reason ?? new Error("Aborted"));
      if (signal?.aborted) return onAbort();
      signal?.addEventListener("abort", onAbort, { once: true });
      const step = () => {
        if (settled) return;
        if (signal?.aborted) { onAbort(); return; }
        while (activeDirs < SCAN_CONCURRENCY && dirQueue.length > 0) {
          const dir = dirQueue.pop();
          activeDirs++;
          readdir(dir, { withFileTypes: true }).then((entries) => {
            if (settled || signal?.aborted) return;
            for (const entry of entries) {
              const full = join(dir, entry.name);
              if (entry.isDirectory()) {
                if (dir === cwd && entry.name === STATE_DIR) {
                  for (const name of TRACKED_STATE) fileQueue.push(join(full, name));
                } else if (!IGNORED_DIRS.has(entry.name)) {
                  dirQueue.push(full);
                }
              } else if ((entry.isFile() || entry.isSymbolicLink()) && !ignoredFile(entry.name) && !(dir === cwd && entry.name === ROOT_TEAM_LOG)) {
                fileQueue.push(full);
              }
            }
          }).catch((err) => {
            if (dir === cwd) fail(err);
            else if (!gone(err)) errors.push(scanError(cwd, dir, err));
          }).finally(() => {
            activeDirs--;
            if (settled) return;
            if (signal?.aborted) { onAbort(); return; }
            if (dirQueue.length === 0 && activeDirs === 0) {
              settled = true;
              signal?.removeEventListener("abort", onAbort);
              resolve();
            } else {
              step();
            }
          });
        }
        if (dirQueue.length === 0 && activeDirs === 0 && !settled) {
          settled = true;
          signal?.removeEventListener("abort", onAbort);
          resolve();
        }
      };
      step();
    });
    const runFilePool = async () => {
      const workers = Array.from({ length: SCAN_CONCURRENCY }, async () => {
        const buffer = Buffer.allocUnsafe(64 * 1024);
        for (;;) {
          signal?.throwIfAborted();
          const full = fileQueue.pop();
          if (!full) break;
          await visit(full, buffer);
        }
      });
      await Promise.all(workers);
    };
    await runFilePool();
    return finished(files, errors, startedAt);
  });
}

export function sameSnapshot(a, b) {
  if (a.size !== b.size) return false;
  for (const [path, entry] of a) if (b.get(path)?.hash !== entry.hash) return false;
  return true;
}

// Paths whose content, executable bits, or link target differ between two snapshots.
export function mutatedPaths(before, after) {
  const paths = new Set();
  for (const [path, entry] of after) if (before.get(path)?.hash !== entry.hash) paths.add(path);
  for (const path of before.keys()) if (!after.has(path)) paths.add(path);
  return [...paths].sort();
}

function entryExistsSync(path) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return error?.code !== "ENOENT";
  }
}

const GIT_DIR_MARKERS = ["objects", "refs", "packed-refs", "config", "index", "commondir", "worktrees"];

function isGitEntry(path) {
  try {
    const st = lstatSync(path);
    if (st.isFile() || st.isSymbolicLink()) return true;
    return st.isDirectory() && GIT_DIR_MARKERS.some((name) => entryExistsSync(resolveOsPath(path, name)));
  } catch (error) {
    return error?.code !== "ENOENT" && error?.code !== "ENOTDIR";
  }
}

function resolveOsPath(base, target) {
  return isAbsolute(target) ? target : `${base.replace(/\/+$/, "")}/${target}`;
}

const GIT_INT_FACTORS = { k: 1024n, m: 1048576n, g: 1073741824n };

export function parseGitEnvBool(value) {
  if (!value) return false;
  if (/^(true|yes|on)$/i.test(value)) return true;
  const match = /^[ \t\n\v\f\r]*[+-]?(?:0x([0-9a-f]+)|0b([01]+)|(0[0-7]*)|([1-9]\d*))([kmg])?$/i.exec(value);
  if (!match) return false;
  const [, hex, bin, oct, dec, unit] = match;
  const mag = BigInt(hex ? `0x${hex}` : bin ? `0b${bin}` : oct ? `0o${oct}` : dec);
  const scaled = mag * (unit ? GIT_INT_FACTORS[unit.toLowerCase()] : 1n);
  return scaled !== 0n && scaled <= 2147483647n;
}

export function gitCeilings(raw = "") {
  const ceilings = new Set();
  let resolveSymlinks = true;
  for (const entry of raw.split(delimiter)) {
    if (!entry) {
      resolveSymlinks = false;
      continue;
    }
    if (!isAbsolute(entry)) continue;
    if (!resolveSymlinks) {
      const cleaned = entry.length > 1 && entry.endsWith(sep) ? entry.slice(0, -1) : entry;
      if (entry === sep || cleaned !== sep) ceilings.add(cleaned);
      continue;
    }
    try {
      ceilings.add(realpathSync.native(entry));
    } catch {}
  }
  return ceilings;
}

// Detects an on-disk Git repository marker even when corrupt metadata causes git rev-parse to fail.
function hasGitRepoMarker(cwd) {
  const realBase = realpathSync.native(cwd);
  if (process.env.GIT_DIR !== undefined) {
    return Boolean(process.env.GIT_DIR) && isGitEntry(resolveOsPath(realBase, process.env.GIT_DIR));
  }
  const acrossFs = parseGitEnvBool(process.env.GIT_DISCOVERY_ACROSS_FILESYSTEM);
  const rootDev = statSync(realBase).dev;
  const ceilings = gitCeilings(process.env.GIT_CEILING_DIRECTORIES);
  let dir = realBase;
  while (true) {
    if (isGitEntry(join(dir, ".git"))) return true;
    const parent = resolve(dir, "..");
    if (parent === dir || ceilings.has(parent)) return false;
    if (!acrossFs) {
      try {
        if (statSync(parent).dev !== rootDev) return false;
      } catch {
        return false;
      }
    }
    dir = parent;
  }
}

function probeGitRepo(cwd) {
  const run = spawnSync("git", ["rev-parse", "--is-inside-work-tree"], { cwd, encoding: "utf8" });
  if (run.status !== 0) return { git: false, failed: true };
  return { git: run.stdout.trim() === "true", failed: false };
}

export function isGitRepo(cwd) {
  return probeGitRepo(cwd).git;
}

const HEAD_COMMIT = ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"];
const GIT_BLOB_MAX_BUFFER = 16 * 1024 * 1024;

function stripLineEnd(text) {
  if (!text.endsWith("\n")) return text;
  return process.platform === "win32" && text.endsWith("\r\n") ? text.slice(0, -2) : text.slice(0, -1);
}

// Distinguishes a genuinely unborn branch (symbolic refs/heads/* ref whose target ref does not
// exist yet in a valid ref store) from a corrupt ref store or non-commit target ref.
function classifyMissingHead(cwd, { ref, refPath, commonDir, refFormat, showRefStatus, showRefVerifyStatus }) {
  if (refFormat !== "reftable") {
    const base = realpathSync.native(cwd);
    if (entryExistsSync(resolveOsPath(base, refPath))) {
      return { head: null, error: `HEAD ref ${ref} is corrupt or unreadable` };
    }
    if (!commonDir) return { head: null, error: "HEAD git-common-dir could not be resolved" };
    const packed = resolveOsPath(resolveOsPath(base, commonDir), "packed-refs");
    try {
      if (!statSync(packed).isFile()) return { head: null, error: `packed-refs is invalid for ${ref}` };
    } catch (error) {
      if (error?.code !== "ENOENT" || entryExistsSync(packed)) {
        return { head: null, error: `could not inspect packed-refs for ${ref}` };
      }
    }
  }
  if (showRefStatus !== 0 && showRefStatus !== 1) {
    return { head: null, error: "repository refs are corrupt or unreadable" };
  }
  if (showRefStatus === 0 && showRefVerifyStatus !== 1) {
    return { head: null, error: `HEAD ref ${ref} cannot be resolved to a commit` };
  }
  return { head: null, error: null };
}

// The commit HEAD names in a Git work tree: { head, error }. `head: null, error: null` means
// outside Git or a genuinely unborn branch; a non-null `error` marks a corrupt existing HEAD.
function gitHead(cwd) {
  const run = spawnSync("git", HEAD_COMMIT, { cwd, encoding: "utf8" });
  if (run.status === 0 && run.stdout.trim()) return { head: run.stdout.trim(), error: null };
  const sym = spawnSync("git", ["symbolic-ref", "--quiet", "HEAD"], { cwd, encoding: "utf8" });
  const ref = sym.status === 0 ? stripLineEnd(sym.stdout) : "";
  if (sym.status !== 0 || !ref.startsWith("refs/heads/")) {
    return { head: null, error: "HEAD is invalid or cannot be resolved" };
  }
  const refPath = spawnSync("git", ["rev-parse", "--git-path", ref], { cwd, encoding: "utf8" });
  const common = spawnSync("git", ["rev-parse", "--git-common-dir"], { cwd, encoding: "utf8" });
  const format = spawnSync("git", ["rev-parse", "--show-ref-format"], { cwd, encoding: "utf8" });
  const showRef = spawnSync("git", ["show-ref", "--quiet"], { cwd, encoding: "utf8" });
  const showRefStatus = showRef.error ? null : showRef.status;
  const verify = showRefStatus === 0 ? spawnSync("git", ["show-ref", "--verify", "--quiet", ref], { cwd, encoding: "utf8" }) : null;
  const showRefVerifyStatus = verify ? (verify.error ? null : verify.status) : null;
  return classifyMissingHead(cwd, {
    ref,
    refPath: refPath.status === 0 ? stripLineEnd(refPath.stdout) : "",
    commonDir: common.status === 0 ? stripLineEnd(common.stdout) : "",
    refFormat: format.status === 0 ? stripLineEnd(format.stdout) : "",
    showRefStatus,
    showRefVerifyStatus,
  });
}

async function gitHeadAsync(cwd, signal) {
  try {
    const out = (await execFileAsync("git", HEAD_COMMIT, { cwd, encoding: "utf8", signal })).stdout.trim();
    if (out) return { head: out, error: null };
  } catch {
    signal?.throwIfAborted();
  }
  let symOk = false;
  let ref = "";
  try {
    ref = stripLineEnd((await execFileAsync("git", ["symbolic-ref", "--quiet", "HEAD"], { cwd, encoding: "utf8", signal })).stdout);
    symOk = Boolean(ref);
  } catch {
    signal?.throwIfAborted();
  }
  if (!symOk || !ref.startsWith("refs/heads/")) {
    return { head: null, error: "HEAD is invalid or cannot be resolved" };
  }
  let refPath = "";
  try {
    refPath = stripLineEnd((await execFileAsync("git", ["rev-parse", "--git-path", ref], { cwd, encoding: "utf8", signal })).stdout);
  } catch {
    signal?.throwIfAborted();
  }
  let commonDir = "";
  try {
    commonDir = stripLineEnd((await execFileAsync("git", ["rev-parse", "--git-common-dir"], { cwd, encoding: "utf8", signal })).stdout);
  } catch {
    signal?.throwIfAborted();
  }
  let refFormat = "";
  try {
    refFormat = stripLineEnd((await execFileAsync("git", ["rev-parse", "--show-ref-format"], { cwd, encoding: "utf8", signal })).stdout);
  } catch {
    signal?.throwIfAborted();
  }
  let showRefStatus = 0;
  try {
    await execFileAsync("git", ["show-ref", "--quiet"], { cwd, encoding: "utf8", signal });
  } catch (error) {
    signal?.throwIfAborted();
    showRefStatus = typeof error?.code === "number" ? error.code : null;
  }
  let showRefVerifyStatus = null;
  if (showRefStatus === 0) {
    try {
      await execFileAsync("git", ["show-ref", "--verify", "--quiet", ref], { cwd, encoding: "utf8", signal });
      showRefVerifyStatus = 0;
    } catch (error) {
      signal?.throwIfAborted();
      showRefVerifyStatus = typeof error?.code === "number" ? error.code : null;
    }
  }
  return classifyMissingHead(cwd, { ref, refPath, commonDir, refFormat, showRefStatus, showRefVerifyStatus });
}

function hasStartBlobEntry(treeOut) {
  return /^100\d{3} blob /.test(treeOut.toString("utf8"));
}

// Lines keep their "\n", so a change to the final newline is a visible change.
function splitLines(text) {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? [];
}

function diffLine(op, line) {
  return line.endsWith("\n") ? `${op}${line.slice(0, -1)}` : `${op}${line}\n\\ No newline at end of file`;
}

function diffOps(a, b) {
  let prefix = 0;
  while (prefix < a.length && prefix < b.length && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < a.length - prefix && suffix < b.length - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;
  const ops = a.slice(0, prefix).map((line) => [" ", line]);
  const am = a.slice(prefix, a.length - suffix);
  const bm = b.slice(prefix, b.length - suffix);
  const n = am.length;
  const m = bm.length;
  if (n * m > DIFF_CELL_LIMIT) {
    // Too large for LCS: emit a valid whole-block replacement.
    for (const line of am) ops.push(["-", line]);
    for (const line of bm) ops.push(["+", line]);
  } else {
    const w = m + 1;
    const lcs = new Uint32Array((n + 1) * w);
    for (let i = n - 1; i >= 0; i--) {
      for (let j = m - 1; j >= 0; j--) {
        lcs[i * w + j] = am[i] === bm[j] ? lcs[(i + 1) * w + j + 1] + 1 : Math.max(lcs[(i + 1) * w + j], lcs[i * w + j + 1]);
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (am[i] === bm[j]) {
        ops.push([" ", am[i]]);
        i++;
        j++;
      } else if (lcs[(i + 1) * w + j] >= lcs[i * w + j + 1]) ops.push(["-", am[i++]]);
      else ops.push(["+", bm[j++]]);
    }
    while (i < n) ops.push(["-", am[i++]]);
    while (j < m) ops.push(["+", bm[j++]]);
  }
  for (const line of a.slice(a.length - suffix)) ops.push([" ", line]);
  return ops;
}

// Unified diff between two texts; "" when they are equal.
export function unifiedDiff(oldText, newText, oldName, newName, context = 3) {
  const ops = diffOps(splitLines(oldText), splitLines(newText));
  if (!ops.some(([op]) => op !== " ")) return "";
  let ai = 0;
  let bi = 0;
  const rows = ops.map(([op, line]) => {
    const row = { op, line, a: ai, b: bi };
    if (op !== "+") ai++;
    if (op !== "-") bi++;
    return row;
  });
  const out = [`--- ${oldName}`, `+++ ${newName}`];
  let i = 0;
  while (i < rows.length) {
    if (rows[i].op === " ") {
      i++;
      continue;
    }
    const start = Math.max(0, i - context);
    let end = i;
    while (end < rows.length) {
      if (rows[end].op !== " ") {
        end++;
        continue;
      }
      let k = end;
      while (k < rows.length && rows[k].op === " ") k++;
      if (k < rows.length && k - end <= 2 * context) {
        end = k;
        continue;
      }
      end = Math.min(rows.length, end + context);
      break;
    }
    const hunk = rows.slice(start, end);
    const oldLen = hunk.filter((r) => r.op !== "+").length;
    const newLen = hunk.filter((r) => r.op !== "-").length;
    const oldStart = oldLen === 0 ? hunk[0].a : hunk[0].a + 1;
    const newStart = newLen === 0 ? hunk[0].b : hunk[0].b + 1;
    out.push(`@@ -${oldStart},${oldLen} +${newStart},${newLen} @@`);
    for (const row of hunk) out.push(diffLine(row.op, row.line));
    i = end;
  }
  return `${out.join("\n")}\n`;
}

function isBinary(buffer) {
  return buffer.subarray(0, 8000).includes(0);
}

// Tracks what a run changed in `cwd`, with or without Git.
export class ChangeTracker {
  #initial = null;
  #current = null;
  #baseline = new Map(); // path -> hash of captured blob
  #verifiedStartBlobs = new Set(); // uncaptured paths whose run-start Git copy was verified
  #verify = null; // { snapshot, mismatched, reads } while verifiedDiff() renders
  // WHY: an uncaptured file's original content comes from the commit HEAD named at begin, never
  // live HEAD: a commit by the builder or after the review would change what "original" means.
  #startHead = null;
  #startHeadError = null;
  #fsCwd = null;

  // maxDiffFileBytes: a file larger than this on either side is reported without being read.
  // stateRoot: the directory no write under runDir may leave through a symlink; by default cwd
  // when runDir is inside it, else runDir.
  constructor({ cwd, runDir, stateRoot, maxFileBytes = 1024 * 1024, maxTotalBytes = 64 * 1024 * 1024, maxLazyBytes = 16 * 1024 * 1024, maxDiffFileBytes = maxLazyBytes, snapshotTimeoutMs }) {
    validateSnapshotTimeout(snapshotTimeoutMs);
    this.snapshotTimeoutMs = snapshotTimeoutMs;
    this.cwd = cwd;
    // Agents report real paths (macOS: /private/var/... for /var/...), so match both forms.
    this.realCwd = realpathSync.native(cwd);
    this.#fsCwd = cwd.split(/[/\\]/).includes("..") ? this.realCwd : cwd;
    this.runDir = runDir;
    this.stateRoot = stateRoot ?? (contains(this.#fsCwd, runDir) ? this.#fsCwd : runDir);
    this.baselineDir = join(runDir, "baseline");
    this.objectsDir = join(this.baselineDir, "objects");
    this.maxFileBytes = maxFileBytes;
    this.maxTotalBytes = maxTotalBytes;
    this.maxLazyBytes = maxLazyBytes;
    this.maxDiffFileBytes = maxDiffFileBytes;
    this.git = false;
  }

  // Records the starting state and copies baseline content for git-less diffs.
  begin() {
    this.#makeObjectsDir();
    const probe = probeGitRepo(this.cwd);
    this.git = probe.git;
    ({ head: this.#startHead, error: this.#startHeadError } = this.git
      ? gitHead(this.cwd)
      : { head: null, error: probe.failed && hasGitRepoMarker(this.cwd) ? "Git repository metadata is corrupt or unreadable" : null });
    this.#initial = snapshot(this.#fsCwd);
    this.#current = this.#initial;
    let total = 0;
    for (const [path, entry] of this.#initial) {
      if (!entry.blob || entry.size > this.maxFileBytes || total + entry.size > this.maxTotalBytes) continue;
      if (this.#capture(path, entry.blob)) total += entry.size;
    }
    this.#writeManifest();
    return this;
  }

  async beginAsync({ signal, timeoutMs = this.snapshotTimeoutMs } = {}) {
    return withDeadline({ signal, timeoutMs, label: "Baseline preparation" }, async (signal) => {
      this.#makeObjectsDir();
      signal?.throwIfAborted();
      let probeFailed = false;
      try {
        const git = await execFileAsync("git", ["rev-parse", "--is-inside-work-tree"], { cwd: this.cwd, encoding: "utf8", signal });
        this.git = git.stdout.trim() === "true";
      } catch {
        signal?.throwIfAborted();
        this.git = false;
        probeFailed = true;
      }
      ({ head: this.#startHead, error: this.#startHeadError } = this.git
        ? await gitHeadAsync(this.cwd, signal)
        : { head: null, error: probeFailed && hasGitRepoMarker(this.cwd) ? "Git repository metadata is corrupt or unreadable" : null });
      const initial = await snapshotAsync(this.#fsCwd, { signal });
      let total = 0;
      for (const [path, entry] of initial) {
        signal?.throwIfAborted();
        if (!entry.blob || entry.size > this.maxFileBytes || total + entry.size > this.maxTotalBytes) continue;
        if (await this.#captureAsync(path, entry.blob, signal)) total += entry.size;
      }
      signal?.throwIfAborted();
      await safeWriteFileAsync(this.stateRoot, join(this.baselineDir, "manifest.json"), this.#manifest(initial), { signal });
      signal?.throwIfAborted();
      this.#initial = initial;
      this.#current = initial;
      return this;
    });
  }

  // An external runDir is its own state root, and a confined write needs its root to exist.
  #makeObjectsDir() {
    if (this.stateRoot === this.runDir) mkdirSync(this.runDir, { recursive: true });
    safeMkdir(this.stateRoot, this.objectsDir);
  }

  get started() {
    return this.#initial !== null;
  }

  // The commit HEAD named when the baseline was taken; null outside Git or before a first commit.
  get startHead() {
    return this.#startHead;
  }

  async #captureAsync(path, expectedBlob, signal) {
    let data;
    try {
      const file = await open(join(this.#fsCwd, path), READ_FLAGS);
      try {
        if (!(await file.stat()).isFile()) return false;
        data = await file.readFile({ signal });
      } finally {
        await file.close();
      }
    } catch {
      signal?.throwIfAborted();
      return false;
    }
    signal?.throwIfAborted();
    if (sha256(data) !== expectedBlob) return false;
    try {
      await safeWriteFileAsync(this.stateRoot, join(this.objectsDir, expectedBlob), data, { exclusive: true, signal });
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
    this.#baseline.set(path, expectedBlob);
    return true;
  }

  #capture(path, expectedBlob, content) {
    let data = content;
    try {
      data ??= readRegular(join(this.#fsCwd, path));
    } catch {
      return false;
    }
    if (sha256(data) !== expectedBlob) return false;
    try {
      safeWriteFile(this.stateRoot, join(this.objectsDir, expectedBlob), data, { exclusive: true });
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
    this.#baseline.set(path, expectedBlob);
    return true;
  }

  #manifest(initial = this.#initial) {
    const files = {};
    for (const [path, entry] of initial) {
      files[path] = { hash: entry.hash, size: entry.size, captured: this.#baseline.has(path), ...(entry.target !== undefined ? { target: entry.target } : {}) };
    }
    return `${JSON.stringify({ cwd: this.cwd, git: this.git, ...(this.#startHead ? { startHead: this.#startHead } : {}), files }, null, 2)}\n`;
  }

  #writeManifest() {
    safeWriteFile(this.stateRoot, join(this.baselineDir, "manifest.json"), this.#manifest());
  }

  // Writes a run record such as final.diff into runDir, refusing symlinks out of stateRoot.
  writeRunFile(name, text) {
    safeWriteFile(this.stateRoot, join(this.runDir, name), text);
  }

  removeRunFile(name) {
    safeUnlink(this.stateRoot, join(this.runDir, name));
  }

  // A path an agent reported, as the snapshot key it names; null when it is outside cwd.
  #relative(path) {
    if (typeof path !== "string" || path === "") return null;
    if (!isAbsolute(path)) path = join(this.cwd, path);
    for (const root of [this.cwd, this.realCwd]) {
      if (contains(root, path)) return toPosix(relative(root, normalize(path)));
    }
    return null;
  }

  // ACP update hook: captures baseline content of a file the agent is about to edit.
  observe(update) {
    if (!this.#initial) return;
    const kind = update?.sessionUpdate;
    if (kind !== "tool_call" && kind !== "tool_call_update") return;
    const changed = this.#baseline.size;
    for (const content of update.content ?? []) {
      if (content?.type !== "diff" || typeof content.oldText !== "string") continue;
      const rel = this.#relative(content.path);
      const initial = rel && this.#initial.get(rel);
      if (initial?.blob && !this.#baseline.has(rel)) this.#capture(rel, initial.blob, Buffer.from(content.oldText));
    }
    for (const location of update.locations ?? []) {
      const rel = this.#relative(location.path);
      const initial = rel && this.#initial.get(rel);
      if (initial?.blob && !this.#baseline.has(rel) && initial.size <= this.maxLazyBytes) this.#capture(rel, initial.blob);
    }
    if (this.#baseline.size !== changed) this.#writeManifest();
  }

  snapshot() {
    this.#current = snapshot(this.#fsCwd, { previous: this.#current });
    return this.#current;
  }

  // The latest snapshot taken; what verifiedDiff() checks an approved state against.
  get lastSnapshot() {
    return this.#current;
  }

  // What the latest snapshot could not read: its changes may show unreadable files as deleted.
  get incomplete() {
    return snapshotErrors(this.#current);
  }

  // What the baseline could not read: files there would later show as added.
  get baselineIncomplete() {
    return snapshotErrors(this.#initial);
  }

  async snapshotAsync({ signal, timeoutMs = this.snapshotTimeoutMs, fresh = false } = {}) {
    this.#current = await snapshotAsync(this.#fsCwd, { previous: this.#current, signal, timeoutMs, fresh });
    return this.#current;
  }

  async changesAsync(options) {
    return this.changes(await this.snapshotAsync(options));
  }

  // Cancellation uses only completed snapshots rather than starting another scan.
  changesCached() {
    return this.#initial ? this.changes(this.#current) : [];
  }

  // A complete first snapshot is required; maxMs bounds only further stability observations.
  async quiesce({ intervalMs = 200, maxMs = 5000, signal } = {}) {
    if (maxMs !== 0) validateSnapshotTimeout(maxMs);
    let last = await this.snapshotAsync({ signal });
    if (maxMs === 0) return { stable: false, snapshot: last };
    try {
      return await withDeadline({ signal, timeoutMs: maxMs, code: "quiesce_timeout", label: "Workspace quiescence" }, async (signal) => {
        for (;;) {
          await delay(intervalMs, undefined, { signal });
          const next = await this.snapshotAsync({ signal });
          if (sameSnapshot(last, next)) return { stable: true, snapshot: next };
          last = next;
        }
      });
    } catch (error) {
      signal?.throwIfAborted();
      if (error.code === "quiesce_timeout" && last) return { stable: false, snapshot: last };
      throw error;
    }
  }

  // Files changed since baseline, sorted by path.
  changes(current = this.snapshot()) {
    const out = [];
    for (const path of mutatedPaths(this.#initial, current)) {
      const before = this.#initial.get(path)?.hash ?? null;
      const after = current.get(path)?.hash ?? null;
      out.push({ path, status: before === null ? "added" : after === null ? "deleted" : "modified", before, after });
    }
    return out;
  }

  // diff() of `changes` whose every read of the files as they are now is checked against `snapshot`.
  // `mismatched` lists the paths whose current content, mode, or symlink target no longer matches
  // it, or that could not be read; the text may show such a path as it is now, not as verified.
  // Files are read asynchronously, within `signal` and one at a time: each is rendered and released
  // before the next is read, so at most one file's content, within the per-file diff limit, is held.
  // Once the text reaches `maxBytes`, the remaining files are only hashed. A captured baseline copy
  // is read and checked against its recorded hash; one that is missing or differs rejects with
  // `baseline_mismatch`, so the diff never shows other content as the original.
  // WHY: `timeoutMs` bounds the time spent reading and hashing, summed over all files, not the
  // synchronous rendering between reads: a slow render must not expire the deadline of a later read.
  async verifiedDiff({ changes, snapshot, maxBytes = 200_000, signal, timeoutMs = this.snapshotTimeoutMs, now } = {}) {
    signal?.throwIfAborted();
    validateSnapshotTimeout(timeoutMs);
    const io = readBudget({ signal, timeoutMs, label: "Diff verification", now });
    const buffer = Buffer.allocUnsafe(64 * 1024);
    const mismatched = [];
    let text = "";
    let full = false;
    for (const change of changes) {
      const { read, baseline } = await io(async (signal) => ({
        read: await this.#readNow(change.path, buffer, signal, !full),
        baseline: await this.#readBaseline(change, buffer, signal, !full),
      }));
      this.#verify = { snapshot, mismatched, reads: new Map([[change.path, read]]), baselines: new Map(baseline ? [[change.path, baseline]] : []) };
      try {
        if (full) {
          try {
            this.#describeNow(change.path);
          } catch {}
          continue;
        }
        const piece = this.#fileDiff(change);
        if (text.length + piece.length > maxBytes) {
          text += piece.slice(0, Math.max(0, maxBytes - text.length));
          text += `\n[diff truncated at ${maxBytes} characters; ${changes.length} files changed]\n`;
          full = true;
        } else {
          text += piece;
        }
      } finally {
        this.#verify = null;
      }
    }
    signal?.throwIfAborted();
    return { text, mismatched: [...new Set(mismatched)].sort() };
  }

  // The captured baseline copy of `change`, read through one descriptor that follows no symlink and
  // checked against its recorded hash, whether or not the diff shows it. Its content is returned
  // only when `keep` is set and it is within the per-file diff limit; otherwise it is only hashed.
  async #readBaseline({ path, status }, buffer, signal, keep) {
    const old = status === "added" ? null : this.#initial.get(path);
    const expected = this.#baseline.get(path);
    if (!old) return undefined;
    if (!expected) {
      if (!old.blob || old.size > this.maxDiffFileBytes) return undefined;
      if (!keep && !this.#verifiedStartBlobs.has(path) && !this.#startHeadError) return undefined;
      const data = await this.#startBlobAsync(path, old, signal);
      return keep ? data : undefined;
    }
    const keepBytes = keep && old.target === undefined && old.size <= this.maxDiffFileBytes ? this.maxDiffFileBytes : -1;
    const full = join(this.objectsDir, expected);
    let read;
    try {
      const file = await open(full, READ_FLAGS);
      try {
        if (!(await file.stat()).isFile()) throw notRegular(full);
        read = await readHandle(file, buffer, signal, keepBytes);
      } finally {
        await file.close();
      }
    } catch (err) {
      signal?.throwIfAborted();
      throw baselineMismatch(path, err?.code ?? err?.message ?? err);
    }
    if (read.blob !== expected || (keepBytes >= 0 && !read.data)) throw baselineMismatch(path, "its content does not match the recorded hash");
    return read.data;
  }

  // What `path` is now and its compared state, read through one descriptor that follows no symlink:
  // { now, actual }, both null when the path is gone or not a file, or { error }. A regular file's
  // content is kept only when `keep` is set and it stays within the per-file diff limit as read.
  async #readNow(path, buffer, signal, keep) {
    const full = join(this.#fsCwd, path);
    try {
      const stat = await lstat(full);
      if (stat.isSymbolicLink()) {
        const target = await readlink(full);
        return { now: { mode: stat.mode, size: stat.size, target }, actual: `symlink:${sha256(target)}` };
      }
      if (!stat.isFile()) return { now: null, actual: null };
      const file = await open(full, READ_FLAGS);
      try {
        const fstat = await file.stat();
        if (!fstat.isFile()) throw notRegular(full);
        // Size is checked first: a file over the diff limit is only hashed, never held.
        const keepBytes = keep && fstat.size <= this.maxDiffFileBytes ? this.maxDiffFileBytes : -1;
        const read = await readHandle(file, buffer, signal, keepBytes);
        const size = Math.max(fstat.size, read.size);
        return { now: { mode: fstat.mode, size, data: read.data, blob: read.blob }, actual: fileHash(read.blob, fstat.mode) };
      } finally {
        await file.close();
      }
    } catch (err) {
      signal?.throwIfAborted();
      return gone(err) ? { now: null, actual: null } : { error: err };
    }
  }

  // What `path` is now, for a diff: null when it is gone. While verifying, the read verifiedDiff()
  // already made is used and checked against the snapshot.
  #describeNow(path) {
    const full = join(this.#fsCwd, path);
    if (!this.#verify) return describePath(full);
    const expected = this.#verify.snapshot.get(path)?.hash ?? null;
    const read = this.#verify.reads.get(path) ?? { error: new Error(`${path} was not read for verification`) };
    if (read.error) {
      this.#verify.mismatched.push(path);
      throw read.error;
    }
    if (read.actual !== expected) this.#verify.mismatched.push(path);
    return read.now;
  }

  // Unified diff of every change since baseline, truncated to `maxBytes`.
  diff({ changes = this.changes(), maxBytes = 200_000 } = {}) {
    let text = "";
    for (const change of changes) {
      const piece = this.#fileDiff(change);
      if (text.length + piece.length > maxBytes) {
        // Keep the head of an oversized diff rather than dropping it entirely.
        text += piece.slice(0, Math.max(0, maxBytes - text.length));
        text += `\n[diff truncated at ${maxBytes} characters; ${changes.length} files changed]\n`;
        break;
      }
      text += piece;
    }
    return text;
  }

  #fileDiff({ path, status }) {
    const header = `diff --pi-dispatch a/${path} b/${path} (${status})\n`;
    const old = status === "added" ? null : this.#initial.get(path);
    let now = null;
    try {
      // A deleted path is checked as well while verifying: it must still be gone.
      if (status !== "deleted" || this.#verify) now = this.#describeNow(path);
    } catch {}
    if (status === "deleted") now = null;
    else if (!now) return `${header}(file unreadable)\n`;
    // A symlink's content is its target: shown, never followed. A regular file on the other side
    // of a type change is diffed as if it were added or deleted.
    if (old?.target !== undefined || now?.target !== undefined) {
      const kind = (entry) => (entry.target !== undefined ? `symlink -> ${entry.target}` : "regular file");
      const types = `${old ? `was: ${kind(old)}\n` : ""}${now ? `now: ${kind(now)}\n` : ""}`;
      const oldFile = old?.target === undefined ? old : null;
      const newFile = now?.target === undefined ? now : null;
      if (!oldFile && !newFile) return header + types;
      return header + types + this.#contentDiff(path, oldFile ? "deleted" : "added", oldFile, newFile);
    }
    return header + this.#contentDiff(path, status, old, now);
  }

  // Diff body for regular files: `old` and `now` are null on the side where there is no file.
  #contentDiff(path, status, old, now) {
    let modes = "";
    if (!old && now.mode & 0o111) modes = `new file mode ${fileMode(now.mode)}\n`;
    else if (old && !now && old.mode & 0o111) modes = `deleted file mode ${fileMode(old.mode)}\n`;
    else if (old && now && (old.mode & 0o111) !== (now.mode & 0o111)) modes = `old mode ${fileMode(old.mode)}\nnew mode ${fileMode(now.mode)}\n`;
    const baselineHash = this.#baseline.get(path);
    if (old && !baselineHash && modes && (now?.blob ?? this.#current?.get(path)?.blob) === old.blob) return modes;
    // Sizes are checked before anything is read: building a diff holds both sides in memory.
    const size = Math.max(old?.size ?? 0, now?.size ?? 0);
    if (size > this.maxDiffFileBytes) {
      return `${modes}(file ${status}; ${size} bytes is over the ${this.maxDiffFileBytes}-byte diff limit, so no diff is shown)\n`;
    }
    let oldBuf = Buffer.alloc(0);
    if (old) {
      if (!baselineHash) return modes + (this.#verify ? this.#headDiff(path, status, now) : this.#fallbackDiff(path, status));
      oldBuf = this.#verify ? this.#verify.baselines.get(path) : this.#readBaselineSync(baselineHash);
      if (!oldBuf) return `${modes}(file ${status}; its baseline copy is missing or does not match the recorded hash, so no diff is shown)\n`;
    }
    let newBuf = Buffer.alloc(0);
    if (now?.data) newBuf = now.data;
    else if (now && this.#verify) {
      // WARN: a verifying diff never rereads the file; content it did not keep is not shown.
      return `${modes}(file ${status}; its content was not kept for the diff, so no diff is shown)\n`;
    } else if (now) {
      try {
        newBuf = readRegular(join(this.#fsCwd, path));
      } catch {
        return "(file unreadable)\n";
      }
    }
    if (isBinary(oldBuf) || isBinary(newBuf)) return `${modes}Binary file ${status}\n`;
    const a = status === "added" ? "/dev/null" : `a/${path}`;
    const b = status === "deleted" ? "/dev/null" : `b/${path}`;
    return modes + unifiedDiff(oldBuf.toString("utf8"), newBuf.toString("utf8"), a, b);
  }

  // A captured baseline copy, read without following a symlink; undefined unless its content
  // still matches `expected`.
  #readBaselineSync(expected) {
    try {
      const data = readRegular(join(this.objectsDir, expected));
      return sha256(data) === expected ? data : undefined;
    } catch {
      return undefined;
    }
  }

  // `path` as the run-start commit holds it: `undefined` when it is not in that commit or there
  // is no such commit, else its bytes. Git may store a file in another form than the work tree, so
  // the raw blob is tried first, then the blob through the repository's filters.
  // A failed Git lookup or content matching neither hash rejects with `baseline_mismatch`.
  #startBlobSpec(path) {
    return `${this.#startHead}:./${path}`;
  }

  #startBlobChecked(path, old, raw, filtered) {
    if (raw !== undefined && sha256(raw) === old.blob) return raw;
    if (filtered !== undefined && sha256(filtered) === old.blob) return filtered;
    throw gitBaselineMismatch(path, `its copy in the run-start commit ${this.#startHead} does not match the baseline hash`);
  }

  async #startBlobAsync(path, old, signal) {
    if (this.#startHeadError) throw gitBaselineMismatch(path, this.#startHeadError);
    if (!this.git || !this.#startHead) return undefined;
    const spec = this.#startBlobSpec(path);
    const git = (args) => execFileAsync("git", args, { cwd: this.cwd, encoding: "buffer", maxBuffer: GIT_BLOB_MAX_BUFFER, signal });
    let treeOut;
    try {
      treeOut = (await git(["--literal-pathspecs", "ls-tree", "-z", this.#startHead, "--", `./${path}`])).stdout;
    } catch (err) {
      signal?.throwIfAborted();
      throw gitBaselineMismatch(path, `could not inspect the run-start commit ${this.#startHead} in Git (${err?.message ?? err})`);
    }
    if (!hasStartBlobEntry(treeOut)) {
      if (this.#verifiedStartBlobs.has(path)) {
        throw gitBaselineMismatch(path, `its entry in the run-start commit ${this.#startHead} is no longer readable`);
      }
      return undefined;
    }
    const read = async (args) => {
      try {
        return (await git(args)).stdout;
      } catch {
        signal?.throwIfAborted();
        return undefined;
      }
    };
    const raw = await read(["cat-file", "blob", spec]);
    if (raw !== undefined && sha256(raw) === old.blob) {
      this.#verifiedStartBlobs.add(path);
      return raw;
    }
    const verified = this.#startBlobChecked(path, old, raw, await read(["cat-file", "--filters", spec]));
    this.#verifiedStartBlobs.add(path);
    return verified;
  }

  #startBlobSync(path, old) {
    if (this.#startHeadError) throw gitBaselineMismatch(path, this.#startHeadError);
    if (!this.git || !this.#startHead) return undefined;
    const spec = this.#startBlobSpec(path);
    const git = (args) => spawnSync("git", args, { cwd: this.cwd, maxBuffer: GIT_BLOB_MAX_BUFFER });
    const tree = git(["--literal-pathspecs", "ls-tree", "-z", this.#startHead, "--", `./${path}`]);
    if (tree.status !== 0) {
      throw gitBaselineMismatch(path, `could not inspect the run-start commit ${this.#startHead} in Git`);
    }
    if (!hasStartBlobEntry(tree.stdout)) {
      if (this.#verifiedStartBlobs.has(path)) {
        throw gitBaselineMismatch(path, `its entry in the run-start commit ${this.#startHead} is no longer readable`);
      }
      return undefined;
    }
    const read = (args) => {
      const run = git(args);
      return run.status === 0 ? run.stdout : undefined;
    };
    const raw = read(["cat-file", "blob", spec]);
    if (raw !== undefined && sha256(raw) === old.blob) return raw;
    return this.#startBlobChecked(path, old, raw, read(["cat-file", "--filters", spec]));
  }

  #startDiff(path, status, oldBuf, newBuf) {
    const note = "(no baseline copy; compared with the run-start commit, whose copy matches the baseline)\n";
    if (isBinary(oldBuf) || isBinary(newBuf)) return `${note}Binary file ${status}\n`;
    return note + unifiedDiff(oldBuf.toString("utf8"), newBuf.toString("utf8"), `a/${path}`, status === "deleted" ? "/dev/null" : `b/${path}`);
  }

  // The verifying form of #fallbackDiff: the run-start copy verifiedDiff() already read and checked
  // is diffed against the content already read and checked, so nothing is read again.
  #headDiff(path, status, now) {
    const oldBuf = this.#verify.baselines.get(path);
    if (!oldBuf || (now && !now.data)) return `(file ${status}; no baseline copy was captured, so no diff is available)\n`;
    return this.#startDiff(path, status, oldBuf, now?.data ?? Buffer.alloc(0));
  }

  #fallbackDiff(path, status) {
    const missing = `(file ${status}; no baseline copy was captured, so no diff is available)\n`;
    let oldBuf;
    try {
      oldBuf = this.#startBlobSync(path, this.#initial.get(path));
    } catch {
      return `(file ${status}; its copy in the run-start commit does not match the baseline, so no diff is shown)\n`;
    }
    if (!oldBuf) return missing;
    let newBuf = Buffer.alloc(0);
    if (status !== "deleted") {
      try {
        newBuf = readRegular(join(this.#fsCwd, path));
      } catch {
        return "(file unreadable)\n";
      }
    }
    return this.#startDiff(path, status, oldBuf, newBuf);
  }
}
