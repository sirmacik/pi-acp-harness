#!/usr/bin/env node
// Opt-in, deterministic real-Pi check that /reload runs edited pi-dispatch code.
//
// It runs the installed Pi CLI in RPC mode, isolated like lifecycle-driver.mjs (own agent and session
// directories, PI_OFFLINE, no user extensions), on a COPY of this package (index.js, package.json,
// src/, with node_modules linked), so the live sources are never edited. While Pi runs, the driver
// edits the copy and reloads through test/real-pi/scripted-model.js's /fx-reload (ctx.reload(), the
// same flow as /reload):
//   1. a dependency two imports below the extension module (src/core/team-store.js) changes the
//      team log path that the board tool reports
//   2. the extension module itself changes the dispatch_status text
//   3. /dispatch-revision reports the new source revision and load number after each reload
//   4. a restart runs the edited code too
// Control: the same edit and reload on a copy with the pre-fix entry (a plain re-export of src/)
// must still run the old code. That shows the check detects the stale-module bug; if a future Pi
// stops caching native imports, the control fails and says so.
//
//   node test/real-pi/hot-reload-driver.mjs [--out DIR] [--pi PI_BIN]
//
// Evidence goes to a fresh directory: under --out (a new run-* subdirectory each time, so --out can
// be reused) or under the system temp directory. It holds events-*.jsonl per Pi process,
// stderr-*.log, and summary.json.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";
import { parseDriverArgs, PiRpc, resolvePiBin } from "./pi-rpc.mjs";

const repo = resolve(import.meta.dirname, "..", "..");
const args = parseDriverArgs();
let piBin; // resolved in main(), so a missing binary is reported in summary.json
const out = realpathSync(args.out ? (mkdirSync(args.out, { recursive: true }), mkdtempSync(join(args.out, "run-"))) : mkdtempSync(join(tmpdir(), "pi-dispatch-hot-")));
const LEGACY_ENTRY = 'export { default } from "./src/extension/pi-dispatch-extension.js";\nexport * from "./src/extension/pi-dispatch-extension.js";\n';

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok: Boolean(ok), ...(detail === undefined ? {} : { detail }) });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${ok || detail === undefined ? "" : `: ${JSON.stringify(detail).slice(0, 600)}`}`);
}

// A private copy of the package that the driver may edit. `legacy` swaps in the pre-fix entry.
function packageCopy(name, { legacy = false } = {}) {
  const dir = join(out, name);
  for (const path of ["index.js", "package.json", "src"]) cpSync(join(repo, path), join(dir, path), { recursive: true });
  symlinkSync(join(repo, "node_modules"), join(dir, "node_modules"), "dir");
  if (legacy) writeFileSync(join(dir, "index.js"), LEGACY_ENTRY);
  return dir;
}

function edit(file, from, to) {
  const source = readFileSync(file, "utf8");
  if (source.split(from).length !== 2) throw new Error(`${file} does not contain ${from} exactly once`);
  writeFileSync(file, source.replace(from, to));
}

class Pi extends PiRpc {
  constructor(label, { plugin, project, sessionDir, agentDir, sessionId }) {
    super(label, {
      bin: piBin,
      args: [
        "--mode", "rpc", "--no-extensions",
        "-e", join(plugin, "index.js"), "-e", join(repo, "test", "real-pi", "scripted-model.js"),
        "--provider", "fixture", "--model", "scripted",
        "--no-skills", "--no-context-files", "--no-prompt-templates", "--no-mcp", "--approve",
        "--session-dir", sessionDir, "--session-id", sessionId,
      ],
      cwd: project,
      env: { ...process.env, PI_CODING_AGENT_DIR: agentDir, PI_OFFLINE: "1", PI_SKIP_VERSION_CHECK: "1" },
      out,
    });
  }

  // Runs one scripted tool call and resolves to the text of its result.
  async tool(tool, toolArgs = {}) {
    await this.idle();
    const from = this.events.length;
    const response = await this.request({ type: "prompt", message: `SCRIPT:${JSON.stringify([{ tool, args: toolArgs }])}` });
    if (response.data?.disposition !== "handled") await this.waitFor((e) => e.type === "agent_settled", { from, timeoutMs: 120_000, label: `${tool} settled` });
    const result = this.events.slice(from).find((e) => e.type === "message_end" && e.message?.role === "toolResult")?.message;
    if (!result) throw new Error(`${this.label}: ${tool} produced no tool result`);
    return (result.content ?? []).map((c) => c.text ?? "").join("");
  }

  async command(text) {
    await this.idle();
    return this.request({ type: "prompt", message: text });
  }

  // Runs /dispatch-revision and resolves to its notification text.
  async revision() {
    await this.idle();
    const from = this.events.length;
    await this.request({ type: "prompt", message: "/dispatch-revision" });
    const { event } = await this.waitFor((e) => e.type === "extension_ui_request" && e.method === "notify" && /pi-acp-harness revision/.test(e.message), { from, timeoutMs: 15_000, label: "revision notify" });
    return event.message;
  }
}

function setup(name, options) {
  const plugin = packageCopy(`${name}-plugin`, options);
  const base = join(out, name);
  const env = { plugin, project: join(base, "project"), sessionDir: join(base, "sessions"), agentDir: join(base, "agent"), sessionId: randomUUID() };
  for (const dir of [env.project, env.sessionDir, env.agentDir]) mkdirSync(dir, { recursive: true });
  return env;
}

const TEAM_BEFORE = /\.pi-dispatch\/team\.jsonl/;
const TEAM_AFTER = /\.pi-dispatch\/team-after-edit\.jsonl/;
const editDependency = (plugin) => edit(join(plugin, "src", "core", "team-store.js"), 'TEAM_FILE = "team.jsonl"', 'TEAM_FILE = "team-after-edit.jsonl"');
const editExtension = (plugin) => edit(join(plugin, "src", "extension", "pi-dispatch-extension.js"), "if (runs.length === 0) return text(`No runs.", "if (runs.length === 0) return text(`No runs (edited).");

async function main() {
  piBin = resolvePiBin(args.pi);
  console.log(`Pi ${piBin}\nevidence ${out}`);
  const summary = { piBin, out };

  // The fixed entry.
  const env = setup("fixed");
  const { sourceRevision } = await import(pathToFileURL(join(env.plugin, "index.js")).href);
  const revisionAt = () => sourceRevision(join(env.plugin, "src"));
  const first = new Pi("fixed-reload", env);
  try {
    check("before the edit, board reports the original team log path", TEAM_BEFORE.test(await first.tool("board", { action: "read" })));
    const r1 = await first.revision();
    check("/dispatch-revision reports the loaded source revision, load 1", r1.includes(`revision ${revisionAt()} (load 1 `), r1);

    editDependency(env.plugin);
    await first.command("/fx-reload");
    const board = await first.tool("board", { action: "read" });
    check("after /reload, an edited src/core dependency runs", TEAM_AFTER.test(board), board);
    const r2 = await first.revision();
    check("/dispatch-revision reports the edited revision, load 2", r2.includes(`revision ${revisionAt()} (load 2 `) && r2 !== r1, { r1, r2 });

    editExtension(env.plugin);
    await first.command("/fx-reload");
    const status = await first.tool("dispatch_status");
    check("after a second /reload, the edited extension module runs", /^No runs \(edited\)\./.test(status), status);
    check("and the first edit is still in effect", TEAM_AFTER.test(await first.tool("board", { action: "read" })));
    summary.revisions = { initial: r1, afterFirstReload: r2, afterSecondReload: await first.revision() };
  } finally {
    await first.stop();
  }
  const restarted = new Pi("fixed-restart", env);
  try {
    const status = await restarted.tool("dispatch_status");
    check("a restart runs the edited code", /^No runs \(edited\)\./.test(status) && TEAM_AFTER.test(await restarted.tool("board", { action: "read" })), status);
  } finally {
    await restarted.stop();
  }

  // Control: the pre-fix entry keeps running the code that the process first imported.
  const legacy = setup("legacy", { legacy: true });
  const control = new Pi("legacy-reload", legacy);
  try {
    const before = await control.tool("board", { action: "read" });
    editDependency(legacy.plugin);
    await control.command("/fx-reload");
    const after = await control.tool("board", { action: "read" });
    summary.control = { before, after };
    check(
      "control: with the pre-fix entry, /reload still runs the stale dependency (if this fails, Pi no longer caches native imports)",
      TEAM_BEFORE.test(before) && TEAM_BEFORE.test(after),
      { before, after }
    );
  } finally {
    await control.stop();
  }

  Object.assign(summary, { checks });
  writeFileSync(join(out, "summary.json"), `${JSON.stringify(summary, null, 2)}\n`);
  const failed = checks.filter((c) => !c.ok).length;
  console.log(`${checks.length - failed}/${checks.length} checks passed; evidence in ${out}`);
  process.exitCode = failed ? 1 : 0;
}

main().catch((err) => {
  console.error(err);
  writeFileSync(join(out, "summary.json"), `${JSON.stringify({ error: String(err?.stack ?? err), checks }, null, 2)}\n`);
  process.exitCode = 1;
});
