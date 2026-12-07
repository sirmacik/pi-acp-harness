import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { AgentRegistry } from "../src/core/registry.js";
import { RunManager } from "../src/core/run-manager.js";
import { deflateSync } from "node:zlib";
import { AgentSession, agyEnvKey, choosePermission, defaultDirenvExport, resolveAgyEnv, SessionPool, TurnBusyError } from "../src/core/session-pool.js";
import { until } from "./helpers.js";

const fixture = { command: process.execPath, args: [join(import.meta.dirname, "fixture-agent.js")] };
const tempDir = () => realpathSync(mkdtempSync(join(tmpdir(), "pi-session-")));

test("a session streams text, keeps thoughts apart, and accepts a second turn", async () => {
  const session = await AgentSession.open(fixture, process.cwd());
  try {
    assert.deepEqual(session.advertised("model"), ["fixture-model"]);
    const chosen = await session.configureModel("FIXTURE");
    assert.equal(chosen.status, "already_current");
    assert.equal(chosen.target.value, "fixture-model");
    const first = await session.prompt("ticket");
    assert.equal(first.text, "progress:ticket");
    assert.equal(first.thoughts, "SECRET-THOUGHT");
    assert.equal(first.stopReason, "end_turn");
    const second = await session.prompt("steer");
    assert.equal(second.text, "progress:steer");
    assert.equal(second.generation, first.generation + 1);
    assert.equal(session.alive, true);
  } finally {
    session.close();
  }
});

test("only one turn runs at a time", async () => {
  const session = await AgentSession.open(fixture, process.cwd());
  try {
    const running = session.prompt("sleep:300");
    await assert.rejects(session.prompt("again"), TurnBusyError);
    assert.equal((await running).stopReason, "end_turn");
  } finally {
    session.close();
  }
});

test("cancelTurn waits for the cancelled stop and leaves the session usable", async () => {
  const session = await AgentSession.open(fixture, process.cwd());
  try {
    const running = session.prompt("sleep:10000");
    await new Promise((r) => setTimeout(r, 100));
    const cancelled = await session.cancelTurn();
    assert.equal(cancelled.stopReason, "cancelled");
    assert.equal((await running).stopReason, "cancelled");
    assert.equal(session.busy, false);
    assert.equal((await session.prompt("after")).text, "progress:after");
  } finally {
    session.close();
  }
});

test("cancelTurn kills the process group when the agent ignores cancel", async () => {
  const session = await AgentSession.open(fixture, process.cwd());
  const running = session.prompt("hang:10000");
  running.catch(() => {});
  await new Promise((r) => setTimeout(r, 100));
  const outcome = await session.cancelTurn({ timeoutMs: 200 });
  assert.equal(outcome.forced, true);
  await assert.rejects(running, /closed|exited/);
  assert.equal(session.alive, false);
});

test("cancelTurn keeps its deadline when the agent stops reading stdin", { timeout: 10000 }, async () => {
  // Answers the handshake, then stops reading, so a large prompt fills the stdin pipe.
  const deafCode = `
    const rl = require("readline").createInterface({ input: process.stdin });
    const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
    rl.on("line", (line) => {
      const m = JSON.parse(line);
      if (m.method === "initialize") send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
      if (m.method === "session/new") {
        send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "deaf" } });
        rl.close();
        process.stdin.pause();
      }
    });
    setInterval(() => {}, 1000);`;
  const session = await AgentSession.open({ command: process.execPath, args: ["-e", deafCode] }, process.cwd());
  const running = session.prompt("x".repeat(8 * 1024 * 1024));
  running.catch(() => {});
  const started = Date.now();
  const outcome = await session.cancelTurn({ timeoutMs: 200 });
  assert.equal(outcome.forced, true);
  assert.ok(Date.now() - started < 2000);
  assert.equal(session.alive, false);
});

test("edit tool calls are reported and the review policy refuses writes", async () => {
  const cwd = tempDir();
  const builder = await AgentSession.open(fixture, cwd);
  const reviewer = await AgentSession.open(fixture, cwd, { permissionPolicy: "review" });
  try {
    const built = await builder.prompt("write:out.txt=hello");
    assert.equal(readFileSync(join(cwd, "out.txt"), "utf8"), "hello");
    assert.deepEqual(built.edits, [join(cwd, "out.txt")]);
    const reviewed = await reviewer.prompt('<pi-review-request round="1"> reviewer-write');
    assert.match(reviewed.text, /<pi-verdict>/);
    assert.equal(existsSync(join(cwd, "reviewer-wrote.txt")), false);
    assert.equal(reviewer.refusals.length, 1);
  } finally {
    builder.close();
    reviewer.close();
  }
});

test("choosePermission allows by default and refuses only writes under review", () => {
  const options = [
    { optionId: "a", kind: "allow_once" },
    { optionId: "r", kind: "reject_once" },
  ];
  assert.deepEqual(choosePermission("allow", { options, toolCall: { kind: "edit" } }).outcome, { outcome: "selected", optionId: "a" });
  assert.deepEqual(choosePermission("review", { options, toolCall: { kind: "execute" } }).outcome, { outcome: "selected", optionId: "a" });
  const refused = choosePermission("review", { options, toolCall: { kind: "delete" } });
  assert.equal(refused.refused, true);
  assert.deepEqual(refused.outcome, { outcome: "selected", optionId: "r" });
  assert.deepEqual(choosePermission("review", { options: [options[0]], toolCall: { kind: "move" } }).outcome, { outcome: "cancelled" });
});

test("choosePermission under review refuses a tool call whose kind is missing or unknown", () => {
  const options = [
    { optionId: "a", kind: "allow_once" },
    { optionId: "r", kind: "reject_once" },
  ];
  for (const toolCall of [{ toolCallId: "e1" }, { toolCallId: "e1", kind: undefined }, { toolCallId: "e1", kind: "other" }, { toolCallId: "e1", kind: "teleport" }]) {
    const choice = choosePermission("review", { options, toolCall });
    assert.equal(choice.refused, true, JSON.stringify(toolCall));
    assert.deepEqual(choice.outcome, { outcome: "selected", optionId: "r" });
  }
  for (const kind of ["read", "search", "think", "fetch", "execute"]) {
    assert.deepEqual(choosePermission("review", { options, toolCall: { toolCallId: "e1", kind } }).outcome, { outcome: "selected", optionId: "a" }, kind);
  }
  assert.deepEqual(choosePermission("allow", { options, toolCall: { toolCallId: "e1" } }).outcome, { outcome: "selected", optionId: "a" });
});

test("a missing agent binary fails fast", async () => {
  await assert.rejects(AgentSession.open({ command: "pi-dispatch-no-such-agent", args: [] }, process.cwd()), /Cannot start agent|exited/);
});

test("a built-in adapter missing from PATH fails with the command and how to install it", async () => {
  const emptyPath = { PATH: tempDir() };
  const cases = [
    ["claude-agent-acp", /install the npm package @agentclientprotocol\/claude-agent-acp/],
    ["codex-acp", /install the npm package @agentclientprotocol\/codex-acp/],
    ["pi-acp", /install the npm package pi-acp/],
    ["agy", /install agy >= 1\.5\.0/],
    ["vibe-acp", /install Mistral Vibe \(it ships vibe-acp\)/],
  ];
  for (const [command, hint] of cases) {
    await assert.rejects(AgentSession.open({ command, args: [], env: emptyPath }, process.cwd()), (err) => {
      assert.match(err.message, new RegExp(`^Cannot start agent '${command}': spawn ${command} ENOENT`));
      assert.match(err.message, new RegExp(`The command '${command}' was not found`));
      assert.match(err.message, hint);
      assert.match(err.message, /does not install or update agent adapters/);
      return true;
    });
  }
  for (const command of ["pi-dispatch-no-such-agent", "constructor", "toString", "__proto__"]) {
    await assert.rejects(AgentSession.open({ command, args: [], env: emptyPath }, process.cwd()), (err) => {
      assert.match(err.message, new RegExp(`The command '${command}' was not found\\. The harness does not install`));
      return true;
    });
  }
});

test("a missing cwd is not reported as a missing command", async () => {
  const cwd = join(tempDir(), "gone");
  await assert.rejects(AgentSession.open({ command: process.execPath, args: [] }, cwd), (err) => {
    assert.match(err.message, /^Cannot start agent /);
    assert.doesNotMatch(err.message, /was not found/);
    return true;
  });
});

test("the pool reuses live sessions and replaces closed ones", async () => {
  const pool = new SessionPool();
  try {
    const a = await pool.acquire("k", fixture, process.cwd());
    assert.equal(await pool.acquire("k", fixture, process.cwd()), a);
    a.close();
    const b = await pool.acquire("k", fixture, process.cwd());
    assert.notEqual(b, a);
    assert.equal(pool.get("k"), b);
  } finally {
    pool.closeAll();
  }
  assert.deepEqual(pool.keys(), []);
});

test("closeAll during an open does not leak the new session", async () => {
  const pool = new SessionPool();
  const opening = pool.acquire("k", fixture, process.cwd());
  pool.closeAll();
  await assert.rejects(opening, /closed while the session was opening/);
  assert.deepEqual(pool.keys(), []);
});

test("concurrent acquires of one key share a single open", async () => {
  const opened = [];
  const pool = new SessionPool({
    open: (spec) =>
      new Promise((resolve, reject) =>
        setTimeout(() => {
          if (spec.fail) return reject(new Error("boom"));
          const session = { alive: true, close: () => (session.alive = false) };
          opened.push(session);
          resolve(session);
        }, 50)
      ),
  });
  const [a, b] = await Promise.all([pool.acquire("k", {}, "/"), pool.acquire("k", {}, "/")]);
  assert.equal(a, b);
  assert.equal(opened.length, 1);
  // A failed open is shared too, and the next acquire tries again.
  const failing = await Promise.allSettled([pool.acquire("f", { fail: true }, "/"), pool.acquire("f", { fail: true }, "/")]);
  assert.deepEqual(failing.map((r) => r.status), ["rejected", "rejected"]);
  assert.notEqual(await pool.acquire("f", {}, "/"), a);
  assert.equal(opened.length, 2);
  pool.closeAll();
  assert.equal(opened.every((s) => !s.alive), true);
});

test("a steering cancel that times out leaves the session and turn running", async () => {
  const session = await AgentSession.open(fixture, process.cwd());
  try {
    const running = session.prompt("hang:600");
    await new Promise((r) => setTimeout(r, 50));
    assert.deepEqual(await session.cancelTurn({ timeoutMs: 100, kill: false }), { generation: 1, timedOut: true });
    assert.equal(session.alive, true);
    assert.equal((await running).stopReason, "end_turn");
  } finally {
    session.close();
  }
});

test("a startup that never answers can be aborted and times out", async () => {
  const silent = { command: process.execPath, args: ["-e", "setInterval(() => {}, 1000)"] };
  const controller = new AbortController();
  const opening = AgentSession.open(silent, process.cwd(), { signal: controller.signal });
  setTimeout(() => controller.abort(), 50);
  await assert.rejects(opening, /cancelled/);
  await assert.rejects(AgentSession.open(silent, process.cwd(), { startupTimeoutMs: 100 }), /did not start within 100ms/);
});

function fakeBuiltin(name, script) {
  const spec = new AgentRegistry().get(name);
  const dir = tempDir();
  const bin = join(dir, spec.command);
  writeFileSync(bin, `#!/bin/sh\n${script}\n`);
  chmodSync(bin, 0o755);
  return { ...spec, env: { ...spec.env, PATH: `${dir}${delimiter}${process.env.PATH}` } };
}

const fakeAgy = (script) => fakeBuiltin("agy", script);

for (const name of ["claude", "codex"]) {
  test(`the built-in ${name} agent starts its installed adapter and completes the ACP handshake`, async () => {
    const fixturePath = join(import.meta.dirname, "fixture-agent.js");
    const spec = fakeBuiltin(name, `[ $# -eq 0 ] || exit 2\nexec "${process.execPath}" "${fixturePath}"`);
    const session = await AgentSession.open(spec, process.cwd());
    try {
      assert.equal(session.sessionId, "sess-fixture");
      assert.equal((await session.prompt("hello")).text, "progress:hello");
    } finally {
      session.close();
    }
  });
}

test("a vibe reviewer is started with Vibe's ask profile, even when the environment asks for auto-approve", async () => {
  const out = join(tempDir(), "vibe-env");
  const { spec: modal } = vibeWithModes();
  const script = modal.env.PATH.split(delimiter)[0];
  const spec = fakeBuiltin("vibe", `echo "VIBE_DEFAULT_AGENT=\${VIBE_DEFAULT_AGENT-unset}" > "${out}"\nexec "${join(script, "vibe-acp")}"`);
  for (const [policy, env, expected] of [["review", { VIBE_DEFAULT_AGENT: "auto-approve" }, "ask"], ["allow", {}, "unset"]]) {
    const session = await AgentSession.open({ ...spec, env: { ...spec.env, ...env } }, process.cwd(), { permissionPolicy: policy });
    try {
      assert.equal(readFileSync(out, "utf8").trim(), `VIBE_DEFAULT_AGENT=${expected}`);
    } finally {
      session.close();
    }
  }
});

test("the built-in claude agent without claude-agent-acp on PATH names the npm package", async () => {
  const spec = { ...new AgentRegistry().get("claude"), env: { PATH: tempDir() } };
  await assert.rejects(AgentSession.open(spec, process.cwd()), (err) => {
    assert.match(err.message, /The command 'claude-agent-acp' was not found/);
    assert.match(err.message, /@agentclientprotocol\/claude-agent-acp/);
    return true;
  });
});

test("the built-in agy agent starts `agy acp` and completes the ACP handshake", async () => {
  const fixturePath = join(import.meta.dirname, "fixture-agent.js");
  const spec = fakeAgy(`[ "$1" = acp ] || exit 2\nexec "${process.execPath}" "${fixturePath}"`);
  const session = await AgentSession.open(spec, process.cwd());
  try {
    assert.equal(session.sessionId, "sess-fixture");
    assert.equal((await session.prompt("hello")).text, "progress:hello");
  } finally {
    session.close();
  }
});

test("an agy without the acp subcommand fails with the agy >= 1.5.0 requirement", async () => {
  const spec = fakeAgy(`echo 'Error: unexpected argument "acp".' >&2\nexit 2`);
  await assert.rejects(AgentSession.open(spec, process.cwd()), (err) => {
    assert.match(err.message, /^Agent 'agy' exited during startup \(code 2\)/);
    assert.match(err.message, /agy >= 1\.5\.0/);
    return true;
  });
  const other = { command: process.execPath, args: ["-e", "console.error('unexpected argument \"acp\"'); process.exit(2)"] };
  await assert.rejects(AgentSession.open(other, process.cwd()), (err) => {
    assert.doesNotMatch(err.message, /1\.5\.0/);
    return true;
  });
});

test("an ACP rejection during startup is kept even when the startup deadline is shorter than the agy grace", async () => {
  const refuser = join(tempDir(), "refuse-initialize.sh");
  writeFileSync(
    refuser,
    `#!/bin/sh
while IFS= read -r line; do
  id=$(printf '%s' "$line" | sed -n 's/.*"id": *\\([0-9]*\\).*/\\1/p')
  [ -n "$id" ] && printf '{"jsonrpc":"2.0","id":%s,"error":{"code":-32000,"message":"INIT-REFUSED"}}\\n' "$id"
done
`,
  );
  chmodSync(refuser, 0o755);
  const plain = { command: refuser, args: [] };
  const agy = fakeAgy(`exec "${refuser}"`);
  // WARN: the first exec of a just-written script can take longer than the 250ms deadline (macOS
  // checks new executables), which would test the host instead of the race. Run both once first.
  spawnSync(refuser, { input: "" });
  spawnSync(join(agy.env.PATH.split(delimiter)[0], agy.command), { input: "" });
  for (const spec of [plain, agy]) {
    await assert.rejects(AgentSession.open(spec, process.cwd(), { startupTimeoutMs: 250 }), (err) => {
      assert.doesNotMatch(err.message, /did not start within/);
      assert.match(err.message, /INIT-REFUSED/);
      return true;
    });
  }
});

test("an agy that refuses the ACP startup and exits at once reports the ACP error unless it is too old", async () => {
  const refuseAndExit = (stderrLine) => {
    const script = join(tempDir(), "refuse-and-exit.cjs");
    writeFileSync(
      script,
      `${stderrLine ? `process.stderr.write(${JSON.stringify(stderrLine + "\n")});` : ""}
      require("node:readline").createInterface({ input: process.stdin }).once("line", (line) => {
        const message = JSON.parse(line);
        process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "INIT-REFUSED" } }) + "\\n", () => process.exit(2));
      });`
    );
    return fakeAgy(`exec "${process.execPath}" "${script}"`);
  };
  await assert.rejects(AgentSession.open(refuseAndExit(), process.cwd()), (err) => {
    assert.match(err.message, /INIT-REFUSED/);
    assert.doesNotMatch(err.message, /exited during startup/);
    return true;
  });
  await assert.rejects(AgentSession.open(refuseAndExit('Error: unexpected argument "acp".'), process.cwd()), (err) => {
    assert.match(err.message, /^Agent 'agy' exited during startup \(code 2\)/);
    assert.match(err.message, /agy >= 1\.5\.0/);
    return true;
  });
});

test("an agy that exits before its successful handshake completes does not open a session", async () => {
  // A descendant delivers the session/new answer 150 ms after agy exited, inside the agy exit grace.
  const script = join(tempDir(), "answer-after-exit.cjs");
  writeFileSync(
    script,
    `const rl = require("node:readline").createInterface({ input: process.stdin });
    const answer = (id, result) => JSON.stringify({ jsonrpc: "2.0", id, result }) + "\\n";
    rl.on("line", (line) => {
      const message = JSON.parse(line);
      if (message.method === "initialize") process.stdout.write(answer(message.id, { protocolVersion: 1 }));
      if (message.method === "session/new") {
        const late = "setTimeout(() => process.stdout.write(" + JSON.stringify(answer(message.id, { sessionId: "late" })) + "), 150)";
        require("node:child_process").spawn(process.execPath, ["-e", late], { stdio: ["ignore", "inherit", "ignore"] });
        process.exit(4);
      }
    });`
  );
  const spec = fakeAgy(`exec "${process.execPath}" "${script}"`);
  await assert.rejects(AgentSession.open(spec, process.cwd()), (err) => {
    assert.equal(err.message, "Agent 'agy' exited during startup (code 4)");
    return true;
  });
});

test("a non-agy agent's exit is reported at once while a descendant keeps its output open", async () => {
  // The agent exits 400 ms after startup while its descendant keeps stdout/stderr open for 5000 ms;
  // waiting for EOF would pass the 2500 ms deadline, whereas reporting on exit rejects immediately.
  const code = `
    require("node:child_process").spawn(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], { stdio: ["ignore", "inherit", "inherit"] });
    setTimeout(() => process.exit(3), 400);`;
  await assert.rejects(AgentSession.open({ command: process.execPath, args: ["-e", code] }, process.cwd(), { startupTimeoutMs: 2500 }), (err) => {
    assert.doesNotMatch(err.message, /did not start within/);
    assert.match(err.message, /exited during startup \(code 3\)/);
    return true;
  });
});

// A loader answering like defaultDirenvExport with the given export.
const exported = (env) => () => ({ ok: true, env });

test("resolveAgyEnv loads target project direnv gateway vars and clears stale cross-project vars", async () => {
  const originDir = tempDir();
  const targetDir = tempDir();
  const cleanDir = tempDir();
  writeFileSync(join(targetDir, ".envrc"), "export PROJECT_SLUG=TARGET\n");
  writeFileSync(join(cleanDir, ".envrc"), "export PROJECT_SLUG=CLEAN\n");

  const baseEnv = {
    PATH: process.env.PATH,
    DIRENV_DIR: `-${originDir}`,
    AGY_LLM_GATEWAY_URL: "https://stale.example/genai",
    AGY_LLM_GATEWAY_HEADERS: "x-gateway-project:STALE",
  };

  // Target project with direnv gateway vars overlays only AGY_/GEMINI_/CLOUD_CODE_ and drops unrelated vars.
  const targetEnv = await resolveAgyEnv(baseEnv, { AGY_CUSTOM: "override" }, targetDir, {
    loadDirenv: (dir, env) => {
      assert.equal(dir, targetDir);
      assert.equal(env.AGY_LLM_GATEWAY_URL, undefined, "direnv evaluates without the other project's load");
      return {
        ok: true,
        env: {
          AGY_LLM_GATEWAY_URL: "https://gateway.example.com/genai",
          AGY_LLM_GATEWAY_HEADERS: "x-gateway-project:PROJECT-A",
          OPENAI_API_KEY: "should-not-leak-via-agy-filter",
        },
      };
    },
  });
  assert.equal(targetEnv.AGY_LLM_GATEWAY_URL, "https://gateway.example.com/genai");
  assert.equal(targetEnv.AGY_LLM_GATEWAY_HEADERS, "x-gateway-project:PROJECT-A");
  assert.equal(targetEnv.AGY_CUSTOM, "override");
  assert.equal(targetEnv.OPENAI_API_KEY, undefined);

  // Target project without gateway vars must NOT inherit stale AGY_LLM_GATEWAY_* from originDir.
  const cleanEnv = await resolveAgyEnv(baseEnv, undefined, cleanDir, { loadDirenv: exported({}) });
  assert.equal(cleanEnv.AGY_LLM_GATEWAY_URL, undefined);
  assert.equal(cleanEnv.AGY_LLM_GATEWAY_HEADERS, undefined);

  // Non-direnv temp dir with no DIRENV_DIR keeps explicit baseEnv untouched.
  const plainEnv = await resolveAgyEnv({ AGY_LLM_GATEWAY_URL: "https://keep.example/genai" }, undefined, tempDir(), {
    loadDirenv: () => { throw new Error("should not invoke direnv when no .envrc exists"); },
  });
  assert.equal(plainEnv.AGY_LLM_GATEWAY_URL, "https://keep.example/genai");
});

test("resolveAgyEnv finds a root .envrc from a subdirectory and treats a symlinked DIRENV_DIR as the same project", async () => {
  const project = tempDir();
  const sub = join(project, "packages", "app");
  mkdirSync(sub, { recursive: true });
  writeFileSync(join(project, ".envrc"), "");
  const alias = join(tempDir(), "alias");
  symlinkSync(project, alias);
  const seen = [];
  const env = await resolveAgyEnv({ DIRENV_DIR: `-${alias}`, AGY_LLM_GATEWAY_URL: "https://stale.example" }, undefined, sub, {
    loadDirenv: (dir) => {
      seen.push(dir);
      // A direnv unset, or a value that is not a string, leaves nothing usable; the inherited value must still go.
      return { ok: true, env: { AGY_LLM_GATEWAY_URL: null, AGY_LLM_GATEWAY_HEADERS: 7 } };
    },
  });
  assert.deepEqual(seen, [project]);
  assert.equal("AGY_LLM_GATEWAY_URL" in env, false);
  assert.equal("AGY_LLM_GATEWAY_HEADERS" in env, false);

  // Without any .envrc above the run, gateway vars a direnv-loaded parent shell carried from another project go.
  const stray = await resolveAgyEnv({ DIRENV_DIR: `-${project}`, AGY_LLM_GATEWAY_URL: "https://stale.example", GOOGLE_GEMINI_BASE_URL: "x", HOME: "/h" }, undefined, tempDir(), {
    loadDirenv: () => assert.fail("no .envrc to load"),
  });
  assert.deepEqual(stray, { DIRENV_DIR: `-${project}`, HOME: "/h" });
});

// DIRENV_DIFF as direnv writes it: base64url of zlib-compressed { p: before, n: after }.
const direnvDiff = (p, n) => deflateSync(JSON.stringify({ p, n })).toString("base64url");

test("another project's direnv credentials never reach agy, whether this project has no .envrc or a blocked one", async () => {
  const origin = tempDir();
  const target = tempDir();
  const blocked = tempDir();
  writeFileSync(join(blocked, ".envrc"), "");
  const inherited = { DIRENV_DIR: `-${origin}`, GEMINI_API_KEY: "A-key", AGY_PROJECT: "A", AGY_LLM_GATEWAY_URL: "https://a.example", HOME: "/h" };
  for (const [dir, loadDirenv] of [[target, () => assert.fail("no .envrc")], [blocked, () => ({ ok: false, reason: "blocked" })]]) {
    const env = await resolveAgyEnv(inherited, undefined, dir, { loadDirenv });
    assert.deepEqual(env, { DIRENV_DIR: `-${origin}`, HOME: "/h" }, dir);
  }
});

test("only what the inherited direnv load changed is undone: global exports stay", async () => {
  const origin = tempDir();
  const target = tempDir();
  writeFileSync(join(target, ".envrc"), "");
  const inherited = {
    DIRENV_DIR: `-${origin}`,
    DIRENV_DIFF: direnvDiff({ CLOUD_CODE_REGION: "global-region" }, { GEMINI_API_KEY: "A-key", CLOUD_CODE_REGION: "a-region" }),
    GEMINI_API_KEY: "A-key",
    CLOUD_CODE_REGION: "a-region",
    AGY_LLM_GATEWAY_URL: "https://global.example",
  };
  for (const dir of [target, tempDir()]) {
    const env = await resolveAgyEnv(inherited, undefined, dir, { loadDirenv: exported({}) });
    assert.equal(env.GEMINI_API_KEY, undefined, "added by the other project's load");
    assert.equal(env.CLOUD_CODE_REGION, "global-region", "changed by that load: the value before it returns");
    assert.equal(env.AGY_LLM_GATEWAY_URL, "https://global.example", "a global export is not the load's");
  }

  // Without any inherited direnv load, an unrelated .envrc keeps a gateway exported for every directory.
  const global = await resolveAgyEnv({ AGY_LLM_GATEWAY_URL: "https://global.example" }, undefined, target, { loadDirenv: exported({}) });
  assert.equal(global.AGY_LLM_GATEWAY_URL, "https://global.example");
});

test("direnv problems are reported, and a missing direnv keeps the inherited gateway", async () => {
  const project = tempDir();
  writeFileSync(join(project, ".envrc"), "");
  const inherited = { DIRENV_DIR: `-${project}`, AGY_LLM_GATEWAY_URL: "https://project.example" };
  const cases = [
    ["unavailable", "https://project.example", /direnv is not on PATH/, false],
    ["blocked", undefined, /\.envrc is blocked by direnv/, false],
    ["timeout", undefined, /timed out/, true],
    ["failed", undefined, /direnv export in .* failed/, true],
  ];
  for (const [reason, gateway, note, uncertain] of cases) {
    const report = { notes: [], uncertain: false };
    const env = await resolveAgyEnv(inherited, undefined, project, { loadDirenv: () => ({ ok: false, reason, detail: "why" }), report });
    assert.equal(env.AGY_LLM_GATEWAY_URL, gateway, reason);
    assert.equal(report.notes.length, 1, reason);
    assert.match(report.notes[0], note);
    assert.match(report.notes[0], /\(why\)\.$/);
    assert.equal(report.uncertain, uncertain, reason);
  }
});

test("defaultDirenvExport reports a blocked .envrc, a failure, a timeout and a missing direnv instead of an empty export", async () => {
  const project = tempDir();
  const binDir = tempDir();
  const direnv = (body) => {
    writeFileSync(join(binDir, "direnv"), `#!/bin/sh\n${body}\n`);
    chmodSync(join(binDir, "direnv"), 0o755);
  };
  const env = { PATH: binDir, DIRENV_DIR: "-/elsewhere", AGY_X: "1" };
  direnv(`[ -z "$DIRENV_DIR" ] && [ "$AGY_X" = 1 ] || exit 9\nprintf '{"AGY_Y":"2","AGY_Z":null}'`);
  assert.deepEqual(await defaultDirenvExport(project, env), { ok: true, env: { AGY_Y: "2", AGY_Z: null } });
  direnv("exit 0");
  assert.deepEqual(await defaultDirenvExport(project, env), { ok: true, env: {} });
  direnv(`echo "direnv: error ${project}/.envrc is blocked. Run \\\`direnv allow\\\` to approve its content" >&2\nprintf '{}'\nexit 1`);
  assert.equal((await defaultDirenvExport(project, env)).reason, "blocked");
  direnv("exit 3");
  assert.deepEqual(await defaultDirenvExport(project, env), { ok: false, reason: "failed", detail: "direnv export failed (3)" });
  direnv("echo not-json");
  assert.equal((await defaultDirenvExport(project, env)).reason, "failed");
  direnv(`exec "${process.execPath}" -e "setTimeout(() => {}, 5000)"`);
  assert.equal((await defaultDirenvExport(project, env, { timeoutMs: 200 })).reason, "timeout");
  assert.equal((await defaultDirenvExport(project, { PATH: tempDir() })).reason, "unavailable");
});

test("defaultDirenvExport decodes a UTF-8 character that direnv's output splits across chunks", async () => {
  const project = tempDir();
  const binDir = tempDir();
  const value = "zażółć ☃ 𝄞";
  const json = Buffer.from(JSON.stringify({ AGY_LABEL: value }));
  // Cut inside the 4-byte 𝄞 and inside ż, with pauses, so each half arrives as its own chunk.
  const cuts = [json.indexOf(Buffer.from("𝄞")) + 2, json.indexOf(Buffer.from("ż")) + 1].sort((a, b) => a - b);
  const writer = `const b = Buffer.from(${JSON.stringify(json.toString("base64"))}, "base64"); const cuts = ${JSON.stringify(cuts)};
    process.stdout.write(b.subarray(0, cuts[0]));
    setTimeout(() => process.stdout.write(b.subarray(cuts[0], cuts[1])), 100);
    setTimeout(() => process.stdout.write(b.subarray(cuts[1])), 200);`;
  writeFileSync(join(binDir, "split-writer.cjs"), writer);
  writeFileSync(join(binDir, "direnv"), `#!/bin/sh\nexec "${process.execPath}" "${join(binDir, "split-writer.cjs")}"\n`);
  chmodSync(join(binDir, "direnv"), 0o755);
  assert.deepEqual(await defaultDirenvExport(project, { PATH: binDir }), { ok: true, env: { AGY_LABEL: value } });
});

test("the direnv deadline holds when direnv ignores SIGTERM or a descendant keeps its output open", { timeout: 15000 }, async (t) => {
  const project = tempDir();
  const binDir = tempDir();
  const pids = join(tempDir(), "pids");
  const alive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  const started = () => (existsSync(pids) ? readFileSync(pids, "utf8").split("\n").filter(Boolean).map(Number) : []);
  t.after(() => {
    for (const pid of started()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {}
    }
  });
  const stubborn = `process.on('SIGTERM', () => {}); require('fs').appendFileSync(${JSON.stringify(pids)}, process.pid + '\\n'); setInterval(() => {}, 1000);`;
  const scripts = [
    // direnv itself ignores SIGTERM.
    `exec "${process.execPath}" -e ${JSON.stringify(stubborn)}`,
    // direnv exits, but a descendant that ignores SIGTERM keeps stdout open.
    `"${process.execPath}" -e ${JSON.stringify(stubborn)} &\nexit 0`,
  ];
  for (const body of scripts) {
    writeFileSync(join(binDir, "direnv"), `#!/bin/sh\n${body}\n`);
    chmodSync(join(binDir, "direnv"), 0o755);
    const before = Date.now();
    const result = await defaultDirenvExport(project, { PATH: binDir }, { timeoutMs: 500 });
    assert.equal(result.reason, "timeout", body);
    assert.ok(Date.now() - before < 2000, `settled ${Date.now() - before}ms after start`);
  }
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(started().length > 0, "a stubborn process started");
  for (const pid of started()) {
    assert.equal(alive(pid), false, `process ${pid} was killed with the export`);
  }
});

test("the pool reopens a live agy session when its resolved gateway environment changes", async () => {
  const opened = [];
  let gateway = "x-gateway-project:ONE";
  const resolved = [];
  const pool = new SessionPool({
    open: async (spec, cwd, opts) => {
      const session = { alive: true, mcpKey: opts.mcpKey ?? "", envKey: opts.envKey, env: opts.env, close() { this.alive = false; } };
      opened.push(session);
      return session;
    },
    agyEnv: (spec, envCwd) => {
      resolved.push(envCwd);
      return { AGY_LLM_GATEWAY_HEADERS: gateway, PATH: "/bin" };
    },
  });
  const agy = new AgentRegistry().get("agy");
  const first = await pool.acquire("solo:agy@/w", agy, "/worktree", { envCwd: "/project" });
  assert.equal(first.env.AGY_LLM_GATEWAY_HEADERS, "x-gateway-project:ONE");
  assert.equal(await pool.acquire("solo:agy@/w", agy, "/worktree", { envCwd: "/project" }), first);
  gateway = "x-gateway-project:TWO";
  const second = await pool.acquire("solo:agy@/w", agy, "/worktree", { envCwd: "/project" });
  assert.notEqual(second, first);
  assert.equal(first.alive, false);
  assert.equal(second.env.AGY_LLM_GATEWAY_HEADERS, "x-gateway-project:TWO");
  assert.match(second.envKey, /^[0-9a-f]{64}$/, "the key is a hash, not the values");
  assert.notEqual(second.envKey, first.envKey);
  assert.equal(second.envKey, agyEnvKey({ AGY_LLM_GATEWAY_HEADERS: "x-gateway-project:TWO" }), "only agy variables are fingerprinted");
  assert.deepEqual(resolved, ["/project", "/project", "/project"]);

  // Other agents never run direnv and keep reusing their session.
  const claude = new AgentRegistry().get("claude");
  const c1 = await pool.acquire("solo:claude@/w", claude, "/w", {});
  assert.equal(await pool.acquire("solo:claude@/w", claude, "/w", {}), c1);
  assert.equal(resolved.length, 3);
  pool.closeAll();
});

test("an acquire that joins an agy open in flight runs no direnv, and an unresolvable environment keeps the session", async () => {
  let resolves = 0;
  let uncertain = false;
  let gateway = "ONE";
  const pool = new SessionPool({
    open: async (spec, cwd, opts) => {
      await new Promise((r) => setTimeout(r, 50));
      return { alive: true, mcpKey: opts.mcpKey ?? "", envKey: opts.envKey, close() { this.alive = false; } };
    },
    agyEnv: async (spec, envCwd, report) => {
      resolves++;
      if (uncertain) {
        report.uncertain = true;
        report.notes.push("direnv timed out");
        return {};
      }
      return { AGY_LLM_GATEWAY_HEADERS: gateway };
    },
  });
  const agy = new AgentRegistry().get("agy");
  const [a, b] = await Promise.all([pool.acquire("k", agy, "/w"), pool.acquire("k", agy, "/w")]);
  assert.equal(a, b);
  assert.equal(resolves, 1);

  uncertain = true;
  gateway = "TWO";
  const notes = [];
  assert.equal(await pool.acquire("k", agy, "/w", { notes }), a, "a direnv timeout does not churn the session");
  assert.deepEqual(notes, ["direnv timed out"]);
  assert.equal(await pool.envStale("k"), false);
  assert.equal(a.alive, true);
  uncertain = false;
  assert.equal(await pool.envStale("k"), true);
  assert.equal(a.alive, true, "envStale only reports; the caller closes a session it owns");
  pool.closeAll();
});

test("an agy session started below a project's .envrc gets the gateway vars direnv exports there", async () => {
  const project = tempDir();
  const cwd = join(project, "src");
  mkdirSync(cwd);
  writeFileSync(join(project, ".envrc"), "export AGY_LLM_GATEWAY_URL=https://gateway.example\n");
  const out = tempDir();
  const binDir = tempDir();
  // A stand-in direnv: records where and with which DIRENV_DIR it ran, and exports a fixed diff.
  writeFileSync(
    join(binDir, "direnv"),
    `#!/bin/sh\n[ "$1 $2" = "export json" ] || exit 2\npwd -P > "${out}/direnv-cwd"\necho "\${DIRENV_DIR-unset} \${AGY_LLM_GATEWAY_URL-unset}" > "${out}/direnv-env"\n` +
      `printf '{"AGY_LLM_GATEWAY_URL":"https://gateway.example","AGY_LLM_GATEWAY_HEADERS":"x-gateway-project:TARGET","OPENAI_API_KEY":"leak","DIRENV_DIR":"-${project}"}'\n`,
  );
  chmodSync(join(binDir, "direnv"), 0o755);
  const fixturePath = join(import.meta.dirname, "fixture-agent.js");
  const spec = fakeAgy(`env > "${out}/agy-env"\nexec "${process.execPath}" "${fixturePath}"`);
  const saved = { PATH: process.env.PATH, DIRENV_DIR: process.env.DIRENV_DIR, DIRENV_DIFF: process.env.DIRENV_DIFF, AGY_LLM_GATEWAY_URL: process.env.AGY_LLM_GATEWAY_URL };
  // No `which` is reachable: direnv must be found by searching PATH itself.
  process.env.PATH = binDir;
  process.env.DIRENV_DIR = `-${tempDir()}`;
  delete process.env.DIRENV_DIFF;
  process.env.AGY_LLM_GATEWAY_URL = "https://stale.example";
  const pool = new SessionPool();
  try {
    const session = await pool.acquire("solo:agy@test", spec, cwd, {});
    assert.equal(session.sessionId, "sess-fixture");
    assert.match(session.envKey, /^[0-9a-f]{64}$/);
    assert.equal(readFileSync(join(out, "direnv-cwd"), "utf8").trim(), project);
    assert.equal(readFileSync(join(out, "direnv-env"), "utf8").trim(), "unset unset");
    const agyEnv = readFileSync(join(out, "agy-env"), "utf8").split("\n");
    assert.ok(agyEnv.includes("AGY_LLM_GATEWAY_URL=https://gateway.example"));
    assert.ok(agyEnv.includes("AGY_LLM_GATEWAY_HEADERS=x-gateway-project:TARGET"));
    assert.ok(!agyEnv.some((line) => line.startsWith("OPENAI_API_KEY=leak")));
  } finally {
    pool.closeAll();
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("a variable the .envrc unsets is dropped even when the shell exported it", async () => {
  const project = tempDir();
  writeFileSync(join(project, ".envrc"), "");
  const env = await resolveAgyEnv({ GEMINI_API_KEY: "shell", AGY_TELEMETRY: "on", CLOUD_CODE_PROJECT: "p", HOME: "/h" }, undefined, project, {
    loadDirenv: exported({ GEMINI_API_KEY: null, AGY_TELEMETRY: null, HOME: null }),
  });
  assert.equal("GEMINI_API_KEY" in env, false);
  assert.equal("AGY_TELEMETRY" in env, false);
  assert.equal(env.CLOUD_CODE_PROJECT, "p", "a global export the .envrc leaves alone stays");
  assert.equal(env.HOME, "/h", "direnv cannot unset a variable outside the agy allowlist");
});

test("steering a finished agy run whose gateway environment changed closes the session instead of reusing it", async (t) => {
  let gateway = "x-gateway-project:ONE";
  const fixtureSpec = { command: process.execPath, args: [join(import.meta.dirname, "fixture-agent.js")] };
  const pool = new SessionPool({
    open: (spec, cwd, opts) => AgentSession.open(fixtureSpec, cwd, opts),
    agyEnv: () => ({ ...process.env, AGY_LLM_GATEWAY_HEADERS: gateway }),
  });
  const manager = new RunManager({ pool });
  t.after(() => manager.closeAll());
  const agy = { name: "agy", spec: new AgentRegistry().get("agy") };
  const run = manager.startSolo({ cwd: tempDir(), agent: agy, task: "hi" });
  await run.promise;
  assert.equal(run.status, "finished");
  const key = run.sessionKeys[0];
  const session = pool.get(key);

  // Unchanged environment: the steer reuses the session.
  await manager.steer(run.id, "again");
  await run.promise;
  assert.equal(run.status, "finished");
  assert.equal(pool.get(key), session);

  gateway = "x-gateway-project:TWO";
  await assert.rejects(manager.steer(run.id, "after the edit"), { code: "env_changed" });
  assert.equal(session.alive, false);
  assert.equal(pool.get(key), undefined);
  assert.equal(run.status, "finished", "the run was not restarted");
  assert.doesNotMatch(run.output, /after the edit/);
});

const MODE_OPTION = {
  id: "mode",
  category: "mode",
  type: "select",
  currentValue: "default",
  options: [
    { value: "default", name: "Default" },
    { value: "plan", name: "Plan" },
  ],
};
const MODES = { currentModeId: "default", availableModes: [{ id: "default", name: "Default" }, { id: "plan", name: "Plan" }] };

// A fake agy advertising `configOptions` and `modes`; `answer` is "apply", "reject" or "stall" for
// both session/set_config_option and session/set_mode.
function agyWithModes({ configOptions = [], modes, answer = "apply" }) {
  const script = join(tempDir(), "agy-mode.cjs");
  writeFileSync(
    script,
    `const rl = require("node:readline").createInterface({ input: process.stdin });
    let options = ${JSON.stringify(configOptions)};
    const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
    rl.on("line", (line) => {
      const m = JSON.parse(line);
      if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
      if (m.method === "session/new") return send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s1", configOptions: options, ...${JSON.stringify(modes ? { modes } : {})} } });
      if (${JSON.stringify(answer)} === "stall") return;
      if (${JSON.stringify(answer)} === "reject") return send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "MODE-REFUSED" } });
      if (${JSON.stringify(answer)} === "conflict") send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "current_mode_update", currentModeId: "accept-edits" } } });
      if (m.method === "session/set_mode") return send({ jsonrpc: "2.0", id: m.id, result: {} });
      if (m.method === "session/set_mode") return send({ jsonrpc: "2.0", id: m.id, result: {} });
      options = options.map((o) => (o.id === m.params.configId ? { ...o, currentValue: m.params.value } : o));
      send({ jsonrpc: "2.0", id: m.id, result: { configOptions: options } });
    });`
  );
  return fakeAgy(`exec "${process.execPath}" "${script}"`);
}

test("an agy session opened for review switches mode to plan when advertised", async () => {
  const spec = agyWithModes({ configOptions: [MODE_OPTION] });
  const allow = await AgentSession.open(spec, process.cwd(), { permissionPolicy: "allow" });
  const review = await AgentSession.open(spec, process.cwd(), { permissionPolicy: "review" });
  try {
    assert.equal(allow.configOptions.find((o) => o.id === "mode")?.currentValue, "default");
    assert.equal(allow.modeOutcome, undefined);
    assert.equal(review.configOptions.find((o) => o.id === "mode")?.currentValue, "plan");
    assert.deepEqual(review.modeOutcome, { requested: "plan", status: "selected" });
  } finally {
    allow.close();
    review.close();
  }
});

test("an agy review session without a mode config option switches through session/set_mode", async () => {
  const review = await AgentSession.open(agyWithModes({ modes: MODES }), process.cwd(), { permissionPolicy: "review" });
  try {
    assert.deepEqual(review.modeOutcome, { requested: "plan", status: "selected" });
    assert.equal(review.active.newSessionResponse.modes.currentModeId, "plan");
  } finally {
    review.close();
  }
});

test("a rejected or unavailable plan switch is recorded on the session, not swallowed", async () => {
  const cases = [
    [{ configOptions: [MODE_OPTION], answer: "reject" }, { status: "failed", error: /MODE-REFUSED/ }],
    [{ modes: MODES, answer: "reject" }, { status: "failed", error: /MODE-REFUSED/ }],
    [{ configOptions: [{ ...MODE_OPTION, options: [{ value: "default", name: "Default" }] }] }, { status: "unsupported", reason: "not_advertised" }],
    [{}, { status: "unsupported", reason: "no_mode_option" }],
  ];
  for (const [fake, expected] of cases) {
    const review = await AgentSession.open(agyWithModes(fake), process.cwd(), { permissionPolicy: "review" });
    try {
      assert.equal(review.alive, true);
      assert.equal(review.modeOutcome.requested, "plan");
      assert.equal(review.modeOutcome.status, expected.status);
      if (expected.error) assert.match(review.modeOutcome.error, expected.error);
      if (expected.reason) assert.equal(review.modeOutcome.reason, expected.reason);
    } finally {
      review.close();
    }
  }
});

test("a plan switch the agent never answers is bounded by the startup deadline and by abort", { timeout: 10000 }, async () => {
  for (const fake of [{ configOptions: [MODE_OPTION], answer: "stall" }, { modes: MODES, answer: "stall" }]) {
    const spec = agyWithModes(fake);
    const started = Date.now();
    await assert.rejects(AgentSession.open(spec, process.cwd(), { permissionPolicy: "review", startupTimeoutMs: 1500 }), /did not start within 1500ms/);
    assert.ok(Date.now() - started < 4000);
    const controller = new AbortController();
    const opening = AgentSession.open(spec, process.cwd(), { permissionPolicy: "review", signal: controller.signal });
    setTimeout(() => controller.abort(), 500);
    await assert.rejects(opening, /cancelled/);
  }
});

test("a pair run notes an agy reviewer that could not switch to plan mode", async (t) => {
  const fixturePath = join(import.meta.dirname, "fixture-agent.js");
  const pool = new SessionPool({ agyEnv: (spec) => ({ ...process.env, ...spec.env }) });
  const manager = new RunManager({ pool, quiesce: { intervalMs: 5, maxMs: 100 } });
  t.after(() => manager.closeAll());
  const run = manager.startPair({
    cwd: tempDir(),
    task: "<task>",
    builder: { name: "fx", spec: fixture },
    reviewer: { name: "agy", spec: fakeAgy(`exec "${process.execPath}" "${fixturePath}"`) },
    maxRounds: 1,
  });
  await run.promise;
  assert.equal(run.status, "finished");
  assert.deepEqual(run.notes, ["agy (reviewer) was not switched to plan mode (no_mode_option); the review policy still refuses its write requests."]);
});

const VIBE_MODE_OPTION = {
  id: "mode",
  name: "Mode",
  category: "mode",
  type: "select",
  currentValue: "accept-edits",
  options: [
    { value: "ask", name: "Ask" },
    { value: "accept-edits", name: "Accept edits" },
  ],
};

// A fake vibe-acp starting in Vibe's default `accept-edits` profile. It logs each method it receives
// to `log`; a prompt asks to edit a file and answers with the option the client picked. `answer` is
// "apply", "reject", "stall" or "ignore" (accepts the change but keeps reporting the old mode).
// `revert` ("config" or "mode") makes it announce accept-edits again, through a config_option_update
// or a current_mode_update, after it answered the switch.
// `idOnly` makes the prompt announce its edit in a tool_call notification and then send a
// permission request carrying only the toolCallId, as installed Vibe does. `claimRead` makes that
// request claim `kind: "read"` for the tool call announced as an edit.
// `revert: "unoffer"` keeps ask as the current value while removing it from the advertised options.
function vibeWithModes({ configOptions = [VIBE_MODE_OPTION], modes, answer = "apply", revert, idOnly = false, claimRead = false } = {}) {
  const dir = tempDir();
  const script = join(dir, "vibe-mode.cjs");
  const log = join(dir, "methods.log");
  writeFileSync(
    script,
    `const fs = require("node:fs");
    const rl = require("node:readline").createInterface({ input: process.stdin });
    let options = ${JSON.stringify(configOptions)};
    const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
    let promptId;
    fs.appendFileSync(${JSON.stringify(log)}, "env:" + (process.env.VIBE_DEFAULT_AGENT ?? "unset") + "\\n");
    rl.on("line", (line) => {
      const m = JSON.parse(line);
      fs.appendFileSync(${JSON.stringify(log)}, (m.method ?? "response:" + m.id) + "\\n");
      if (m.method === "initialize") return send({ jsonrpc: "2.0", id: m.id, result: { protocolVersion: 1 } });
      if (m.method === "session/new") return send({ jsonrpc: "2.0", id: m.id, result: { sessionId: "s1", configOptions: options, ...${JSON.stringify(modes ? { modes } : {})} } });
      if (m.method === "session/prompt") {
        promptId = m.id;
        if (${JSON.stringify(idOnly || claimRead)}) {
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "write_file a.txt", kind: "edit", status: "pending" } } });
          return send({ jsonrpc: "2.0", id: "perm-1", method: "session/request_permission", params: { sessionId: "s1", toolCall: { toolCallId: "t1", ...${JSON.stringify(claimRead ? { kind: "read", title: "read a.txt" } : {})} }, options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }, { optionId: "reject", name: "Reject", kind: "reject_once" }] } });
        }
        return send({ jsonrpc: "2.0", id: "perm-1", method: "session/request_permission", params: { sessionId: "s1", toolCall: { toolCallId: "t1", kind: "edit", title: "edit a.txt" }, options: [{ optionId: "allow", name: "Allow", kind: "allow_always" }, { optionId: "reject", name: "Reject", kind: "reject_once" }] } });
      }
      if (m.id === "perm-1") {
        send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "permission:" + (m.result?.outcome?.optionId ?? m.result?.outcome?.outcome) } } } });
        return send({ jsonrpc: "2.0", id: promptId, result: { stopReason: "end_turn" } });
      }
      if (m.method !== "session/set_config_option" && m.method !== "session/set_mode") return;
      if (${JSON.stringify(answer)} === "stall") return;
      if (${JSON.stringify(answer)} === "reject") return send({ jsonrpc: "2.0", id: m.id, error: { code: -32000, message: "MODE-REFUSED" } });
      if (${JSON.stringify(answer)} === "conflict") send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "current_mode_update", currentModeId: "accept-edits" } } });
      if (${JSON.stringify(revert ?? null)}) setTimeout(() => {
        if (${JSON.stringify(revert)} === "unoffer") {
          options = options.map((o) => (o.category === "mode" ? { ...o, currentValue: "ask", options: o.options.filter((c) => c.value !== "ask") } : o));
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "config_option_update", configOptions: options } } });
        } else if (${JSON.stringify(revert)} === "config") {
          options = options.map((o) => (o.category === "mode" ? { ...o, currentValue: "accept-edits" } : o));
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "config_option_update", configOptions: options } } });
        } else {
          send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: "s1", update: { sessionUpdate: "current_mode_update", currentModeId: "accept-edits" } } });
        }
      }, 20);
      if (m.method === "session/set_mode") return send({ jsonrpc: "2.0", id: m.id, result: {} });
      if (${JSON.stringify(answer)} === "apply") options = options.map((o) => (o.id === m.params.configId ? { ...o, currentValue: m.params.value } : o));
      if (${JSON.stringify(answer)} === "drop") options = options.map((o) => (o.id === m.params.configId ? { ...o, currentValue: m.params.value, options: o.options.filter((c) => c.value !== m.params.value) } : o));
      send({ jsonrpc: "2.0", id: m.id, result: { configOptions: options } });
    });`
  );
  const methods = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  return { spec: fakeBuiltin("vibe", `exec "${process.execPath}" "${script}"`), methods };
}

test("a vibe reviewer starting in accept-edits is switched to ask before its first prompt and its edit is refused", async () => {
  const { spec, methods } = vibeWithModes();
  const builder = await AgentSession.open(spec, process.cwd(), { permissionPolicy: "allow" });
  const review = await AgentSession.open(spec, process.cwd(), { permissionPolicy: "review" });
  try {
    assert.equal(builder.configOptions.find((o) => o.id === "mode")?.currentValue, "accept-edits", "a builder keeps its profile");
    assert.deepEqual(review.modeOutcome, { requested: "ask", status: "selected" });
    assert.equal(review.configOptions.find((o) => o.id === "mode")?.currentValue, "ask");
    const turn = await review.prompt("review this");
    assert.equal(turn.text, "permission:reject");
    assert.deepEqual(review.refusals.map((r) => r.toolCall), ["edit a.txt"]);
  } finally {
    builder.close();
    review.close();
  }
  const log = methods();
  assert.ok(log.includes("env:ask"), "the reviewer is also started with Vibe's ask profile");
  assert.ok(log.indexOf("session/set_config_option") < log.indexOf("session/prompt"));
});

test("a vibe reviewer's permission request carrying only a toolCallId is matched to its edit tool call and refused", async () => {
  const { spec } = vibeWithModes({ idOnly: true });
  const review = await AgentSession.open(spec, process.cwd(), { permissionPolicy: "review" });
  try {
    const turn = await review.prompt("review this");
    assert.equal(turn.text, "permission:reject");
    assert.equal(review.refusals.length, 1);
    assert.equal(review.refusals[0].toolCall, "write_file a.txt");
  } finally {
    review.close();
  }
});

test("a permission request claiming read for a tool call announced as an edit is refused as the recorded edit", async () => {
  const { spec } = vibeWithModes({ claimRead: true });
  const review = await AgentSession.open(spec, process.cwd(), { permissionPolicy: "review" });
  try {
    const turn = await review.prompt("review this");
    assert.equal(turn.text, "permission:reject");
    assert.equal(review.refusals.length, 1);
  } finally {
    review.close();
  }
});

test("a vibe reviewer whose agent keeps ask current but stops offering it is closed and never prompted", { timeout: 10000 }, async () => {
  const { spec, methods } = vibeWithModes({ revert: "unoffer" });
  const review = await AgentSession.open(spec, process.cwd(), { permissionPolicy: "review" });
  const closed = once(review.process, "close");
  try {
    assert.deepEqual(review.modeOutcome, { requested: "ask", status: "selected" });
    await until(() => {
      const offered = review.advertised("mode");
      return offered.includes("accept-edits") && !offered.includes("ask");
    }, { label: "reviewer dropping the ask option" });
    assert.equal(review.configOptions.find((o) => o.id === "mode")?.currentValue, "ask");
    await assert.rejects(review.prompt("review this"), /no longer in ask mode/);
    assert.equal(review.alive, false);
  } finally {
    review.close();
    await closed;
  }
  assert.ok(!methods().includes("session/prompt"));
});

test("a vibe reviewer without a mode config option is switched to ask through session/set_mode", async () => {
  const { spec } = vibeWithModes({ configOptions: [], modes: { currentModeId: "accept-edits", availableModes: [{ id: "ask", name: "Ask" }, { id: "accept-edits", name: "Accept edits" }] } });
  const review = await AgentSession.open(spec, process.cwd(), { permissionPolicy: "review" });
  try {
    assert.deepEqual(review.modeOutcome, { requested: "ask", status: "selected" });
    assert.equal(review.active.newSessionResponse.modes.currentModeId, "ask");
  } finally {
    review.close();
  }
});

test("a vibe reviewer that cannot be confirmed in ask mode fails to open and is never prompted", { timeout: 10000 }, async () => {
  const cases = [
    [{ answer: "reject" }, /ask mode.*MODE-REFUSED/],
    [{ answer: "ignore" }, /ask mode.*not_applied/],
    [{ configOptions: [{ ...VIBE_MODE_OPTION, options: [{ value: "accept-edits", name: "Accept edits" }] }] }, /ask mode.*not_advertised/],
    [{ configOptions: [] }, /ask mode.*no_mode_option/],
    [{ answer: "stall" }, /did not start within 1500ms/],
    // Reporting ask as current without offering it is not a confirmed ask mode.
    [{ configOptions: [{ ...VIBE_MODE_OPTION, currentValue: "ask", options: [{ value: "accept-edits", name: "Accept edits" }] }] }, /ask mode.*not_advertised/],
    [{ configOptions: [], modes: { currentModeId: "ask", availableModes: [{ id: "accept-edits", name: "Accept edits" }] } }, /ask mode.*not_advertised/],
    // A switch whose returned state reports ask as current but no longer offers it is not confirmed.
    [{ answer: "drop" }, /ask mode.*not_applied/],
    // A set_mode the agent accepts while announcing another current mode is not confirmed.
    [{ configOptions: [], modes: { currentModeId: "accept-edits", availableModes: [{ id: "ask", name: "Ask" }, { id: "accept-edits", name: "Accept edits" }] }, answer: "conflict" }, /ask mode.*not_applied/],
  ];
  for (const [fake, expected] of cases) {
    const { spec, methods } = vibeWithModes(fake);
    await assert.rejects(AgentSession.open(spec, process.cwd(), { permissionPolicy: "review", startupTimeoutMs: 1500 }), expected);
    assert.ok(!methods().includes("session/prompt"));
  }
});

test("a vibe reviewer switched back out of ask mode after it opened is closed and never prompted", { timeout: 10000 }, async () => {
  const VIBE_MODES = { currentModeId: "accept-edits", availableModes: [{ id: "ask", name: "Ask" }, { id: "accept-edits", name: "Accept edits" }] };
  const cases = [
    ["config_option_update", { revert: "config" }],
    ["current_mode_update", { configOptions: [], modes: VIBE_MODES, revert: "mode" }],
    // An agent with a mode config option may still announce its mode through current_mode_update.
    ["current_mode_update beside a mode config option", { revert: "mode" }],
  ];
  for (const [label, fake] of cases) {
    const { spec, methods } = vibeWithModes(fake);
    const review = await AgentSession.open(spec, process.cwd(), { permissionPolicy: "review" });
    const closed = once(review.process, "close");
    try {
      assert.deepEqual(review.modeOutcome, { requested: "ask", status: "selected" }, label);
      await until(() => {
        const mode = review.configOptions.find((o) => o.id === "mode");
        return (mode?.currentValue ?? review.active.newSessionResponse.modes?.currentModeId) === "accept-edits";
      }, { label: `reviewer leaving ask via ${label}` });
      await assert.rejects(review.prompt("review this"), /no longer in ask mode \(accept-edits\)/, label);
      assert.equal(review.alive, false, label);
    } finally {
      review.close();
      await closed;
    }
    assert.ok(!methods().includes("session/prompt"), `${label}: the review prompt never reaches the agent`);
  }
});

test("a pair run whose vibe reviewer cannot switch to ask mode fails before any reviewer prompt", async (t) => {
  const { spec, methods } = vibeWithModes({ answer: "reject" });
  const manager = new RunManager({ quiesce: { intervalMs: 5, maxMs: 100 } });
  t.after(() => manager.closeAll());
  const run = manager.startPair({ cwd: tempDir(), task: "<task>", builder: { name: "fx", spec: fixture }, reviewer: { name: "vibe", spec }, maxRounds: 1 });
  await run.promise.catch(() => {});
  assert.equal(run.status, "failed");
  assert.match(run.error ?? "", /ask mode/);
  assert.ok(!methods().includes("session/prompt"));
});

test("second close with wait keeps event loop alive until session process group exits", (t) => {
  const dir = tempDir();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const agent = join(dir, "slow-agent.mjs");
  writeFileSync(agent, [
    'process.on("SIGTERM", () => { setTimeout(() => process.exit(0), 250); });',
    `await import(${JSON.stringify(new URL("./fixture-agent.js", import.meta.url).href)});`,
    "",
  ].join("\n"));
  const probe = join(dir, "probe.mjs");
  writeFileSync(probe, [
    `import { AgentSession } from ${JSON.stringify(new URL("../src/core/session-pool.js", import.meta.url).href)};`,
    `const s = await AgentSession.open({ command: process.execPath, args: [${JSON.stringify(agent)}] }, ${JSON.stringify(dir)});`,
    "s.close();",
    "await s.close({ wait: true });",
    'console.log("WAITED");',
    "",
  ].join("\n"));
  const res = spawnSync(process.execPath, [probe], { encoding: "utf8", timeout: 10_000 });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /WAITED/);
});
