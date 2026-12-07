import { closeSync, constants, existsSync, fstatSync, ftruncateSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, unlinkSync, writeFile, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, relative, sep } from "node:path";
import { promisify } from "node:util";

const writeFd = promisify(writeFile);

// Resolves symlinks, so two spellings of one directory compare equal. A directory that does not
// exist yet resolves through its nearest existing ancestor, which may itself be a symlink.
// The path is not normalized first: `alias/..` is the parent of alias's target, not the directory
// holding alias, and only realpath knows which.
export function canonicalDir(cwd) {
  const missing = [];
  let dir = cwd;
  for (;;) {
    try {
      return join(realpathSync.native(dir), ...missing);
    } catch (err) {
      const parent = dirname(dir);
      if (err.code !== "ENOENT" || parent === dir) throw err;
      missing.unshift(basename(dir));
      dir = parent;
    }
  }
}

export function contains(parent, child) {
  const rel = relative(parent, child);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

function outside(message) {
  return Object.assign(new Error(message), { code: "outside_root" });
}

// A root pinned to the directory it named when anchored: writes under it are refused once that
// path names another directory, for example after the workspace was swapped for a symlink.
// Every helper below takes either an anchored root or a plain path, which is resolved afresh.
export function anchorRoot(dir) {
  const path = canonicalDir(dir);
  const { dev, ino } = lstatSync(path);
  return Object.freeze({ path, dev, ino });
}

export function rootPath(root) {
  return typeof root === "string" ? root : root.path;
}

function replaced(root) {
  return Object.assign(new Error(`Refusing to write under ${root.path}: it is no longer the directory the run started in`), { code: "root_replaced" });
}

// The real root: an anchored root's own path once it is checked to still be that directory.
function realRootOf(root) {
  if (typeof root === "string") return canonicalDir(root);
  let stat;
  try {
    stat = lstatSync(root.path);
  } catch {
    throw replaced(root);
  }
  if (stat.isSymbolicLink() || !sameFile(stat, root)) throw replaced(root);
  return root.path;
}

// The real root, the path relative to it as spelled, and the path with every symlink on the way
// resolved (all inside the root). Components that do not exist yet are kept as spelled.
function resolveConfined(root, path) {
  const base = rootPath(root);
  if (!contains(base, path)) throw outside(`${path} is outside ${base}`);
  const realRoot = realRootOf(root);
  const rel = relative(base, path);
  const parts = rel.split(sep).filter(Boolean);
  let current = realRoot;
  for (let i = 0; i < parts.length; i++) {
    current = join(current, parts[i]);
    let stat;
    try {
      stat = lstatSync(current);
    } catch (err) {
      if (err.code === "ENOENT") return { realRoot, rel, resolved: join(current, ...parts.slice(i + 1)) };
      throw err;
    }
    if (!stat.isSymbolicLink()) continue;
    let target;
    try {
      target = realpathSync.native(current);
    } catch {
      throw outside(`Refusing to use ${path}: ${current} is a symlink that does not resolve`);
    }
    if (!contains(realRoot, target)) throw outside(`Refusing to use ${path}: ${current} is a symlink to ${target}, outside ${realRoot}`);
    current = target;
  }
  return { realRoot, rel, resolved: current };
}

// Returns the path, spelled from the real root, after checking that no symlink on the way to it
// leads outside `root`. `path` must be spelled under `root`. A dangling symlink is refused too:
// writing through it would create its target wherever it points. Components that do not exist yet
// are fine. This is a check of the moment; writes go through the safe* helpers below.
// WARN: the returned spelling, not `path`, is what was checked. `root/link/..` names the parent of
// link's target to the kernel, while the check (like `relative`) reads it as `root`.
export function confinedPath(root, path) {
  const { realRoot, rel } = resolveConfined(root, path);
  return join(realRoot, rel);
}

// Test seams: `validated(path)` runs after the path check, `anchored(dirPath)` once the parent
// directory is held open, each right before the next filesystem mutation.
export const testHooks = {};

// O_NOFOLLOW refuses a symlink planted as the last component; O_NONBLOCK keeps a planted FIFO from
// blocking the open.
const SAFE_FLAGS = (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
const DIR_FLAGS = constants.O_RDONLY | (constants.O_DIRECTORY ?? 0) | (constants.O_NOFOLLOW ?? 0);
const WRITE = constants.O_WRONLY | constants.O_CREAT;

// How a write names an entry inside a directory it holds, as openat(2) would; Node has no openat.
// - proc (Linux): /proc/self/fd/<fd>/<name> resolves <name> in the directory held by <fd>.
// - cwd (other POSIX): the process enters the held directory, checks that "." is that directory,
//   and uses the bare name. A working directory is held by inode, so a path swapped afterwards is
//   not followed.
// - none (Windows): no directory handles, so harness writes fail closed.
// WARN: cwd mode changes the process working directory for the length of one synchronous
// operation and restores it. No JavaScript runs in between, but another thread resolving a
// relative path at that instant would resolve it in the held directory.
export const ANCHOR_MODE = process.platform === "win32" ? "none" : process.platform === "linux" && existsSync("/proc/self/fd") ? "proc" : "cwd";

function changed(path) {
  return Object.assign(new Error(`Refusing to write under ${path}: it changed during the write`), { code: "path_changed" });
}

function sameFile(a, b) {
  return a.dev === b.dev && a.ino === b.ino;
}

// Enters directory `name` (relative to the current one) and checks it is the one `fd` holds.
function enter(name, fd, label) {
  process.chdir(name);
  if (!sameFile(lstatSync("."), fstatSync(fd))) throw changed(label);
}

// Runs `op(child)` with the directory reached by `parts` from `realRoot` held open, where
// `child(name)` names an entry of that directory. Each directory on the way is opened from the one
// above it without following a symlink, and created first when `create`.
function inDirectory(realRoot, parts, { create, anchor }, op) {
  if (ANCHOR_MODE === "none") {
    throw Object.assign(new Error(`Refusing to write under ${realRoot}: confined writes need directory handles, which this platform lacks`), { code: "confinement_unavailable" });
  }
  const proc = ANCHOR_MODE === "proc";
  const saved = proc ? null : process.cwd();
  let fd;
  try {
    fd = openSync(realRoot, DIR_FLAGS);
  } catch (err) {
    if (anchor && (err.code === "ELOOP" || err.code === "ENOENT" || err.code === "ENOTDIR")) throw replaced(anchor);
    throw err;
  }
  let dirPath = realRoot;
  try {
    if (anchor && !sameFile(fstatSync(fd), anchor)) throw replaced(anchor);
    if (!proc) enter(realRoot, fd, realRoot);
    const child = (name) => (proc ? `/proc/self/fd/${fd}/${name}` : name);
    for (const part of parts) {
      if (create) {
        try {
          mkdirSync(child(part));
        } catch (err) {
          if (err.code !== "EEXIST") throw err;
        }
      }
      const next = openSync(child(part), DIR_FLAGS);
      dirPath = join(dirPath, part);
      try {
        if (!proc) enter(part, next, dirPath);
      } catch (err) {
        closeSync(next);
        throw err;
      }
      closeSync(fd);
      fd = next;
    }
    testHooks.anchored?.(dirPath);
    return op(child, dirPath);
  } finally {
    closeSync(fd);
    if (saved !== null) process.chdir(saved);
  }
}

// The real root, the directories from it to `path`'s parent with symlinks inside the root
// resolved, and the last component. For a `file` the last component is kept as spelled, so a
// symlink there is refused by O_NOFOLLOW; for a directory it is resolved too. `checkLast: false`
// skips checking where a last-component symlink points, for removing it.
function locate(root, path, { file, checkLast = true }) {
  const { realRoot, rel, resolved: full } = checkLast ? resolveConfined(root, path) : resolveConfined(root, dirname(path));
  const anchor = typeof root === "string" ? null : root;
  let parts;
  let name;
  if (!checkLast) {
    parts = relative(realRoot, full).split(sep).filter(Boolean);
    name = contains(rootPath(root), path) && relative(rootPath(root), path) !== "" ? basename(path) : undefined;
  } else if (file) {
    parts = rel.split(sep).filter(Boolean);
    name = parts.pop();
    const { resolved } = resolveConfined(anchor ?? realRoot, join(realRoot, ...parts));
    parts = relative(realRoot, resolved).split(sep).filter(Boolean);
  } else {
    parts = relative(realRoot, full).split(sep).filter(Boolean);
    name = parts.pop();
  }
  testHooks.validated?.(join(realRoot, ...parts, name ?? ""));
  return { realRoot, parts, name, anchor };
}

function regularOnly(fd, target) {
  if (fstatSync(fd).isFile()) return;
  throw Object.assign(new Error(`Refusing to write ${target}: not a regular file`), { code: "not_regular" });
}

// Opens `path` under `root` for a harness write. Its parent directories must exist.
export function openConfined(root, path, flags, mode = 0o666) {
  const { realRoot, parts, name, anchor } = locate(root, path, { file: true });
  if (!name) throw new Error(`Refusing to write ${path}: it is the root directory`);
  return inDirectory(realRoot, parts, { create: false, anchor }, (child, dirPath) => {
    const fd = openSync(child(name), flags | SAFE_FLAGS, mode);
    try {
      regularOnly(fd, join(dirPath, name));
    } catch (err) {
      closeSync(fd);
      throw err;
    }
    return fd;
  });
}

// Removes the file `path` under `root` if it exists; a symlink there is removed, never followed.
export function safeUnlink(root, path) {
  // Read as the check reads it: `a/b/..` is `a`, never an entry named "..".
  path = normalize(path);
  if (!contains(rootPath(root), path)) throw outside(`${path} is outside ${rootPath(root)}`);
  const { realRoot, parts, name, anchor } = locate(root, path, { file: true, checkLast: false });
  if (!name) return;
  try {
    inDirectory(realRoot, parts, { create: false, anchor }, (child) => unlinkSync(child(name)));
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
}

// Every file the harness writes goes through these, so a symlink planted under `root` after a run
// started cannot redirect a write outside it. `exclusive` fails with EEXIST instead of replacing.
// Truncation waits until the open file is known to be the right regular file.
export function safeWriteFile(root, path, data, { exclusive = false } = {}) {
  const fd = openConfined(root, path, WRITE | (exclusive ? constants.O_EXCL : 0));
  try {
    ftruncateSync(fd, 0);
    writeFileSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

// Appends `data`. With `terminate`, a partial last line (a write cut short) is ended first, so it
// stays one invalid line instead of swallowing the appended one. One descriptor does both.
export function safeAppendFile(root, path, data, { terminate = false } = {}) {
  const fd = openConfined(root, path, (terminate ? constants.O_RDWR : constants.O_WRONLY) | constants.O_CREAT | constants.O_APPEND);
  try {
    let prefix = "";
    if (terminate) {
      const { size } = fstatSync(fd);
      const last = Buffer.alloc(1);
      if (size > 0 && readSync(fd, last, 0, 1, size - 1) === 1 && last[0] !== 0x0a) prefix = "\n";
    }
    writeFileSync(fd, prefix ? `${prefix}${data}` : data);
  } finally {
    closeSync(fd);
  }
}

export async function safeWriteFileAsync(root, path, data, { exclusive = false, signal } = {}) {
  const fd = openConfined(root, path, WRITE | (exclusive ? constants.O_EXCL : 0));
  try {
    ftruncateSync(fd, 0);
    await writeFd(fd, data, { signal });
  } finally {
    closeSync(fd);
  }
}

// Creates `dir` and any missing parents under `root`, each inside the directory held above it.
export function safeMkdir(root, dir) {
  const { realRoot, parts, name, anchor } = locate(root, dir, { file: false });
  inDirectory(realRoot, parts, { create: true, anchor }, (child) => {
    if (!name) return;
    try {
      mkdirSync(child(name));
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
    closeSync(openSync(child(name), DIR_FLAGS));
  });
  return confinedPath(root, dir);
}
