import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, join } from "node:path";
import { Writable } from "node:stream";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { PiRpc, resolvePiBin } from "./real-pi/pi-rpc.mjs";

const tempDir = (prefix) => realpathSync(mkdtempSync(join(tmpdir(), prefix)));

// A stand-in for `pi --mode rpc` that answers get_state. FAKE_PI_MODE:
// - exit: exits with code 3 at once
// - settled-first: the first get_state is answered "streaming", in one chunk after agent_settled
// - ignore-term: ignores SIGTERM and the end of stdin
// - respond-exit: exits at once on the first get_state, whose response is still on its way
// - orphan-pipes: starts a helper that holds stdout and stderr open for 60 s (its pid goes to
//   FAKE_PI_PIDFILE), then exits
// - late-stderr: starts a helper that shares only stderr and writes to it 300 ms later, then exits
const FAKE_PI = `#!${process.execPath}
const mode = process.env.FAKE_PI_MODE;
if (mode === "exit") process.exit(3);
if (mode === "late-stderr") {
  const write = "setTimeout(() => process.stderr.write(" + JSON.stringify("late stderr\\n") + "), 300)";
  require("child_process").spawn(process.execPath, ["-e", write], { stdio: ["ignore", "ignore", "inherit"] });
  process.exit(0);
}
if (mode === "orphan-pipes") {
  const helper = require("child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: ["ignore", "inherit", "inherit"] });
  require("fs").writeFileSync(process.env.FAKE_PI_PIDFILE, String(helper.pid));
  process.exit(0);
}
if (mode === "respond-exit") {
  // A helper that shares stdout writes the response 200 ms after this process has exited, so the
  // exit always arrives before the response is read.
  require("readline").createInterface({ input: process.stdin }).once("line", (line) => {
    const response = JSON.stringify({ type: "response", id: JSON.parse(line).id, success: true, data: { last: true } }) + "\\n";
    const write = "setTimeout(() => process.stdout.write(" + JSON.stringify(response) + "), 200)";
    require("child_process").spawn(process.execPath, ["-e", write], { stdio: ["ignore", "inherit", "ignore"] });
    process.exit(0);
  });
  return;
}
if (mode === "ignore-term") {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
}
let gets = 0;
require("readline").createInterface({ input: process.stdin }).on("line", (line) => {
  const command = JSON.parse(line);
  if (command.type !== "get_state") return;
  gets++;
  const streaming = mode === "settled-first" && gets === 1;
  const response = JSON.stringify({ type: "response", id: command.id, success: true, data: { isStreaming: streaming } });
  process.stdout.write(streaming ? JSON.stringify({ type: "agent_settled" }) + "\\n" + response + "\\n" : response + "\\n");
});
`;

function fakePi(dir, name = "pi", { mode = 0o755 } = {}) {
  mkdirSync(dir, { recursive: true });
  const file = join(dir, name);
  writeFileSync(file, FAKE_PI);
  chmodSync(file, mode);
  return file;
}

// WARN: an empty or partly written pid file would give process.kill 0 (the whole process group)
// or NaN, so only a positive integer is signalled.
function killHelper(pidFile) {
  let raw;
  try {
    raw = readFileSync(pidFile, "utf8").trim();
  } catch {
    return; // Never started.
  }
  if (!/^[1-9]\d*$/.test(raw)) return;
  try {
    process.kill(Number(raw), "SIGKILL");
  } catch {
    // Already gone.
  }
}

function rpc(bin, { fakeMode, cwd = tempDir("pi-rpc-project-") } = {}) {
  return new PiRpc("t", { bin, args: ["--mode", "rpc"], cwd, env: { ...process.env, FAKE_PI_MODE: fakeMode ?? "" }, out: tempDir("pi-rpc-out-") });
}

test("resolvePiBin returns absolute paths for a relative --pi and a relative PATH entry", () => {
  const base = tempDir("pi-rpc-resolve-");
  const bin = fakePi(join(base, "bin"));
  const home = tempDir("pi-rpc-home-");
  assert.equal(resolvePiBin("./bin/pi", { cwd: base, home }), bin);
  assert.equal(resolvePiBin("bin/pi", { cwd: base, home }), bin);
  assert.equal(resolvePiBin(bin, { cwd: "/", home }), bin);
  assert.throws(() => resolvePiBin("./missing/pi", { cwd: base, home }), /does not exist/);
  assert.equal(resolvePiBin(undefined, { cwd: base, path: ["", "bin"].join(delimiter), home }), bin);
});

test("resolvePiBin prefers a valid managed install, skips node_modules/.bin, and says when nothing is found", () => {
  const base = tempDir("pi-rpc-resolve-");
  const onPath = fakePi(join(base, "bin"));
  const shadow = fakePi(join(base, "node_modules", ".bin"));
  const home = tempDir("pi-rpc-home-");
  const path = [join(base, "node_modules", ".bin"), join(base, "bin")].join(delimiter);
  assert.equal(resolvePiBin(undefined, { path, home }), onPath);
  assert.notEqual(resolvePiBin(undefined, { path, home }), shadow);
  // A current-version that names no installed release falls back to PATH.
  const install = join(home, ".pi", "agent", "install");
  mkdirSync(install, { recursive: true });
  writeFileSync(join(install, "current-version"), "9.9.9\n");
  assert.equal(resolvePiBin(undefined, { path, home }), onPath);
  const managed = fakePi(join(install, "releases", "9.9.9", "node_modules", ".bin"));
  assert.equal(resolvePiBin(undefined, { path, home }), managed);
  assert.throws(() => resolvePiBin(undefined, { path: "", home: tempDir("pi-rpc-home-") }), /No Pi binary found/);
});

test("a relative --pi still starts Pi when Pi runs in another directory", { timeout: 10_000 }, async () => {
  const base = tempDir("pi-rpc-resolve-");
  fakePi(join(base, "bin"));
  const pi = rpc(resolvePiBin("./bin/pi", { cwd: base, home: tempDir("pi-rpc-home-") }));
  try {
    assert.equal((await pi.request({ type: "get_state" })).success, true);
  } finally {
    await pi.stop();
  }
});

test("a Pi that cannot be spawned fails the request instead of crashing the driver", { timeout: 10_000 }, async () => {
  const bin = fakePi(tempDir("pi-rpc-bad-"), "pi", { mode: 0o644 });
  const pi = rpc(bin);
  await assert.rejects(pi.request({ type: "get_state" }), /could not start: spawn .* EACCES while waiting for get_state response/);
  await pi.stop();
});

test("a Pi that exits fails a pending wait at once", { timeout: 10_000 }, async () => {
  const pi = rpc(fakePi(tempDir("pi-rpc-exit-")), { fakeMode: "exit" });
  await assert.rejects(pi.request({ type: "get_state" }), /Pi exited \(code 3, signal null\)/);
  await pi.stop();
});

test("a response Pi sends right before it exits is still read", { timeout: 10_000 }, async () => {
  const pi = rpc(fakePi(tempDir("pi-rpc-last-")), { fakeMode: "respond-exit" });
  const response = await pi.request({ type: "get_state" });
  assert.deepEqual(response.data, { last: true });
  assert.deepEqual(await pi.exited, { code: 0, signal: null });
  // A wait after the exit still fails, once the output is read.
  await assert.rejects(pi.request({ type: "get_state" }), /Pi exited \(code 0, signal null\)/);
});

test("stop escalates to SIGKILL when Pi ignores SIGTERM", { timeout: 10_000 }, async (t) => {
  const pi = rpc(fakePi(tempDir("pi-rpc-term-")), { fakeMode: "ignore-term" });
  t.after(() => pi.child.kill("SIGKILL"));
  assert.equal((await pi.request({ type: "get_state" })).success, true);
  await pi.stop({ termAfterMs: 50, killAfterMs: 300 });
  assert.deepEqual(await pi.exited, { code: null, signal: "SIGKILL" });
});

test("idle sees an agent_settled that arrives with the get_state response", { timeout: 10_000 }, async () => {
  const pi = rpc(fakePi(tempDir("pi-rpc-idle-")), { fakeMode: "settled-first" });
  try {
    const started = Date.now();
    await pi.idle();
    assert.ok(Date.now() - started < 5000, "idle did not wait for a later agent_settled");
    assert.equal(pi.events.filter((e) => e.type === "response").length, 2);
  } finally {
    await pi.stop();
  }
});

test("a driver exits after stop even when something Pi started still holds its pipes", { timeout: 30_000 }, async (t) => {
  const bin = fakePi(tempDir("pi-rpc-orphan-"));
  const pidFile = join(tempDir("pi-rpc-pid-"), "helper.pid");
  const driver = `
    import { PiRpc } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, "real-pi", "pi-rpc.mjs")).href)};
    const pi = new PiRpc("t", { bin: ${JSON.stringify(bin)}, args: [], cwd: ${JSON.stringify(tempDir("pi-rpc-project-"))}, env: process.env, out: ${JSON.stringify(tempDir("pi-rpc-out-"))} });
    await pi.stop();
  `;
  const started = Date.now();
  const child = spawn(process.execPath, ["--input-type=module", "-e", driver], {
    env: { ...process.env, FAKE_PI_MODE: "orphan-pipes", FAKE_PI_PIDFILE: pidFile },
    stdio: "ignore",
  });
  t.after(() => {
    child.kill("SIGKILL");
    killHelper(pidFile);
  });
  let timer;
  const code = await Promise.race([
    new Promise((resolve) => child.once("exit", resolve)),
    new Promise((resolve) => (timer = setTimeout(() => resolve("still running"), 15_000))),
  ]);
  clearTimeout(timer);
  assert.equal(code, 0);
  assert.ok(existsSync(pidFile), "the helper was never started");
  // stop() waits at most DRAIN_MS (5 s) for the held pipes; the helper holds them for 60 s.
  assert.ok(Date.now() - started < 12_000, `driver took ${Date.now() - started} ms to exit`);
});

test("stderr written after stdout closes still reaches the stderr log", { timeout: 10_000 }, async () => {
  const out = tempDir("pi-rpc-out-");
  const bin = fakePi(tempDir("pi-rpc-stderr-"));
  const pi = new PiRpc("t", { bin, args: [], cwd: tempDir("pi-rpc-project-"), env: { ...process.env, FAKE_PI_MODE: "late-stderr" }, out });
  await pi.stop();
  assert.equal(readFileSync(join(out, "stderr-t.log"), "utf8"), "late stderr\n");
});

// In-memory logs that cannot finish flushing until `release` is called, so stop() stalls the way
// it would on a stalled disk. Nothing here holds the event loop or the libuv threadpool, and
// t.after releases them however the test ends.
function stalledLogs(t) {
  let release;
  const released = new Promise((resolve) => (release = resolve));
  const logs = new Map();
  const createLogStream = (file) => {
    const chunks = [];
    const stream = new Writable({
      write(chunk, _encoding, cb) {
        chunks.push(chunk);
        cb();
      },
      final(cb) {
        released.then(() => cb());
      },
    });
    logs.set(basename(file), () => Buffer.concat(chunks).toString("utf8"));
    return stream;
  };
  t.after(release);
  return { createLogStream, release, text: (name) => logs.get(name)() };
}

const SETTLED = Symbol("settled");
function settledWithin(promise, ms) {
  let timer;
  return Promise.race([promise.then(() => SETTLED, () => SETTLED), new Promise((resolve) => (timer = setTimeout(resolve, ms)))]).finally(() => clearTimeout(timer));
}

// Fails once `ms` pass instead of leaving the wait to the test timeout.
function within(promise, ms, what) {
  let timer;
  const deadline = new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms)));
  return Promise.race([promise, deadline]).finally(() => clearTimeout(timer));
}

function stalledPi(t, { bin, createLogStream, env = {} }) {
  const pi = new PiRpc("t", { bin, args: [], cwd: tempDir("pi-rpc-project-"), env: { ...process.env, ...env }, out: tempDir("pi-rpc-out-"), createLogStream });
  t.after(() => pi.child.kill("SIGKILL"));
  return pi;
}

const skip = process.platform === "win32";

test("waits fail promptly on a spawn error even while the logs cannot be written", { timeout: 15_000, skip }, async (t) => {
  const { createLogStream, release } = stalledLogs(t);
  const pi = stalledPi(t, { bin: fakePi(tempDir("pi-rpc-bad-"), "pi", { mode: 0o644 }), createLogStream });
  await within(assert.rejects(pi.request({ type: "get_state" }), /could not start/), 1000, "failing the wait");
  const stopped = pi.stop();
  assert.notEqual(await settledWithin(stopped, 200), SETTLED, "stop() returned before the logs were written");
  release();
  await within(stopped, 1000, "stop() after the logs were released");
});

test("waits fail after a normal drain while stop() still waits for the late stderr to be written", { timeout: 15_000, skip }, async (t) => {
  const { createLogStream, release, text } = stalledLogs(t);
  const pi = stalledPi(t, { bin: fakePi(tempDir("pi-rpc-stderr-")), createLogStream, env: { FAKE_PI_MODE: "late-stderr" } });
  // The helper holds stderr for 300 ms; DRAIN_MS is 5 s.
  await within(assert.rejects(pi.request({ type: "get_state" }), /Pi exited \(code 0, signal null\)/), 3000, "failing the wait");
  const stopped = pi.stop();
  assert.notEqual(await settledWithin(stopped, 200), SETTLED, "stop() returned before the logs were written");
  release();
  await within(stopped, 1000, "stop() after the logs were released");
  assert.equal(text("stderr-t.log"), "late stderr\n");
});

test("waits fail at DRAIN_MS when something Pi started holds its pipes and the logs cannot be written", { timeout: 20_000, skip }, async (t) => {
  const { createLogStream, release } = stalledLogs(t);
  const pidFile = join(tempDir("pi-rpc-pid-"), "helper.pid");
  t.after(() => killHelper(pidFile));
  const pi = stalledPi(t, { bin: fakePi(tempDir("pi-rpc-orphan-")), createLogStream, env: { FAKE_PI_MODE: "orphan-pipes", FAKE_PI_PIDFILE: pidFile } });
  const started = Date.now();
  // The helper holds stdout and stderr for 60 s, so only the DRAIN_MS (5 s) timeout ends the wait.
  await within(assert.rejects(pi.request({ type: "get_state" }), /Pi exited \(code 0, signal null\)/), 8000, "failing the wait");
  const elapsed = Date.now() - started;
  assert.ok(existsSync(pidFile), "the helper was never started");
  assert.ok(elapsed >= 4500, `the wait failed after ${elapsed} ms, before DRAIN_MS`);
  const stopped = pi.stop();
  assert.notEqual(await settledWithin(stopped, 200), SETTLED, "stop() returned before the logs were written");
  release();
  await within(stopped, 1000, "stop() after the logs were released");
});
