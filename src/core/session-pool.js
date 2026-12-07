import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, existsSync, statSync } from "node:fs";
import { basename, delimiter, dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { inflateSync } from "node:zlib";
import * as acp from "@agentclientprotocol/sdk";
import { DETACHED, killGroup, terminateGroup, trackGroup } from "./process-group.js";
import { canonicalDir } from "./paths.js";

export const CLIENT_INFO = Object.freeze({ name: "pi-dispatch", version: "0.2.0" });

const WRITE_KINDS = new Set(["edit", "delete", "move"]);
// Tool kinds a reviewer may run. Any other kind, a missing one included, is refused under review.
const REVIEW_SAFE_KINDS = new Set(["read", "search", "think", "fetch", "execute"]);
const STDERR_TAIL = 4096;
export const DEFAULT_STARTUP_TIMEOUT_MS = 120_000;
export const DEFAULT_CONFIG_TIMEOUT_MS = 30_000;
const AGY_EXIT_GRACE_MS = 300;

// Rejects when `promise` outlives `timeoutMs` or `signal` aborts. The request itself may still be
// pending in the agent, so a caller must treat the setting it changes as unknown.
function bounded(promise, { signal, timeoutMs, label }) {
  promise.catch(() => {});
  let timer;
  let onAbort;
  const limit = new Promise((_, reject) => {
    onAbort = () => reject(Object.assign(new Error(`${label} was cancelled`), { code: "cancelled" }));
    if (signal?.aborted) return onAbort();
    timer = setTimeout(() => reject(Object.assign(new Error(`${label} got no answer within ${timeoutMs}ms`), { code: "config_timeout" })), timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([promise, limit]).finally(() => {
    clearTimeout(timer);
    signal?.removeEventListener("abort", onAbort);
  });
}

export function commandOnPath(name, pathVar = process.env.PATH) {
  for (const dir of (pathVar ?? "").split(delimiter)) {
    if (!dir) continue;
    const file = join(dir, name);
    try {
      accessSync(file, constants.X_OK);
      if (statSync(file).isFile()) return file;
    } catch {}
  }
  return undefined;
}

// agy before 1.5.0 has no `acp` subcommand: it exits 2 with `Error: unexpected argument "acp".` on stderr.
// Only this hint reaches the error; the stderr text itself is not echoed.
function startupExit(spec, code, stderr) {
  const base = `Agent '${spec.command}' exited during startup (code ${code})`;
  if (basename(spec.command) === "agy" && /unexpected argument "acp"/.test(stderr)) {
    return { tooOld: true, error: new Error(`${base}: this agy has no 'acp' subcommand. The agy agent needs agy >= 1.5.0; update agy and try again.`) };
  }
  return { tooOld: false, error: new Error(base) };
}

const INSTALL_HINTS = Object.freeze({
  "claude-agent-acp": "install the npm package @agentclientprotocol/claude-agent-acp",
  "codex-acp": "install the npm package @agentclientprotocol/codex-acp",
  "pi-acp": "install the npm package pi-acp",
  agy: "install agy >= 1.5.0 (the agy agent runs `agy acp`)",
  goose: "install the Goose CLI",
  "vibe-acp": "install Mistral Vibe (it ships vibe-acp)",
});

function spawnFailure(spec, cwd, err) {
  const base = `Cannot start agent '${spec.command}': ${err.message}`;
  // WARN: spawn also reports ENOENT for a missing cwd; the command is to blame only when cwd exists.
  if (err.code !== "ENOENT" || !existsSync(cwd)) return new Error(base);
  const name = basename(spec.command);
  const hint = Object.hasOwn(INSTALL_HINTS, name) ? INSTALL_HINTS[name] : undefined;
  const how = hint ? `; ${hint} and put it on PATH` : "";
  return new Error(`${base}. The command '${spec.command}' was not found${how}. The harness does not install or update agent adapters.`);
}

export function optionByCategory(configOptions, category) {
  return (configOptions ?? []).find((option) => option.category === category) ?? null;
}

// The choices of a select option. ACP lets an agent list them flat or in groups.
export function selectChoices(option) {
  return (option?.options ?? []).flatMap((entry) => (Array.isArray(entry?.options) ? entry.options : [entry])).filter((c) => typeof c?.value === "string");
}

export function advertisedValues(option) {
  return selectChoices(option).map((choice) => choice.value);
}

// The model option: category "model", or, from an agent that sets no category, the select with id "model".
export function modelOption(configOptions) {
  return optionByCategory(configOptions, "model") ?? (configOptions ?? []).find((o) => o.id === "model" && o.type === "select") ?? null;
}

function choiceView(choice) {
  if (!choice) return null;
  return { value: choice.value, ...(choice.name ? { name: choice.name } : {}), ...(choice.description ? { description: choice.description } : {}) };
}

// The `/`-separated path of a model id, lowercased, with blanks around separators and empty
// segments dropped. A namespace segment with inner whitespace makes the text a display name, so a
// `/` in "Opus 5.5 / 1M" is not a namespace separator; a blank in the last segment alone does not,
// so "bedrock/anthropic/Opus 5.5 [1M]" keeps its route.
function idSegments(text) {
  const t = String(text).toLowerCase().trim();
  if (!t.includes("/")) return [t];
  const segments = t.split("/").map((s) => s.trim()).filter(Boolean);
  return segments.slice(0, -1).some((s) => /\s/.test(s)) ? [t] : segments;
}

// Spellings of one model id compare equal: case, any `gateway/provider/` namespace path, a Bedrock-style
// `[region.]vendor.` prefix and `:N` revision, a `claude-` or `gpt-` prefix, dots or spaces between
// parts. A `[1m]`-style suffix stays significant. Exact ids are matched before this key is used.
function modelKey(text) {
  return (idSegments(text).at(-1) ?? "")
    .replace(/^(?:[a-z]{2,6}\.)?(?:anthropic|openai|gemini|xai)\./, "")
    .replace(/-v\d+:\d+(?=\[|$)/, "")
    .replace(/[^a-z0-9[\]]+/g, "-")
    .replace(/-+\[/g, "[")
    .replace(/^(?:claude|gpt)-/, "")
    .replace(/^-+|-+$/g, "");
}

// A namespaced request names a route: its namespace must end the value's namespace, so
// `bedrock/anthropic/x` selects neither `openrouter/anthropic/x` nor an unnamespaced `x`.
function sameRoute(want, value) {
  const have = idSegments(value).slice(0, -1);
  return want.length <= have.length && want.every((s, i) => s === have[have.length - want.length + i]);
}

const LEGACY_RE = /\blegacy\b/i;

// Matches `requested` against advertised choices in tiers: exact value, name, description, then the
// same spelled loosely (`claude-opus-5-5` = `Opus 5.5`), then a value whose trailing whole segments
// are the request (`hydrogen` = `gemini-4-hydrogen`). A value never matches when it adds a version,
// size or variant segment after the request: `gpt-6.1-sol` is not `gpt-6.1-sol-mini`. The first tier
// with any match decides; several distinct values there are ambiguous unless one is current or all
// but one are described as legacy. A name outranks a description, so `opus` named "Opus 5.5" wins
// over `default` described as "Opus 5.5".
export function matchModel(choices, requested, current) {
  const path = idSegments(requested);
  const req = path.join("/");
  const namespace = path.slice(0, -1);
  const key = modelKey(requested);
  const is = (field, test) => (c) => typeof c[field] === "string" && c[field].trim() !== "" && test(c[field]);
  const exact = (f) => idSegments(f).join("/") === req;
  const loose = (f) => key !== "" && modelKey(f) === key;
  const tail = (f) => key !== "" && modelKey(f).endsWith(`-${key}`);
  // Every tier, an exact name included, must keep a namespaced request on its route and its model:
  // the value's last segment must be the requested one, so a name or a suffix never adds a variant.
  const pathed = namespace.length > 0;
  const routed = (test) => (c) => typeof c.value === "string" && sameRoute(namespace, c.value) && (!pathed || modelKey(c.value) === key) && test(c);
  const tiers = [
    ["value", routed(is("value", exact))],
    ["name", routed(is("name", exact))],
    ["description", routed(is("description", exact))],
    ["normalized_name", routed((c) => is("value", loose)(c) || is("name", loose)(c))],
    ["normalized_description", routed(is("description", loose))],
    ["suffix", routed(is("value", tail))],
  ];
  for (const [via, test] of tiers) {
    const hits = choices.filter(test);
    const values = [...new Set(hits.map((c) => c.value))];
    if (values.length === 1) return { match: hits[0], via };
    if (values.length > 1) {
      const currentHit = hits.find((c) => c.value === current);
      if (currentHit) return { match: currentHit, via, alsoMatched: values.filter((v) => v !== current) };
      const active = hits.filter((c) => !LEGACY_RE.test(`${c.description ?? ""} ${c.name ?? ""}`));
      if (new Set(active.map((c) => c.value)).size === 1) return { match: active[0], via: `${via}_active`, alsoMatched: values.filter((v) => v !== active[0].value) };
      return { ambiguous: values.map((v) => hits.find((c) => c.value === v)), via };
    }
  }
  return {};
}

export class TurnBusyError extends Error {
  constructor(generation) {
    super(`A turn (generation ${generation}) is already running on this session`);
    this.code = "turn_busy";
  }
}

// Picks a permission option. "review" allows only known non-writing kinds and refuses the rest,
// including a request whose kind is missing or unknown (soft write refusal, fail closed).
export function choosePermission(policy, request) {
  const options = request?.options ?? [];
  const kind = request?.toolCall?.kind;
  const refuse = policy === "review" && !REVIEW_SAFE_KINDS.has(kind);
  const wanted = refuse ? ["reject_once", "reject_always"] : ["allow_once", "allow_always"];
  const option = options.find((o) => wanted.includes(o.kind)) ?? (refuse ? undefined : options[0]);
  return { refused: refuse, outcome: option ? { outcome: "selected", optionId: option.optionId } : { outcome: "cancelled" } };
}

// The variables that configure agy's provider, gateway and credentials.
const AGY_ENV_RE = /^(?:AGY_|GOOGLE_GEMINI_|GEMINI_|CLOUD_CODE_)/;
const DIRENV_TIMEOUT_MS = 10_000;
const DIRENV_MAX_OUTPUT = 16 * 1024 * 1024;

function findEnvrcDir(startDir) {
  let dir;
  try {
    dir = canonicalDir(startDir);
  } catch {
    return null;
  }
  for (;;) {
    if (existsSync(join(dir, ".envrc"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

// Runs `direnv export json` in `dir` from `env` without its direnv state. Resolves to { ok: true, env }
// with the variables direnv changes (null for one it unsets), or { ok: false, reason, detail } with
// reason "unavailable", "blocked", "timeout" or "failed".
export function defaultDirenvExport(dir, env, { timeoutMs = DIRENV_TIMEOUT_MS } = {}) {
  const direnv = commandOnPath("direnv", env.PATH);
  if (!direnv) return Promise.resolve({ ok: false, reason: "unavailable", detail: "direnv is not on PATH" });
  const clean = Object.fromEntries(Object.entries(env).filter(([k, v]) => typeof v === "string" && !k.startsWith("DIRENV_")));
  return new Promise((resolve) => {
    let settled = false;
    const settle = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    // Own process group, so the deadline also kills what the .envrc started (nix, a slow hook).
    const child = spawn(direnv, ["export", "json"], { cwd: dir, env: clean, stdio: ["ignore", "pipe", "pipe"], detached: DETACHED });
    // WARN: the deadline settles on its own and SIGKILLs: a direnv that ignores SIGTERM, or a
    // descendant holding its output open, must not delay acquire, steer or cancel.
    const timer = setTimeout(() => {
      killGroup(child);
      settle({ ok: false, reason: "timeout", detail: `direnv export did not finish within ${timeoutMs}ms` });
    }, timeoutMs);
    let stdout = "";
    let stderr = "";
    // A streaming decoder: a UTF-8 character split across two chunks must not become U+FFFD.
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => {
      stdout += d;
      if (stdout.length > DIRENV_MAX_OUTPUT) {
        killGroup(child);
        settle({ ok: false, reason: "failed", detail: "direnv export printed too much output" });
      }
    });
    child.stderr.on("data", (d) => {
      stderr = (stderr + d).slice(-STDERR_TAIL);
    });
    child.on("error", (err) => settle({ ok: false, reason: "failed", detail: `direnv export failed (${err.code ?? err.message})` }));
    child.on("close", (code, sig) => {
      if (code !== 0 && /is blocked/.test(stderr)) return settle({ ok: false, reason: "blocked", detail: `run \`direnv allow\` in ${dir}` });
      if (code !== 0) return settle({ ok: false, reason: "failed", detail: `direnv export failed (${code ?? sig})` });
      if (!stdout.trim()) return settle({ ok: true, env: {} });
      try {
        const parsed = JSON.parse(stdout);
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return settle({ ok: true, env: parsed });
      } catch {}
      settle({ ok: false, reason: "failed", detail: "direnv export printed no JSON object" });
    });
  });
}

// direnv's DIRENV_DIFF: base64url of zlib-compressed JSON, `p` holding the values before the load and
// `n` those after it. Null when absent or unreadable.
function decodeDirenvDiff(value) {
  if (typeof value !== "string" || !value) return null;
  try {
    const diff = JSON.parse(inflateSync(Buffer.from(value, "base64url")).toString("utf8"));
    if (diff && typeof diff === "object") return { prev: diff.p ?? {}, next: diff.n ?? {} };
  } catch {}
  return null;
}

// The agy variables of `env` as they were before the direnv load Pi inherited. Without a readable
// DIRENV_DIFF the load cannot be told apart from global exports, so every agy variable goes.
function withoutInheritedDirenv(env) {
  const out = { ...env };
  const diff = decodeDirenvDiff(env.DIRENV_DIFF);
  const keys = diff ? [...Object.keys(diff.prev), ...Object.keys(diff.next)] : Object.keys(out);
  for (const key of keys) {
    if (!AGY_ENV_RE.test(key)) continue;
    if (diff && typeof diff.prev[key] === "string") out[key] = diff.prev[key];
    else delete out[key];
  }
  return out;
}

function direnvOrigin(env) {
  const raw = typeof env.DIRENV_DIR === "string" && env.DIRENV_DIR.startsWith("-") ? env.DIRENV_DIR.slice(1) : null;
  if (!raw) return null;
  try {
    return canonicalDir(raw);
  } catch {
    return raw;
  }
}

const DIRENV_REASONS = {
  unavailable: (dir) => `direnv is not on PATH, so ${dir}/.envrc was not loaded for agy`,
  blocked: (dir) => `${dir}/.envrc is blocked by direnv, so agy runs without its variables`,
  timeout: (dir) => `direnv export in ${dir} timed out, so agy runs without that .envrc's variables`,
  failed: (dir) => `direnv export in ${dir} failed, so agy runs without that .envrc's variables`,
};

// agy's environment for a run in `envCwd`: Pi's environment, the agy variables of the nearest
// .envrc through direnv, then `specEnv`. agy variables a direnv load in Pi's own shell added are
// undone first, so another project's gateway or key never reaches this one; global exports stay.
// `report.notes` receives a line for each direnv problem and `report.problems` its
// { reason, dir, detail }; `report.uncertain` is set when the result may differ on a retry (a
// timeout or an unexpected failure).
export async function resolveAgyEnv(baseEnv, specEnv, envCwd, { loadDirenv = defaultDirenvExport, report } = {}) {
  const envrcDir = envCwd ? findEnvrcDir(envCwd) : null;
  const originDir = direnvOrigin(baseEnv);
  const reverted = originDir ? withoutInheritedDirenv(baseEnv) : { ...baseEnv };
  let env = originDir && originDir !== envrcDir ? reverted : { ...baseEnv };
  if (envrcDir) {
    const result = await loadDirenv(envrcDir, reverted);
    if (result?.ok) {
      env = reverted;
      for (const [k, v] of Object.entries(result.env ?? {})) {
        if (!AGY_ENV_RE.test(k)) continue;
        if (typeof v === "string") env[k] = v;
        else if (v === null) delete env[k];
      }
    } else {
      const reason = Object.hasOwn(DIRENV_REASONS, result?.reason) ? result.reason : "failed";
      // Without direnv the inherited load is the best account of this project; a load direnv now
      // refuses or cannot finish is not.
      if (reason !== "unavailable") env = reverted;
      if (report) {
        report.notes?.push(`${DIRENV_REASONS[reason](envrcDir)}${result?.detail ? ` (${result.detail})` : ""}.`);
        report.problems?.push({ reason, dir: envrcDir, detail: result?.detail });
        if (reason === "timeout" || reason === "failed") report.uncertain = true;
      }
    }
  }
  return { ...env, ...(specEnv ?? {}) };
}

const MAX_RECORDED_TOOL_CALLS = 1024;

function recordToolCall(toolCalls, update) {
  const type = update?.sessionUpdate;
  if ((type !== "tool_call" && type !== "tool_call_update") || typeof update.toolCallId !== "string") return;
  const prev = toolCalls.get(update.toolCallId);
  toolCalls.delete(update.toolCallId);
  toolCalls.set(update.toolCallId, { kind: update.kind ?? prev?.kind, title: update.title ?? prev?.title });
  if (toolCalls.size > MAX_RECORDED_TOOL_CALLS) toolCalls.delete(toolCalls.keys().next().value);
}

// The permission request with the kind and title its tool call announced filled in where it has
// none. A recorded write kind wins over a request that claims another kind.
function withRecordedToolCall(toolCalls, params) {
  const toolCall = params?.toolCall;
  const known = typeof toolCall?.toolCallId === "string" ? toolCalls.get(toolCall.toolCallId) : undefined;
  if (!known) return params;
  const kind = WRITE_KINDS.has(known.kind) ? known.kind : (toolCall.kind ?? known.kind);
  return { ...params, toolCall: { ...toolCall, kind, title: toolCall.title ?? known.title } };
}

export const isAgySpec = (spec) => basename(spec?.command ?? "") === "agy";

// The mode a reviewer session is switched to before its first prompt, by agent command. The review
// policy refuses the write requests an agent sends, but an agent whose mode grants edits never sends
// them, so `required` modes must be confirmed or the session does not open. An agy reviewer in
// another mode still sends its requests, so its plan mode is best effort.
// WARN: Vibe's default `accept-edits` profile writes without a permission request, so a Vibe reviewer
// must run in `ask`. It is started with VIBE_DEFAULT_AGENT=ask and its mode is then confirmed.
const REVIEW_MODES = Object.freeze({
  agy: Object.freeze({ mode: "plan", required: false }),
  "vibe-acp": Object.freeze({ mode: "ask", required: true, env: Object.freeze({ VIBE_DEFAULT_AGENT: "ask" }) }),
});

export const reviewModeFor = (spec) => REVIEW_MODES[basename(spec?.command ?? "")] ?? null;
const MODE_CONFIRMED = new Set(["selected", "already_current"]);

// Fingerprints the gateway part of an agy environment, so a pooled agy session is reopened when
// the project's .envrc or its direnv approval changes. Values are hashed, never kept.
export function agyEnvKey(env) {
  const entries = Object.entries(env)
    .filter(([k, v]) => typeof v === "string" && AGY_ENV_RE.test(k))
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return entries.length ? createHash("sha256").update(JSON.stringify(entries)).digest("hex") : "";
}

export class AgentSession {
  #turn = null;
  #closed = false;
  #closing = null;
  #stderr = "";
  #modeUpdates = 0;

  constructor(child, connection, active, state, spec) {
    this.process = child;
    this.connection = connection;
    this.active = active;
    this.state = state;
    this.spec = spec;
    this.generation = 0;
    child.stderr?.on("data", (data) => {
      this.#stderr = (this.#stderr + data.toString()).slice(-STDERR_TAIL);
    });
    child.on("exit", (code, signal) => {
      this.#failTurn(new Error(`Agent process exited (code ${code}, signal ${signal})`));
      // Do not leave the leader's children running after it crashed.
      if (!this.#closed) this.close();
    });
    this.#pump();
  }

  // permissionPolicy: "allow" (builder) or "review" (refuse writes). `signal` aborts a slow startup.
  static async open(spec, cwd, { permissionPolicy = "allow", signal, startupTimeoutMs = DEFAULT_STARTUP_TIMEOUT_MS, mcpServers = [], mcpKey = "", envCwd = cwd, env: resolvedEnv, envKey = "" } = {}) {
    if (signal?.aborted) throw new Error("Session open was cancelled");
    const isAgy = isAgySpec(spec);
    const reviewMode = permissionPolicy === "review" ? reviewModeFor(spec) : null;
    // `env`, when given, is the agent environment already resolved by the pool.
    const env = resolvedEnv ? { ...resolvedEnv } : isAgy ? await resolveAgyEnv(process.env, spec.env, envCwd) : { ...process.env, ...(spec.env ?? {}) };
    if (signal?.aborted) throw new Error("Session open was cancelled");
    // Overrides any inherited or configured profile, such as an auto-approve one.
    Object.assign(env, reviewMode?.env);
    if (mcpServers.length > 0) env.DISABLE_MCP_CONFIG_FILTERING ??= "true";
    env.CODEX_PATH ??= commandOnPath("codex", env.PATH);
    if (!env.CODEX_PATH) delete env.CODEX_PATH;
    const child = spawn(spec.command, [...(spec.args ?? [])], {
      cwd,
      stdio: ["pipe", "pipe", "pipe"],
      env,
      // Own process group so close() can kill the agent and everything it spawned.
      detached: DETACHED,
    });
    trackGroup(child);
    child.stdin.on("error", () => {});
    let startupStderr = "";
    const onStartupStderr = (data) => {
      startupStderr = (startupStderr + data.toString()).slice(-STDERR_TAIL);
    };
    child.stderr.on("data", onStartupStderr);
    let timer;
    let onAbort;
    let handshakeRejected = false;
    const exited = new Promise((resolve) => {
      child.once("exit", (code) => {
        const report = () => resolve(startupExit(spec, code, startupStderr));
        // WARN: `exit` can fire before stderr is drained, so agy waits briefly for its end to see the
        // version hint. Other agents need no stderr and report at once: a descendant may hold it open.
        if (!isAgy || child.stderr.readableEnded) return report();
        child.stderr.once("end", report);
        setTimeout(report, 200).unref();
      });
    });
    const failed = new Promise((_, reject) => {
      child.once("error", (err) => reject(spawnFailure(spec, cwd, err)));
      exited.then((exit) => {
        if (!isAgy || exit.tooOld) return reject(exit.error);
        // An agy that answered with an ACP error and then exited must report that error, so its
        // rejection gets a grace to arrive; the deadline must not replace an exit already seen.
        clearTimeout(timer);
        setTimeout(() => handshakeRejected || reject(exit.error), AGY_EXIT_GRACE_MS).unref();
      });
      timer = setTimeout(() => reject(new Error(`Agent '${spec.command}' did not start within ${startupTimeoutMs}ms`)), startupTimeoutMs);
      onAbort = () => reject(new Error("Session open was cancelled"));
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    failed.catch(() => {});
    const state = { policy: permissionPolicy, refusals: [], toolCalls: new Map() };
    let session;
    try {
      const stream = acp.ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout));
      const app = acp.client(CLIENT_INFO);
      // WARN: registered before the permission handler and recording synchronously, so a tool call
      // announced before its permission request is known when that request is decided. Vibe sends
      // only the toolCallId in the request; its kind and title come from this notification.
      app.onNotification(acp.methods.client.session.update, (c) => {
        recordToolCall(state.toolCalls, c.params?.update);
      });
      app.onRequest(acp.methods.client.session.requestPermission, async (c) => {
        const params = withRecordedToolCall(state.toolCalls, c.params);
        const choice = choosePermission(state.policy, params);
        if (choice.refused) state.refusals.push({ toolCall: params?.toolCall?.title ?? params?.toolCall?.kind ?? params?.toolCall?.toolCallId, at: Date.now() });
        return { outcome: choice.outcome };
      });
      const connection = app.connect(stream);
      const active = await Promise.race([
        (async () => {
          await connection.agent.request(acp.methods.agent.initialize, {
            protocolVersion: acp.PROTOCOL_VERSION,
            clientCapabilities: {},
            clientInfo: CLIENT_INFO,
          });
          const builder = connection.agent.buildSession(cwd);
          for (const server of mcpServers) builder.withMcpServer(server);
          const started = await builder.start();
          // WARN: the agy exit grace keeps the race open, so a response buffered before agy exited can
          // still complete the handshake; a session on a dead process must not open.
          if (isAgy && (child.exitCode !== null || child.signalCode !== null)) throw (await exited).error;
          return started;
        })().catch(async (err) => {
          if (!isAgy) throw err;
          handshakeRejected = true;
          // An agy without `acp` breaks the pipe (EPIPE) before its exit is seen. Give the exit, and
          // its version hint, a short grace; the startup deadline must not replace an error already in hand.
          clearTimeout(timer);
          const exit = await Promise.race([exited, new Promise((r) => setTimeout(r, AGY_EXIT_GRACE_MS, null).unref())]);
          // The version hint is the most specific cause; otherwise an ACP error from agy beats its exit.
          if (exit && (exit.tooOld || !(err instanceof acp.RequestError))) throw exit.error;
          throw err;
        }),
        failed,
      ]);
      session = new AgentSession(child, connection, active, state, spec);
      session.mcpKey = mcpKey;
      session.envKey = envKey;
      // A switch still pending at the startup deadline or abort fails the open, as its mode is then
      // unknown. A required mode not confirmed fails it too, before any prompt can reach the agent.
      if (reviewMode) {
        const outcome = await Promise.race([session.selectMode(reviewMode.mode), failed]);
        session.modeOutcome = outcome;
        if (reviewMode.required && !MODE_CONFIRMED.has(outcome.status)) {
          const why = outcome.error ?? outcome.reason ?? outcome.status;
          throw new Error(`Agent '${spec.command}' could not be confirmed in ${reviewMode.mode} mode for review (${why}); it is not used as a reviewer, as its edits may not reach the review policy.`);
        }
      }
      return session;
    } catch (err) {
      session?.close();
      killGroup(child);
      throw err;
    } finally {
      clearTimeout(timer);
      child.stderr.off("data", onStartupStderr);
      signal?.removeEventListener("abort", onAbort);
    }
  }

  get sessionId() {
    return this.active.sessionId;
  }

  get alive() {
    return !this.#closed && this.process.exitCode === null && this.process.signalCode === null;
  }

  get busy() {
    return this.#turn !== null;
  }

  get stderrTail() {
    return this.#stderr;
  }

  get refusals() {
    return [...this.state.refusals];
  }

  setPermissionPolicy(policy) {
    this.state.policy = policy;
  }

  get configOptions() {
    return this.active.newSessionResponse.configOptions ?? [];
  }

  #option(category) {
    return category === "model" ? modelOption(this.configOptions) : optionByCategory(this.configOptions, category);
  }

  // Models an agent lists only in the pre-config-option `models` field of session/new. This ACP
  // client has no request to change them, so they are reported, never selected.
  get #legacyModels() {
    const models = this.active.newSessionResponse.models;
    if (!Array.isArray(models?.availableModels)) return null;
    const choices = models.availableModels
      .filter((m) => typeof m?.modelId === "string")
      .map((m) => ({ value: m.modelId, name: m.name ?? undefined, description: m.description ?? undefined }));
    return { choices, current: typeof models.currentModelId === "string" ? models.currentModelId : null };
  }

  advertised(category) {
    const fromOptions = advertisedValues(this.#option(category));
    if (fromOptions.length > 0 || category !== "model") return fromOptions;
    return (this.#legacyModels?.choices ?? []).map((c) => c.value);
  }

  async setAdvertised(category, value) {
    const option = this.#option(category);
    if (!option) throw new Error(`Agent advertised no ${category} option`);
    if (!advertisedValues(option).includes(value)) throw new Error(`${value} is not an advertised ${category} value`);
    const response = await this.connection.agent.request(acp.methods.agent.session.setConfigOption, {
      sessionId: this.sessionId,
      configId: option.id ?? option.configId,
      value,
    });
    if (response?.configOptions) this.active.newSessionResponse.configOptions = response.configOptions;
    return response;
  }

  #currentMode() {
    const option = optionByCategory(this.configOptions, "mode");
    if (option) return option.currentValue ?? null;
    return this.active.newSessionResponse.modes?.currentModeId ?? null;
  }

  // A mode the agent reports as current counts only while it still offers that mode.
  #inMode(value) {
    const option = optionByCategory(this.configOptions, "mode");
    if (option) return option.currentValue === value && advertisedValues(option).includes(value);
    const modes = this.active.newSessionResponse.modes;
    return modes?.currentModeId === value && Array.isArray(modes.availableModes) && modes.availableModes.some((m) => m?.id === value);
  }

  // Switches the session mode through a `mode` config option or, from an agent without one, the
  // session/new `modes` state and session/set_mode. Resolves to { requested, status } with status
  // "selected", "already_current", "unsupported" (with `reason`), "not_applied" or "failed" (with `error`).
  async selectMode(value) {
    const base = { requested: value };
    const option = optionByCategory(this.configOptions, "mode");
    const modes = this.active.newSessionResponse.modes;
    try {
      // A mode the agent reports as current but does not offer is not one it confirms.
      if (option) {
        if (!advertisedValues(option).includes(value)) return { ...base, status: "unsupported", reason: "not_advertised" };
        if (option.currentValue === value) return { ...base, status: "already_current" };
        await this.setAdvertised("mode", value);
        // The state the agent returned must both offer the mode and report it as current.
        const after = optionByCategory(this.configOptions, "mode");
        const confirmed = after?.currentValue === value && advertisedValues(after).includes(value);
        return { ...base, status: confirmed ? "selected" : "not_applied" };
      }
      if (Array.isArray(modes?.availableModes)) {
        if (!modes.availableModes.some((m) => m?.id === value)) return { ...base, status: "unsupported", reason: "not_advertised" };
        if (modes.currentModeId === value) return { ...base, status: "already_current" };
        const announced = this.#modeUpdates;
        await this.connection.agent.request(acp.methods.agent.session.setMode, { sessionId: this.sessionId, modeId: value });
        // WARN: a mode update sent before the response may still be queued; let it land first.
        await new Promise((resolve) => setImmediate(resolve));
        // The accepted request sets the mode unless the agent announced one meanwhile; that
        // announcement is then what counts, and is never overwritten here.
        if (this.#modeUpdates === announced) modes.currentModeId = value;
        const confirmed = modes.currentModeId === value && modes.availableModes.some((m) => m?.id === value);
        return { ...base, status: confirmed ? "selected" : "not_applied" };
      }
      return { ...base, status: "unsupported", reason: "no_mode_option" };
    } catch (err) {
      return { ...base, status: "failed", error: err?.message ?? String(err) };
    }
  }

  // What the agent says about its model now: the current choice of its model option (or legacy
  // model list) and, when its usage updates carry one, the model id it last reported running.
  modelState() {
    const option = this.#option("model");
    if (option) {
      const current = selectChoices(option).find((c) => c.value === option.currentValue);
      return { source: "config_option", current: choiceView(current) ?? (option.currentValue ? { value: option.currentValue } : null), observed: this.observedModel ?? null };
    }
    const legacy = this.#legacyModels;
    if (legacy) return { source: "legacy_models", current: choiceView(legacy.choices.find((c) => c.value === legacy.current)) ?? (legacy.current ? { value: legacy.current } : null), observed: this.observedModel ?? null };
    return { source: "none", current: null, observed: this.observedModel ?? null };
  }

  // Selects the advertised model that unambiguously matches `requested`. Resolves to an outcome:
  // status "selected", "already_current", "no_match", "ambiguous", "unsupported", "not_applied"
  // (the agent accepted the change but reports another current value) or "failed" (the agent
  // refused the request; `error` keeps its message). Never claims a change the agent did not report.
  // A change request still unanswered after `timeoutMs` or when `signal` aborts closes the session,
  // whose model is then unknown, and rejects with code "config_timeout" or "cancelled".
  async configureModel(requested, { signal, timeoutMs = DEFAULT_CONFIG_TIMEOUT_MS } = {}) {
    if (!requested) return null;
    const option = this.#option("model");
    const legacy = option ? null : this.#legacyModels;
    const choices = option ? selectChoices(option) : (legacy?.choices ?? []);
    const before = this.modelState();
    const base = { requested, advertised: choices.map(choiceView) };
    if (!option && !legacy) return { ...base, status: "unsupported", reason: "no_model_option", ...before };
    const found = matchModel(choices, requested, option ? option.currentValue : legacy.current);
    if (found.ambiguous) return { ...base, status: "ambiguous", candidates: found.ambiguous.map(choiceView), via: found.via, ...before };
    if (!found.match) return { ...base, status: "no_match", ...before };
    const target = choiceView(found.match);
    const extra = found.alsoMatched ? { alsoMatched: found.alsoMatched } : {};
    if (!option) {
      if (found.match.value === legacy.current) return { ...base, status: "already_current", target, via: found.via, ...extra, ...before };
      return { ...base, status: "unsupported", reason: "legacy_models_only", target, via: found.via, ...before };
    }
    if (found.match.value === option.currentValue) return { ...base, status: "already_current", target, via: found.via, ...extra, ...before };
    try {
      await bounded(this.setAdvertised("model", found.match.value), { signal, timeoutMs, label: `Selecting model ${found.match.value}` });
    } catch (err) {
      if (err.code === "config_timeout" || err.code === "cancelled") {
        this.close();
        throw err;
      }
      const code = err?.code !== undefined ? { errorCode: err.code } : {};
      return { ...base, status: "failed", target, via: found.via, error: err?.message ?? String(err), ...code, ...this.modelState() };
    }
    // A model reported by an earlier turn no longer describes the session.
    this.observedModel = null;
    const after = this.modelState();
    const status = after.current?.value === found.match.value ? "selected" : "not_applied";
    return { ...base, status, target, via: found.via, ...extra, ...after };
  }

  // Runs one turn. Only one turn may be active; updates route to it by generation.
  prompt(text, { onUpdate } = {}) {
    if (!this.alive) return Promise.reject(new Error("Session is closed"));
    if (this.#turn) return Promise.reject(new TurnBusyError(this.#turn.generation));
    // WARN: the agent may announce another mode at any time after open() confirmed the required one,
    // so it is checked again before each review prompt; a reviewer that left it is not prompted.
    const reviewMode = this.state.policy === "review" ? reviewModeFor(this.spec) : null;
    if (reviewMode?.required) {
      if (!this.#inMode(reviewMode.mode)) {
        const current = this.#currentMode();
        const state = current === reviewMode.mode ? `${current}, no longer offered` : current ?? "unknown";
        this.close();
        return Promise.reject(new Error(`Agent '${this.spec.command}' is no longer in ${reviewMode.mode} mode (${state}); the review prompt was not sent, as its edits may not reach the review policy.`));
      }
    }
    const generation = ++this.generation;
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    this.#turn = {
      generation,
      startedAt: Date.now(),
      text: [],
      thoughts: [],
      toolCalls: new Map(),
      onUpdate,
      resolve,
      reject,
      promise,
    };
    this.active.prompt(text).catch(() => {});
    return promise;
  }

  // Asks the agent to stop and waits for its `cancelled` stop. On timeout the session is killed,
  // unless `kill` is false (steering): then the turn keeps running and `{ timedOut: true }` is returned.
  async cancelTurn({ timeoutMs = 10000, kill = true } = {}) {
    const turn = this.#turn;
    if (!turn) return null;
    let timer;
    const timedOut = new Promise((resolve) => {
      timer = setTimeout(() => resolve("timeout"), timeoutMs);
    });
    // Not awaited: an agent that stopped reading stdin blocks the write, and the deadline covers it.
    Promise.resolve()
      .then(() => this.connection.agent.notify(acp.methods.agent.session.cancel, { sessionId: this.sessionId }))
      .catch(() => {});
    const outcome = await Promise.race([turn.promise.then((r) => r, (error) => ({ error })), timedOut]);
    clearTimeout(timer);
    if (outcome === "timeout") {
      if (!kill) return { generation: turn.generation, timedOut: true };
      this.close();
      return { generation: turn.generation, stopReason: "cancelled", forced: true };
    }
    return outcome;
  }

  async #pump() {
    for (;;) {
      let message;
      try {
        message = await this.active.nextUpdate();
      } catch (err) {
        if (this.#closed || !this.#turn) return;
        this.#failTurn(err);
        continue;
      }
      this.#observe(message.update);
      const turn = this.#turn;
      // Updates that arrive between turns belong to a finished generation.
      if (!turn) continue;
      if (message.kind === "stop") {
        this.#turn = null;
        turn.resolve(this.#result(turn, message.stopReason));
        continue;
      }
      this.#record(turn, message.update);
      try {
        turn.onUpdate?.(message.update, turn.generation);
      } catch {}
    }
  }

  // Session state the agent announces at any time, inside a turn or not.
  #observe(update) {
    const kind = update?.sessionUpdate;
    if (kind === "config_option_update" && Array.isArray(update.configOptions)) {
      this.active.newSessionResponse.configOptions = update.configOptions;
    } else if (kind === "current_mode_update") {
      this.#modeUpdates++;
      if (this.active.newSessionResponse.modes) this.active.newSessionResponse.modes.currentModeId = update.currentModeId;
      // The mode config option describes the same session mode, so the announcement updates it too.
      const options = this.active.newSessionResponse.configOptions;
      if (optionByCategory(options, "mode")) {
        this.active.newSessionResponse.configOptions = options.map((o) => (o.category === "mode" ? { ...o, currentValue: update.currentModeId } : o));
      }
    } else if (kind === "usage_update") {
      // claude-agent-acp names the model that produced the turn in this vendor _meta key.
      const model = update._meta?.["_claude/model"];
      if (typeof model === "string" && model) this.observedModel = model;
    }
  }

  #record(turn, update) {
    const kind = update?.sessionUpdate;
    if (kind === "agent_message_chunk" && update.content?.type === "text") turn.text.push(update.content.text);
    else if (kind === "agent_thought_chunk" && update.content?.type === "text") turn.thoughts.push(update.content.text);
    else if (kind === "tool_call" || kind === "tool_call_update") {
      const prev = turn.toolCalls.get(update.toolCallId) ?? { id: update.toolCallId, locations: [] };
      const diffs = (update.content ?? []).filter((c) => c?.type === "diff").map((c) => c.path);
      const paths = [...(update.locations ?? []).map((l) => l.path), ...diffs];
      turn.toolCalls.set(update.toolCallId, {
        ...prev,
        kind: update.kind ?? prev.kind,
        title: update.title ?? prev.title,
        status: update.status ?? prev.status,
        locations: [...new Set([...prev.locations, ...paths])],
      });
    }
  }

  #result(turn, stopReason) {
    const toolCalls = [...turn.toolCalls.values()];
    return {
      generation: turn.generation,
      stopReason,
      text: turn.text.join(""),
      thoughts: turn.thoughts.join(""),
      toolCalls,
      edits: [...new Set(toolCalls.filter((t) => WRITE_KINDS.has(t.kind)).flatMap((t) => t.locations))],
      durationMs: Date.now() - turn.startedAt,
    };
  }

  #failTurn(err) {
    const turn = this.#turn;
    if (!turn) return;
    this.#turn = null;
    turn.reject(err);
  }

  close({ wait = false } = {}) {
    if (this.#closed) {
      const pending = this.#closing ?? Promise.resolve();
      if (!wait) return pending;
      const keep = setInterval(() => {}, 1 << 30);
      return pending.finally(() => clearInterval(keep));
    }
    this.#closed = true;
    this.#failTurn(new Error("Session closed"));
    try {
      this.active.dispose();
    } catch {}
    this.#closing = terminateGroup(this.process, { wait });
    return this.#closing;
  }
}

// Keyed live sessions. A dead session is replaced on the next acquire.
export class SessionPool {
  #sessions = new Map();
  #agySources = new Map(); // key -> { spec, envCwd } an agy session's environment was resolved from
  #opening = new Map(); // key -> in-flight open, shared by concurrent acquires
  #epoch = 0; // bumped by closeAll, so sessions still opening at shutdown are not leaked

  // agyEnv(spec, envCwd, report) resolves an agy session's environment from its spec and the run's
  // directory, possibly asynchronously; it may add direnv problems to `report` (see resolveAgyEnv).
  constructor({ open = (spec, cwd, opts) => AgentSession.open(spec, cwd, opts), agyEnv = (spec, envCwd, report) => resolveAgyEnv(process.env, spec.env, envCwd, { report }) } = {}) {
    this.open = open;
    this.agyEnv = agyEnv;
  }

  // Concurrent acquires of one key share the first caller's acquire, including its options and
  // signal; a joining caller runs no direnv. An agy session is reused only while its resolved
  // gateway environment is unchanged, or when that environment cannot be resolved right now.
  // Direnv problems are appended to `opts.notes`.
  acquire(key, spec, cwd, opts) {
    const opening = this.#opening.get(key);
    if (opening) return opening;
    const epoch = this.#epoch;
    if (isAgySpec(spec)) return this.#track(key, this.#acquireAgy(key, spec, cwd, opts, epoch));
    const existing = this.#sessions.get(key);
    if (existing?.alive && (existing.mcpKey ?? "") === (opts?.mcpKey ?? "")) return Promise.resolve(existing);
    return this.#track(key, this.#openSession(key, spec, cwd, opts, epoch));
  }

  #track(key, promise) {
    const opening = promise.finally(() => {
      if (this.#opening.get(key) === opening) this.#opening.delete(key);
    });
    this.#opening.set(key, opening);
    return opening;
  }

  async #acquireAgy(key, spec, cwd, opts, epoch) {
    const report = { notes: [], uncertain: false };
    const env = await this.agyEnv(spec, opts?.envCwd ?? cwd, report);
    opts?.notes?.push(...report.notes);
    if (epoch !== this.#epoch) throw new Error("Session pool was closed while the session was opening");
    const envKey = agyEnvKey(env);
    const existing = this.#sessions.get(key);
    const sameEnv = report.uncertain || (existing?.envKey ?? "") === envKey;
    if (existing?.alive && (existing.mcpKey ?? "") === (opts?.mcpKey ?? "") && sameEnv) return existing;
    return this.#openSession(key, spec, cwd, { ...opts, env, envKey }, epoch);
  }

  async #openSession(key, spec, cwd, opts, epoch) {
    if (this.#sessions.has(key)) this.release(key);
    const session = await this.open(spec, cwd, opts);
    if (epoch !== this.#epoch) {
      session.close();
      throw new Error("Session pool was closed while the session was opening");
    }
    this.#sessions.set(key, session);
    if (isAgySpec(spec)) this.#agySources.set(key, { spec, envCwd: opts?.envCwd ?? cwd });
    else this.#agySources.delete(key);
    return session;
  }

  // Reports whether a live agy session's gateway environment no longer matches what its project
  // resolves to now (an edited .envrc or a changed direnv approval). Callers that reuse a session
  // without acquire, such as steering a finished run, check this first. It closes nothing: the
  // lookup is asynchronous, so the caller must confirm it still owns the session before closing it.
  // An environment that cannot be resolved right now (a direnv timeout) does not count as changed;
  // `notes` then says the session keeps the environment it was opened with. Other direnv problems
  // go to `notes` as acquire reports them.
  async envStale(key, { notes } = {}) {
    const session = this.get(key);
    const source = this.#agySources.get(key);
    if (!session || !source) return false;
    const report = { notes: [], problems: [], uncertain: false };
    const env = await this.agyEnv(source.spec, source.envCwd, report);
    if (!report.uncertain) {
      notes?.push(...report.notes);
      return agyEnvKey(env) !== (session.envKey ?? "");
    }
    const keeps = "so the agy session keeps the environment it was opened with, which may be out of date";
    const causes = report.problems.map((p) => `${p.dir}/.envrc (${p.reason}${p.detail ? `: ${p.detail}` : ""})`);
    notes?.push(`direnv could not re-check ${causes.length ? causes.join(", ") : "the agy environment"} before steering, ${keeps}.`);
    return false;
  }

  get(key) {
    const session = this.#sessions.get(key);
    return session?.alive ? session : undefined;
  }

  release(key, opts) {
    const session = this.#sessions.get(key);
    this.#sessions.delete(key);
    this.#agySources.delete(key);
    return session?.close(opts) ?? Promise.resolve();
  }

  keys() {
    return [...this.#sessions.keys()];
  }

  closeAll() {
    this.#epoch++;
    this.#opening.clear(); // opens still in flight fail on the epoch check; new acquires start fresh
    for (const key of this.keys()) this.release(key);
  }
}
