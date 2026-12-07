// Agents and checks run in their own process group (spawned detached), so one signal reaches
// everything they started. A group is signalled even after its leader exits: children that
// outlive the leader would otherwise be orphaned and outlive Pi.
// The registry is per process, not per module instance: each extension load evaluates this
// module again (see index.js), and one exit hook must cover the groups of every load.
const registry = (globalThis[Symbol.for("pi-acp-harness.process-groups")] ??= { groups: new Set(), hooked: false });
const { groups } = registry;
const POLL_MS = 25;
const REAP_MS = 1000; // how long to wait for a SIGKILLed group to disappear

export const DETACHED = process.platform !== "win32";

function killAll() {
  for (const pid of groups) signal(pid, "SIGKILL");
}

function hook() {
  if (registry.hooked) return;
  registry.hooked = true;
  process.once("exit", killAll);
  // A host with its own SIGTERM/SIGHUP handler (Pi has one) shuts down through it and the exit
  // hook, so this fallback stands aside. Without one, the default action would end the process
  // with no "exit" event and orphan the groups: kill them, then re-raise for the default action.
  // WARN: a `once` listener (or one that removes itself) is gone by the time this one runs if it ran
  // first, so the listener count alone would miss it. A removal is therefore remembered until the
  // microtasks after it: a signal is dispatched in a task of its own, so a removal still
  // remembered here happened during this dispatch, by a host handler that is shutting down. A host
  // that removed its last handler earlier gets the fallback again.
  for (const sig of ["SIGTERM", "SIGHUP"]) {
    let removedNow = false;
    const onSignal = () => {
      if (removedNow || process.listenerCount(sig) > 1) return;
      process.removeListener(sig, onSignal);
      killAll();
      process.kill(process.pid, sig);
    };
    process.on("removeListener", (event, listener) => {
      if (event !== sig || listener === onSignal) return;
      removedNow = true;
      queueMicrotask(() => {
        removedNow = false;
      });
    });
    process.on(sig, onSignal);
  }
}

function signal(pid, sig) {
  try {
    process.kill(-pid, sig);
    return true;
  } catch {
    return false; // ESRCH: the group is gone
  }
}

export function trackGroup(child) {
  if (!DETACHED || !child.pid) return;
  groups.add(child.pid);
  hook();
}

function exists(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

// SIGTERM now, SIGKILL after `graceMs`. Resolves once the group is gone, or `REAP_MS` after
// SIGKILL. The group stays tracked until then. The timers keep Pi alive only with `wait`:
// fire-and-forget callers rely on the exit hook to kill groups that are still tracked.
export function terminateGroup(child, { graceMs = 2000, wait = false } = {}) {
  if (!DETACHED || !child.pid) {
    try {
      child.kill("SIGTERM");
    } catch {}
    return Promise.resolve();
  }
  const pid = child.pid;
  if (!signal(pid, "SIGTERM")) {
    groups.delete(pid);
    return Promise.resolve();
  }
  const started = Date.now();
  let killed = false;
  return new Promise((resolve) => {
    const poll = () => {
      const elapsed = Date.now() - started;
      if (!killed && elapsed >= graceMs) {
        signal(pid, "SIGKILL");
        killed = true;
      }
      if (!exists(pid) || elapsed >= graceMs + REAP_MS) {
        groups.delete(pid);
        resolve();
        return;
      }
      const timer = setTimeout(poll, killed ? POLL_MS : Math.max(1, Math.min(POLL_MS, graceMs - elapsed)));
      if (!wait) timer.unref();
    };
    poll();
  });
}

export function killGroup(child) {
  if (!DETACHED || !child.pid) {
    try {
      child.kill("SIGKILL");
    } catch {}
    return;
  }
  signal(child.pid, "SIGKILL");
  groups.delete(child.pid);
}
