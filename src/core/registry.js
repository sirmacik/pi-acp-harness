import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { canonicalDir, confinedPath } from "./paths.js";

// Built-in ACP agents. A seat (builder, reviewer, ...) binds to one of these by name.
// WHY: each starts an installed command, never npx: a download at launch made startup depend on
// the network and on the npx cache, and a half-installed cache once broke every dispatch.
export const BUILTIN_AGENTS = Object.freeze({
  claude: { command: "claude-agent-acp", args: [], family: "anthropic" },
  codex: { command: "codex-acp", args: [], family: "openai" },
  pi: { command: "pi-acp", args: [], family: "pi" },
  goose: { command: "goose", args: ["acp"], family: "goose" },
  // Google: Antigravity's `agy` CLI through its native ACP server (`agy acp`, agy >= 1.5.0).
  agy: { command: "agy", args: ["acp"], family: "google" },
  // WARN: never set VIBE_DEFAULT_AGENT=auto-approve here: that profile bypasses tool permissions, so a
  // reviewer's writes would never reach the harness's refusal policy. Vibe's default `accept-edits`
  // bypasses them for edits too, so a reviewer session must be confirmed in `ask` mode before its
  // first prompt (REVIEW_MODES in session-pool.js) or it does not open.
  vibe: { command: "vibe-acp", args: [], family: "mistral" },
});

export const CONFIG_FILE = join(".pi-dispatch", "config.json");

export const ON_DEMAND_MCP_SERVERS = Object.freeze({
  playwright: Object.freeze({ name: "playwright", command: "mcp-browser-box", args: Object.freeze(["playwright"]), env: Object.freeze([]) }),
  "chrome-devtools": Object.freeze({ name: "chrome-devtools", command: "mcp-browser-box", args: Object.freeze(["chrome-devtools"]), env: Object.freeze([]) }),
});

function normalizeEnvPairs(env) {
  if (!env) return [];
  if (Array.isArray(env)) {
    return env.map((e) => {
      if (!e || typeof e.name !== "string" || typeof e.value !== "string") throw new Error("MCP env entries must be { name, value }");
      return { name: e.name, value: e.value };
    });
  }
  if (typeof env === "object") {
    return Object.entries(env).map(([name, value]) => {
      if (typeof value !== "string") throw new Error(`MCP env value for '${name}' must be a string`);
      return { name, value };
    });
  }
  throw new Error("MCP env must be an array or object");
}

export function normalizeMcpServers(input) {
  if (input === undefined || input === null) return [];
  if (!Array.isArray(input)) throw new Error("mcpServers must be an array");
  const seen = new Set();
  const out = [];
  for (const item of input) {
    let server;
    if (typeof item === "string") {
      const preset = Object.hasOwn(ON_DEMAND_MCP_SERVERS, item) ? ON_DEMAND_MCP_SERVERS[item] : undefined;
      if (!preset) {
        throw new Error(`Unknown on-demand MCP server '${item}'. Built-in shortcuts: ${Object.keys(ON_DEMAND_MCP_SERVERS).join(", ")}.`);
      }
      server = { name: preset.name, command: preset.command, args: [...preset.args], env: [] };
    } else if (item && typeof item === "object" && !Array.isArray(item)) {
      if (typeof item.name !== "string" || !item.name.trim()) throw new Error("MCP server object needs a non-empty name");
      if (item.type === "http" || item.type === "sse") {
        if (typeof item.url !== "string" || !item.url.trim()) throw new Error(`MCP server '${item.name}' needs a url`);
        server = { name: item.name, type: item.type, url: item.url, headers: normalizeEnvPairs(item.headers) };
      } else {
        if (typeof item.command !== "string" || !item.command.trim()) throw new Error(`MCP server '${item.name}' needs a command`);
        const args = item.args === undefined ? [] : item.args;
        if (!Array.isArray(args) || !args.every((a) => typeof a === "string")) throw new Error(`MCP server '${item.name}' args must be strings`);
        server = { name: item.name, command: item.command, args: [...args], env: normalizeEnvPairs(item.env) };
      }
    } else {
      throw new Error("Each mcpServers entry must be a shortcut string or server object");
    }
    if (seen.has(server.name)) throw new Error(`Duplicate MCP server name '${server.name}'`);
    seen.add(server.name);
    out.push(server);
  }
  return out;
}

function isStringRecord(value) {
  return value && typeof value === "object" && !Array.isArray(value) && Object.values(value).every((v) => typeof v === "string");
}

export function validateAgentSpec(name, spec) {
  if (typeof name !== "string" || !/^[A-Za-z0-9_.-]+$/.test(name)) throw new Error(`Invalid agent name: ${JSON.stringify(name)}`);
  if (!spec || typeof spec !== "object") throw new Error(`Agent '${name}' must be an object`);
  if (typeof spec.command !== "string" || spec.command.trim() === "") throw new Error(`Agent '${name}' needs a command`);
  if (spec.args !== undefined && (!Array.isArray(spec.args) || !spec.args.every((a) => typeof a === "string"))) {
    throw new Error(`Agent '${name}' args must be an array of strings`);
  }
  if (spec.env !== undefined && !isStringRecord(spec.env)) throw new Error(`Agent '${name}' env must map strings to strings`);
  if (spec.family !== undefined && typeof spec.family !== "string") throw new Error(`Agent '${name}' family must be a string`);
  return Object.freeze({
    name,
    command: spec.command,
    args: Object.freeze([...(spec.args ?? [])]),
    env: Object.freeze({ ...(spec.env ?? {}) }),
    family: spec.family ?? name,
  });
}

export class AgentRegistry {
  #agents = new Map();
  #seatDefaults = new Map();

  constructor({ agents = BUILTIN_AGENTS, seatDefaults = {} } = {}) {
    for (const [name, spec] of Object.entries(agents)) this.register(name, spec);
    if (!isStringRecord(seatDefaults)) throw new Error("seatDefaults must map seat names to agent names");
    for (const [seat, agent] of Object.entries(seatDefaults)) this.setSeatDefault(seat, agent);
  }

  register(name, spec) {
    this.#agents.set(name, validateAgentSpec(name, spec));
    return this;
  }

  setSeatDefault(seat, agent) {
    if (!this.#agents.has(agent)) throw new Error(`seatDefaults.${seat} names unknown agent '${agent}'`);
    this.#seatDefaults.set(seat, agent);
    return this;
  }

  has(name) {
    return this.#agents.has(name);
  }

  get(name) {
    const spec = this.#agents.get(name);
    if (!spec) throw new Error(`Unknown agent '${name}'. Known agents: ${this.names().join(", ")}`);
    return spec;
  }

  names() {
    return [...this.#agents.keys()];
  }

  family(name) {
    return this.get(name).family;
  }

  seatDefault(seat) {
    return this.#seatDefaults.get(seat);
  }

  seatDefaults() {
    return Object.fromEntries(this.#seatDefaults);
  }

  // Agents ordered for a seat prompt: other families than `otherAgent` first.
  candidates(otherAgent) {
    const otherFamily = otherAgent && this.has(otherAgent) ? this.family(otherAgent) : undefined;
    const all = this.names().map((name) => ({
      name,
      family: this.family(name),
      crossFamily: otherFamily !== undefined && this.family(name) !== otherFamily,
    }));
    return [...all.filter((c) => c.crossFamily), ...all.filter((c) => !c.crossFamily)];
  }
}

// Built-ins extended by `.pi-dispatch/config.json` ({ agents, seatDefaults }) when present.
// A project config names commands to spawn, so it is read only when the host reports the project
// as trusted (`trusted === true`); otherwise the registry holds the built-ins alone and
// `ignoredConfig` names the skipped file. A config may add agents but never redefine a built-in.
export function loadRegistry(cwd = process.cwd(), { trusted = false } = {}) {
  const realCwd = canonicalDir(cwd);
  const file = join(realCwd, CONFIG_FILE);
  if (!existsSync(file)) return new AgentRegistry();
  if (trusted !== true) return Object.assign(new AgentRegistry(), { ignoredConfig: file });
  confinedPath(realCwd, file);
  let config;
  try {
    config = JSON.parse(readFileSync(file, "utf8"));
  } catch (err) {
    throw new Error(`Cannot parse ${file}: ${err.message}`);
  }
  const agents = config?.agents ?? {};
  if (typeof agents !== "object" || Array.isArray(agents)) throw new Error(`${file}: agents must be an object`);
  for (const name of Object.keys(agents)) {
    if (Object.hasOwn(BUILTIN_AGENTS, name)) throw new Error(`${file} cannot redefine the built-in agent '${name}'; add it under another name`);
  }
  const registry = new AgentRegistry({
    agents: { ...BUILTIN_AGENTS, ...agents },
    seatDefaults: config?.seatDefaults ?? {},
  });
  return Object.assign(registry, { configFile: file });
}

// Agent names a project config declares, read only to explain an error: nothing is validated or
// spawned. Undefined when the file is missing, unreadable, or reached through a symlink out of cwd.
export function configAgentNames(cwd, file = join(cwd, CONFIG_FILE)) {
  try {
    confinedPath(cwd, file);
    const agents = JSON.parse(readFileSync(file, "utf8"))?.agents;
    return agents && typeof agents === "object" && !Array.isArray(agents) ? Object.keys(agents) : undefined;
  } catch {
    return undefined;
  }
}
