// Shared by the real-Pi drivers: which Pi binary to run, and a Pi process in RPC mode.
import { spawn } from "node:child_process";
import { accessSync, constants, createWriteStream, existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import readline from "node:readline";
import { finished } from "node:stream/promises";

const STOP_GRACE_MS = 15_000; // after closing stdin, before SIGTERM
const KILL_GRACE_MS = 5_000; // after SIGTERM, before SIGKILL
const DRAIN_MS = 5_000; // how long after an exit to keep reading stdout before waits fail

function executable(file) {
  try {
    accessSync(file, constants.X_OK);
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

// The managed install's binary, when ~/.pi/agent/install/current-version names an installed release.
function managedPi(home) {
  const base = join(home, ".pi", "agent", "install");
  let version;
  try {
    version = readFileSync(join(base, "current-version"), "utf8").trim();
  } catch {
    return undefined;
  }
  const bin = version && join(base, "releases", version, "node_modules", ".bin", "pi");
  return bin && executable(bin) ? bin : undefined;
}

// npm scripts put node_modules/.bin first on PATH, where a package's own dev copy of Pi would
// shadow the installed Pi these drivers exist to check.
function piOnPath(path, cwd) {
  for (const dir of path.split(delimiter)) {
    if (!dir || /[\\/]node_modules[\\/]\.bin[\\/]?$/.test(dir)) continue;
    const bin = resolve(cwd, dir, "pi");
    if (executable(bin)) return bin;
  }
  return undefined;
}

// `--pi` when given, else a valid managed install, else `pi` on PATH outside node_modules/.bin.
// Always an absolute path: Pi is spawned in a fixture project, where a path relative to the
// driver's working directory (in --pi or a PATH entry) would name another file.
export function resolvePiBin(explicit, { cwd = process.cwd(), path = process.env.PATH ?? "", home = homedir() } = {}) {
  if (explicit) {
    const bin = resolve(cwd, explicit);
    if (!existsSync(bin)) throw new Error(`--pi ${explicit} does not exist (${bin})`);
    return bin;
  }
  const bin = managedPi(home) ?? piOnPath(path, cwd);
  if (!bin) throw new Error("No Pi binary found: pass --pi PI_BIN, install Pi with its managed installer, or put pi on PATH");
  return bin;
}

// `--name value` pairs from argv.
export function parseDriverArgs(argv = process.argv.slice(2)) {
  return Object.fromEntries(argv.reduce((pairs, arg, i, all) => (arg.startsWith("--") ? [...pairs, [arg.slice(2), all[i + 1]]] : pairs), []));
}

// A Pi process in RPC mode whose stdout events are logged to `<out>/events-<label>.jsonl`.
// `createLogStream` opens each log file as a Writable; tests replace it to control flushing.
export class PiRpc {
  constructor(label, { bin, args, cwd, env, out, createLogStream = (file) => createWriteStream(file) }) {
    this.label = label;
    this.events = [];
    this.waiters = [];
    this.ids = 0;
    const log = createLogStream(join(out, `events-${label}.jsonl`));
    this.child = spawn(bin, args, { cwd, env, stdio: ["pipe", "pipe", "pipe"] });
    // A bad binary fails with an "error" event (ENOENT, EACCES) and no "exit".
    this.exited = new Promise((resolve, reject) => {
      this.child.once("exit", (code, signal) => resolve({ code, signal }));
      this.child.once("error", reject);
    });
    this.child.stdin.on("error", () => {});
    const stderrLog = createLogStream(join(out, `stderr-${label}.log`));
    this.child.stderr.pipe(stderrLog);
    const lines = readline.createInterface({ input: this.child.stdout });
    // Both pipes are read to the end: stdout through the line reader, stderr into its log.
    const drained = Promise.all([
      new Promise((resolve) => lines.once("close", resolve)),
      new Promise((resolve) => this.child.stderr.once("close", resolve)),
    ]);
    // Something Pi started can inherit stdout or stderr and outlive Pi. Once Pi is gone, the
    // driver's ends of the pipes are closed so they cannot keep the driver process alive.
    // WARN: synchronous on purpose; waiting here for the logs to flush would hold waiters past DRAIN_MS.
    const closePipes = () => {
      lines.close();
      this.child.stdout?.destroy();
      this.child.stderr?.unpipe(stderrLog);
      this.child.stderr?.destroy();
      log.end();
      stderrLog.end();
    };
    // Unblocks waiters once the process is gone. A spawn error does so at once. An exit can arrive
    // before the last output (such as the response a wait is for) is read, so it waits until stdout
    // and stderr are drained, or DRAIN_MS if something Pi started still holds either open.
    this.gone = this.exited
      .then(
        async ({ code, signal }) => {
          let timer;
          await Promise.race([drained, new Promise((resolve) => (timer = setTimeout(resolve, DRAIN_MS)))]);
          clearTimeout(timer);
          return new Error(`${label}: Pi exited (code ${code}, signal ${signal})`);
        },
        (err) => new Error(`${label}: Pi could not start: ${err.message}`)
      )
      .finally(closePipes);
    // Only stop() waits for this: it is bounded by the disk, not by DRAIN_MS.
    this.flushed = this.gone.then(() => Promise.all([log, stderrLog].map((stream) => finished(stream).catch(() => {}))));
    lines.on("line", (line) => {
      let event;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      log.write(`${line}\n`);
      this.events.push(event);
      for (const w of [...this.waiters]) w();
    });
  }

  // Resolves to { event, index } for the first event from index `from` on that satisfies `pred`;
  // rejects on timeout or when Pi is gone first.
  waitFor(pred, { from = 0, timeoutMs = 60_000, label = "event" } = {}) {
    return new Promise((resolvePromise, reject) => {
      let settled = false;
      const timer = setTimeout(() => done(new Error(`${this.label}: timed out waiting for ${label}`)), timeoutMs);
      const waiter = () => {
        for (let i = from; i < this.events.length; i++) if (pred(this.events[i], i)) return done(null, { event: this.events[i], index: i });
      };
      const done = (err, hit) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.waiters = this.waiters.filter((w) => w !== waiter);
        if (err) reject(err);
        else resolvePromise(hit);
      };
      this.gone.then((err) => {
        waiter();
        done(new Error(`${err.message} while waiting for ${label}`));
      });
      this.waiters.push(waiter);
      waiter();
    });
  }

  async request(command) {
    const id = `${this.label}-${++this.ids}`;
    const from = this.events.length;
    this.child.stdin.write(`${JSON.stringify({ id, ...command })}\n`);
    const { event } = await this.waitFor((e) => e.type === "response" && e.id === id, { from, label: `${command.type} response` });
    if (!event.success) throw new Error(`${command.type} failed: ${JSON.stringify(event)}`);
    return event;
  }

  // Waits until Pi is idle: no streaming run, checked again after each settle. The event index is
  // read before get_state, so an agent_settled arriving with its response is not missed.
  async idle() {
    for (let i = 0; i < 50; i++) {
      const from = this.events.length;
      const state = await this.request({ type: "get_state" });
      if (!state.data?.isStreaming) return;
      await this.waitFor((e) => e.type === "agent_settled", { from, timeoutMs: 60_000, label: "agent_settled" }).catch(() => {});
    }
    throw new Error(`${this.label}: never became idle`);
  }

  // Closes stdin, then SIGTERM after `termAfterMs` and SIGKILL `killAfterMs` later. Returns once
  // Pi has exited, its output is read and its pipes are closed (at most DRAIN_MS after the exit),
  // and its logs are written. Writing the logs has no time limit: a stalled disk stalls stop().
  async stop({ termAfterMs = STOP_GRACE_MS, killAfterMs = KILL_GRACE_MS } = {}) {
    this.child.stdin.end();
    const term = setTimeout(() => this.child.kill("SIGTERM"), termAfterMs);
    const kill = setTimeout(() => this.child.kill("SIGKILL"), termAfterMs + killAfterMs);
    try {
      await this.exited;
    } catch {
      // It never started; nothing to stop.
    } finally {
      clearTimeout(term);
      clearTimeout(kill);
    }
    await this.gone;
    await this.flushed;
  }
}
