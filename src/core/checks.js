import { spawn } from "node:child_process";
import { mutatedPaths, snapshotAsync } from "./change-tracker.js";
import { DETACHED, terminateGroup, trackGroup } from "./process-group.js";

export const DEFAULT_CHECK_TIMEOUT_MS = 10 * 60 * 1000;
const OUTPUT_TAIL = 8 * 1024;
const MAX_TIMER_MS = 2 ** 31 - 1; // larger setTimeout delays fire after 1ms
const DRAIN_MS = 1000; // how long to keep reading output after the check's group is gone

// Normalizes and deep-freezes the check list once per run, so later edits cannot change the gate.
export function freezeChecks(checks = []) {
  if (!Array.isArray(checks)) throw new Error("checks must be an array");
  return Object.freeze(
    checks.map((check, index) => {
      const spec = typeof check === "string" ? { command: check } : check;
      if (!spec || typeof spec.command !== "string" || spec.command.trim() === "") {
        throw new Error(`checks[${index}] needs a non-empty command`);
      }
      const timeoutMs = spec.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS;
      if (!Number.isFinite(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMER_MS) {
        throw new Error(`checks[${index}].timeoutMs must be between 1 and ${MAX_TIMER_MS}`);
      }
      return Object.freeze({ name: spec.name ?? spec.command, command: spec.command, timeoutMs });
    })
  );
}

// `signal` aborts the check (run cancelled); it then fails with `cancelled: true`.
export function runCheck(check, { cwd, env = process.env, signal } = {}) {
  return new Promise((resolve) => {
    const started = Date.now();
    let tail = "";
    let timedOut = false;
    let cancelled = false;
    const append = (data) => {
      tail = (tail + data.toString()).slice(-OUTPUT_TAIL);
    };
    const child = spawn(check.command, { cwd, env, shell: true, stdio: ["ignore", "pipe", "pipe"], detached: DETACHED });
    trackGroup(child);
    child.stdout.on("data", append);
    child.stderr.on("data", append);
    const timer = setTimeout(() => {
      timedOut = true;
      terminateGroup(child);
    }, check.timeoutMs);
    const onAbort = () => {
      cancelled = true;
      terminateGroup(child);
    };
    if (signal?.aborted) onAbort();
    else signal?.addEventListener("abort", onAbort, { once: true });
    const closed = new Promise((r) => child.once("close", r));
    let finished = false;
    const finish = async (exitCode, exitSignal, error) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      const durationMs = Date.now() - started;
      // Reap anything the check left running in its group before the caller snapshots the tree:
      // a child that ignores SIGTERM could otherwise still write files after the gate passed.
      await terminateGroup(child, { graceMs: 500, wait: true });
      // Read the output left in the pipes. A process that left the group can hold them open,
      // so the wait is bounded.
      let drain;
      await Promise.race([closed, new Promise((r) => (drain = setTimeout(r, DRAIN_MS)))]);
      clearTimeout(drain);
      child.stdout.destroy();
      child.stderr.destroy();
      resolve({
        name: check.name,
        command: check.command,
        exitCode,
        signal: exitSignal,
        timedOut,
        cancelled,
        passed: !timedOut && !cancelled && !error && exitCode === 0,
        durationMs,
        outputTail: error ? `${tail}${error.message}` : tail,
      });
    };
    // The leader's exit ends the check. Waiting for "close" instead would wait on any descendant
    // that inherited stdout or stderr, up to the timeout.
    child.once("error", (err) => finish(null, null, err));
    child.once("exit", (code, signal) => finish(code, signal));
  });
}

// Runs every check in order. Reports files the checks themselves changed.
export async function runChecks(checks, { cwd, env, signal, snapshotTimeoutMs } = {}) {
  const before = await snapshotAsync(cwd, { signal, timeoutMs: snapshotTimeoutMs });
  const results = [];
  for (const check of checks) {
    if (signal?.aborted) break;
    results.push(await runCheck(check, { cwd, env, signal }));
  }
  const mutatedFiles = signal?.aborted ? [] : mutatedPaths(before, await snapshotAsync(cwd, { previous: before, signal, timeoutMs: snapshotTimeoutMs }));
  return { passed: !signal?.aborted && results.every((r) => r.passed), results, mutatedFiles };
}

export function formatCheckReport(report) {
  if (report.results.length === 0) return "No deterministic checks configured.";
  const lines = report.results.map((r) => {
    const how = r.cancelled ? "cancelled" : r.timedOut ? `timed out after ${r.durationMs}ms` : `exit ${r.exitCode ?? r.signal}`;
    return `- ${r.passed ? "PASS" : "FAIL"} \`${r.command}\` (${how})`;
  });
  if (report.mutatedFiles.length) lines.push(`- Checks modified files: ${report.mutatedFiles.join(", ")}`);
  return lines.join("\n");
}
