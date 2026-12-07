import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import test from "node:test";
import { DETACHED, terminateGroup, trackGroup } from "../src/core/process-group.js";

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

const kill = (pid) => {
  try {
    process.kill(pid, "SIGKILL");
  } catch {}
};

async function gone(pid, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (alive(pid)) {
    if (Date.now() > deadline) return false;
    await new Promise((r) => setTimeout(r, 20));
  }
  return true;
}

test("terminateGroup kills children that ignore SIGTERM after the leader exits", { skip: !DETACHED && "process groups need POSIX" }, async (t) => {
  // The leader exits on SIGTERM; its child ignores SIGTERM and prints its pid.
  const childCode = "process.on('SIGTERM', () => {}); console.log(process.pid); setInterval(() => {}, 1000);";
  const leaderCode = `const c = require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(childCode)}], { stdio: ['ignore', 'inherit', 'ignore'] }); setInterval(() => {}, 1000);`;
  const leader = spawn(process.execPath, ["-e", leaderCode], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => leader.exitCode === null && leader.signalCode === null && kill(leader.pid));
  trackGroup(leader);
  const childPid = Number(await new Promise((resolve) => leader.stdout.once("data", (d) => resolve(String(d).trim()))));
  t.after(() => kill(childPid));
  terminateGroup(leader, { graceMs: 200 });
  await new Promise((r) => leader.once("exit", r));
  assert.equal(alive(childPid), true, "child survives SIGTERM");
  assert.equal(await gone(childPid, 5000), true, "child is SIGKILLed with the group");
});

// A host process that tracks a detached group and prints its pid. `handler` gives it its own
// handler for `sig`, registered with `method` before or after the first trackGroup installs the
// fallback; the handler shuts down asynchronously, as Pi does. `removed` registers a temporary
// handler and removes it again, which leaves the host without one.
function host(sig, { handler } = {}) {
  const module = JSON.stringify(new URL("../src/core/process-group.js", import.meta.url).href);
  const own = handler?.removed
    ? `{ const temporary = () => {}; process.on(${JSON.stringify(sig)}, temporary); process.off(${JSON.stringify(sig)}, temporary); }`
    : handler
      ? `process.${handler.method}(${JSON.stringify(sig)}, () => { console.log("host-handled"); setTimeout(() => process.exit(0), 300); });`
      : "";
  const code = `
    ${handler?.before ? own : ""}
    import(${module}).then(({ trackGroup }) => {
      const child = require("child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore" });
      trackGroup(child);
      ${handler && !handler.before ? own : ""}
      console.log(child.pid);
    });
    setInterval(() => {}, 1000);`;
  return spawn(process.execPath, ["-e", code], { stdio: ["ignore", "pipe", "ignore"] });
}

for (const sig of ["SIGTERM", "SIGHUP"]) {
  test(`a host without its own ${sig} handler still kills tracked groups and dies of ${sig}`, { skip: !DETACHED && "process groups need POSIX" }, async (t) => {
    const proc = host(sig);
    t.after(() => kill(proc.pid));
    const groupPid = Number(await new Promise((resolve) => proc.stdout.once("data", (d) => resolve(String(d).trim()))));
    t.after(() => kill(groupPid));
    const exited = new Promise((resolve) => proc.once("exit", (code, signal) => resolve({ code, signal })));
    proc.kill(sig);
    assert.deepEqual(await exited, { code: null, signal: sig });
    assert.equal(await gone(groupPid, 5000), true);
  });

  for (const before of [true, false]) {
    test(`a host that removed its temporary ${sig} handler (${before ? "before" : "after"} the fallback) still gets the default action`, { skip: !DETACHED && "process groups need POSIX" }, async (t) => {
      const proc = host(sig, { handler: { removed: true, before } });
      t.after(() => kill(proc.pid));
      let out = "";
      proc.stdout.on("data", (d) => (out += d));
      await until(() => /^\d+\n/.test(out));
      const groupPid = Number(out.split("\n")[0]);
      t.after(() => kill(groupPid));
      const exited = new Promise((resolve) => proc.once("exit", (code, signal) => resolve({ code, signal })));
      proc.kill(sig);
      assert.deepEqual(await Promise.race([exited, new Promise((r) => setTimeout(r, 3000, "still running"))]), { code: null, signal: sig });
      assert.equal(await gone(groupPid, 5000), true);
    });
  }

  // A once listener removes itself before it runs, so at that point the fallback may be the only
  // listener left; it must still stand aside.
  for (const method of ["on", "once", "prependListener", "prependOnceListener"]) {
    for (const before of [true, false]) {
      test(`a host with its own ${sig} handler (process.${method}, ${before ? "before" : "after"} the fallback) keeps control of shutdown`, { skip: !DETACHED && "process groups need POSIX" }, async (t) => {
        const proc = host(sig, { handler: { method, before } });
        t.after(() => kill(proc.pid));
        let out = "";
        proc.stdout.on("data", (d) => (out += d));
        await until(() => /^\d+\n/.test(out));
        const groupPid = Number(out.split("\n")[0]);
        t.after(() => kill(groupPid));
        assert.equal(alive(groupPid), true);
        const exited = new Promise((resolve) => proc.once("exit", (code, signal) => resolve({ code, signal })));
        proc.kill(sig);
        assert.deepEqual(await exited, { code: 0, signal: null });
        assert.match(out, /host-handled/);
        // Its exit still runs the exit hook.
        assert.equal(await gone(groupPid, 5000), true);
      });
    }
  }
}

async function until(predicate) {
  const deadline = Date.now() + 5000;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 10));
  }
}
