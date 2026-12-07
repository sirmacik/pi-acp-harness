import assert from "node:assert/strict";
import { existsSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { formatCheckReport, freezeChecks, runCheck, runChecks } from "../src/core/checks.js";
import { DETACHED } from "../src/core/process-group.js";

const node = JSON.stringify(process.execPath);
const dir = () => mkdtempSync(join(tmpdir(), "pi-checks-"));

test("freezeChecks normalizes, validates, and freezes the list", () => {
  const checks = freezeChecks(["npm test", { name: "lint", command: "npm run lint", timeoutMs: 5 }]);
  assert.deepEqual(checks[0], { name: "npm test", command: "npm test", timeoutMs: 600000 });
  assert.equal(Object.isFrozen(checks), true);
  assert.equal(Object.isFrozen(checks[1]), true);
  assert.throws(() => freezeChecks([""]), /non-empty command/);
  assert.throws(() => freezeChecks([{ command: "x", timeoutMs: 0 }]), /timeoutMs/);
  assert.throws(() => freezeChecks("npm test"), /array/);
});

test("checks run in cwd, report exit codes, and keep an output tail", async () => {
  const cwd = dir();
  writeFileSync(join(cwd, "ok.js"), "console.log('fine')");
  writeFileSync(join(cwd, "bad.js"), "console.error('x'.repeat(20000) + 'END'); process.exit(3)");
  const report = await runChecks(freezeChecks([`${node} ok.js`, `${node} bad.js`]), { cwd });
  assert.equal(report.passed, false);
  assert.deepEqual(report.results.map((r) => [r.passed, r.exitCode]), [[true, 0], [false, 3]]);
  assert.match(report.results[0].outputTail, /fine/);
  assert.ok(report.results[1].outputTail.length <= 8192);
  assert.match(report.results[1].outputTail, /END\n$/);
  assert.match(formatCheckReport(report), /PASS[\s\S]*FAIL .*exit 3/);
});

test("a check that runs too long is killed and fails", async () => {
  const [check] = freezeChecks([{ command: `${node} -e "setTimeout(() => {}, 30000)"`, timeoutMs: 200 }]);
  const result = await runCheck(check, { cwd: dir() });
  assert.equal(result.timedOut, true);
  assert.equal(result.passed, false);
  assert.ok(result.durationMs < 5000);
});

test("files a check changes are reported", async () => {
  const cwd = dir();
  writeFileSync(join(cwd, "src.js"), "let a=1");
  writeFileSync(join(cwd, "fmt.js"), "require('fs').writeFileSync('src.js', 'let a = 1;\\n')");
  const report = await runChecks(freezeChecks([`${node} fmt.js`]), { cwd });
  assert.equal(report.passed, true);
  assert.deepEqual(report.mutatedFiles, ["src.js"]);
  assert.match(formatCheckReport(report), /Checks modified files: src.js/);
});

test("an aborted run stops the running check and fails the gate", async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 100);
  const started = Date.now();
  const report = await runChecks(freezeChecks([`${node} -e "setTimeout(() => {}, 30000)"`, `${node} -e 0`]), { cwd: dir(), signal: controller.signal });
  assert.ok(Date.now() - started < 5000);
  assert.equal(report.passed, false);
  assert.equal(report.results.length, 1);
  assert.equal(report.results[0].cancelled, true);
  assert.throws(() => freezeChecks([{ command: "x", timeoutMs: 2 ** 31 }]), /timeoutMs/);
});

test("a check ends when it exits, even if a background child holds its output open", { skip: !DETACHED && "process groups need POSIX" }, async () => {
  const cwd = dir();
  // The background child inherits the check's stdout and stderr and would keep them open for 30s.
  // It writes its line synchronously, then creates bg.ready; the leader exits only after that.
  writeFileSync(join(cwd, "bg.js"), "const fs = require('fs'); fs.writeSync(1, 'bg ready\\n'); fs.writeFileSync('bg.ready', ''); setTimeout(() => {}, 30000);");
  writeFileSync(
    join(cwd, "check.js"),
    "const fs = require('fs'); require('child_process').spawn(process.execPath, ['bg.js'], { stdio: 'inherit' }).unref(); const wait = setInterval(() => { if (fs.existsSync('bg.ready')) { clearInterval(wait); console.log('leader done'); } }, 10);"
  );
  const [check] = freezeChecks([{ command: `${node} check.js`, timeoutMs: 20000 }]);
  const started = Date.now();
  const result = await runCheck(check, { cwd });
  assert.ok(Date.now() - started < 5000, `took ${Date.now() - started}ms`);
  assert.equal(result.passed, true);
  assert.equal(result.timedOut, false);
  assert.equal(result.exitCode, 0);
  assert.match(result.outputTail, /bg ready/);
  assert.match(result.outputTail, /leader done/);
});

test("runChecks returns only after a child that ignores SIGTERM is gone", { skip: !DETACHED && "process groups need POSIX" }, async () => {
  const cwd = dir();
  // The check exits once its child is ready. The child ignores SIGTERM and writes early.txt
  // inside the cleanup grace period and late.txt after it.
  writeFileSync(
    join(cwd, "child.js"),
    "const fs = require('fs'); process.on('SIGTERM', () => {}); setTimeout(() => fs.writeFileSync('early.txt', 'x'), 200); setTimeout(() => fs.writeFileSync('late.txt', 'x'), 1500); console.log('ready'); setInterval(() => {}, 1000);"
  );
  writeFileSync(join(cwd, "check.js"), "const c = require('child_process').spawn(process.execPath, ['child.js'], { stdio: ['ignore', 'pipe', 'ignore'] }); c.stdout.once('data', () => process.exit(0));");
  const report = await runChecks(freezeChecks([`${node} check.js`]), { cwd });
  assert.equal(report.passed, true);
  assert.deepEqual(report.mutatedFiles, ["early.txt"]);
  await new Promise((r) => setTimeout(r, 1700));
  assert.equal(existsSync(join(cwd, "late.txt")), false, "the child was killed before it could write again");
});
