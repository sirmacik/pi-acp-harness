// Minimal ACP agent for tests. Plain prompts echo `progress:<prompt>`.
// Builder prompts (containing <task> or <pi-step>) understand directives:
//   sleep:<ms>              cancellable wait before replying
//   hang:<ms>               wait that ignores session/cancel
//   write:<path>=<content>  write a file (after a permission request) in this turn only
//   cycle:<path>=a|b|c      on builder turn n write the n-th value (remembered from the task)
//   artifact:a|b|c          on builder turn n reply with an artifact block, framed by the run's
//                           <pi-artifact-…> tag from the prompt, whose Findings are the n-th value
//                           (MISSING: no block; OPEN: unclosed; NEST: nested delimiters;
//                           QUOTE: Findings quote a literal <pi-artifact>example</pi-artifact>)
// Review prompts (<pi-review-request>) reply with a verdict from review:<v1>,<v2>,... (default approve);
// reviewer-write makes the reviewer try to write reviewer-wrote.txt.
// Model behavior comes from the environment:
//   FIXTURE_MODEL_OPTION  JSON of the model config option to advertise instead of the default one
//   FIXTURE_LEGACY_MODELS JSON of a legacy session/new `models` field; no model config option then
//   FIXTURE_REJECT_MODEL  a model value whose session/set_config_option fails with this JSON-RPC error
//   FIXTURE_STICKY_MODEL  "1": accept a model change but keep reporting the old current value
//   FIXTURE_STALL_CONFIG  a config option id whose session/set_config_option is never answered
//   FIXTURE_REPORT_MODEL  a model id each turn reports in usage_update _meta["_claude/model"]
import { mkdirSync, writeFileSync } from "node:fs";
import readline from "node:readline";
import { dirname, resolve } from "node:path";

const rl = readline.createInterface({ input: process.stdin });
const sessionId = "sess-fixture";
const env = process.env;
const modelOption = env.FIXTURE_MODEL_OPTION
  ? JSON.parse(env.FIXTURE_MODEL_OPTION)
  : { id: "model", category: "model", type: "select", currentValue: "fixture-model", options: [{ value: "fixture-model", name: "Fixture" }] };
const options = [
  ...(env.FIXTURE_LEGACY_MODELS ? [] : [modelOption]),
  { id: "thought_level", category: "thought_level", type: "select", currentValue: "high", options: [{ value: "high", name: "High" }] },
];
let nextId = 0;
let builderTurns = 0;
let reviews = 0;
let taskMemory = "";
let active = null;
let sessionMcpServers = [];
const pending = new Map();

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function update(u) {
  send({ jsonrpc: "2.0", method: "session/update", params: { sessionId, update: u } });
}

function chunk(text) {
  update({ sessionUpdate: "agent_message_chunk", content: { type: "text", text } });
}

function request(method, params) {
  const id = `fx-${++nextId}`;
  send({ jsonrpc: "2.0", id, method, params });
  return new Promise((r) => pending.set(id, r));
}

function directive(text, name) {
  return [...text.matchAll(new RegExp(`(?:^|\\s)${name}:(\\S+)`, "g"))].map((m) => m[1]);
}

async function writeWithPermission(path, content) {
  const toolCallId = `tc-${++nextId}`;
  const abs = resolve(process.cwd(), path);
  update({ sessionUpdate: "tool_call", toolCallId, title: `write ${path}`, kind: "edit", status: "pending", locations: [{ path: abs }] });
  const res = await request("session/request_permission", {
    sessionId,
    toolCall: { toolCallId, kind: "edit", title: `write ${path}` },
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "reject", name: "Reject", kind: "reject_once" },
    ],
  });
  if (res?.outcome?.optionId !== "allow") {
    update({ sessionUpdate: "tool_call_update", toolCallId, status: "failed" });
    return false;
  }
  mkdirSync(dirname(abs), { recursive: true });
  writeFileSync(abs, content);
  update({ sessionUpdate: "tool_call_update", toolCallId, status: "completed" });
  return true;
}

function wait(ms, cancellable) {
  return new Promise((res) => {
    const timer = setTimeout(() => res(false), ms);
    if (cancellable) {
      active.cancel = () => {
        clearTimeout(timer);
        res(true);
      };
    }
  });
}

async function review(text) {
  reviews++;
  const plan = (directive(text, "review")[0] ?? "approve").split(",");
  const verdict = plan[Math.min(reviews, plan.length) - 1];
  if (text.includes("reviewer-write")) await writeWithPermission("reviewer-wrote.txt", "should not exist");
  const leaked = text.includes("SECRET-THOUGHT") || text.includes("MONOLOGUE");
  chunk(`reviewing round ${reviews}; leaked=${leaked}\n`);
  chunk(`<pi-verdict>{"verdict":"${verdict}","summary":"fixture review ${reviews}","findings":["finding ${reviews}"]}</pi-verdict>`);
}

async function build(text) {
  builderTurns++;
  if (text.includes("<task>")) taskMemory = text;
  for (const ms of directive(text, "sleep")) if (await wait(Number(ms), true)) return "cancelled";
  for (const ms of directive(text, "hang")) await wait(Number(ms), false);
  chunk(`MONOLOGUE-${builderTurns} thinking out loud. `);
  for (const spec of directive(text, "write")) {
    const [path, content] = spec.split("=");
    await writeWithPermission(path, content ?? "");
  }
  for (const spec of directive(taskMemory, "cycle")) {
    const [path, values] = spec.split("=");
    const list = values.split("|");
    await writeWithPermission(path, list[Math.min(builderTurns, list.length) - 1]);
  }
  // The run's delimiter is named in the builder prompt, e.g. <pi-artifact-1a2b3c4d5e6f>.
  const tag = /<(pi-artifact-[0-9a-f]+)>/.exec(text)?.[1] ?? "pi-artifact";
  const [open, close] = [`<${tag}>`, `</${tag}>`];
  for (const values of directive(taskMemory, "artifact")) {
    const list = values.split("|");
    const value = list[Math.min(builderTurns, list.length) - 1];
    const quoted = "```xml\n<pi-artifact>example</pi-artifact>\n```";
    if (value === "OPEN") chunk(`${open}\n## Findings\n${value}`);
    else if (value === "NEST") chunk(`${open}\n## Findings\n${open}inner${close}\n\n## Sources\n- s\n${close}\n`);
    else if (value === "QUOTE") chunk(`${open}\n## Findings\nQUOTED-EXAMPLE\n${quoted}\n\n## Sources\n- fixture source after the quote\n${close}\n`);
    else if (value !== "MISSING") chunk(`${open}\n## Findings\n${value}\n\n## Sources\n- fixture source\n${close}\n`);
  }
  const steer = text.match(/Operator steering:\n(.*)/);
  chunk(`<pi-step>fixture step ${builderTurns}${steer ? ` steered: ${steer[1]}` : ""}</pi-step>`);
  return "end_turn";
}

async function handlePrompt(message) {
  const text = message.params.prompt.map((block) => block.text ?? "").join("");
  active = { cancel: null };
  update({ sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "SECRET-THOUGHT" } });
  if (env.FIXTURE_REPORT_MODEL) update({ sessionUpdate: "usage_update", used: 10, size: 1000, _meta: { "_claude/model": env.FIXTURE_REPORT_MODEL } });
  let stopReason = "end_turn";
  if (text.includes("<pi-review-request")) await review(text);
  else if (text.includes("<task>") || text.includes("<pi-step>") || /(^|\s)(sleep|hang|write):/.test(text)) stopReason = await build(text);
  else if (text === "mcp-info") chunk(`mcp:${JSON.stringify(sessionMcpServers)}`);
  else chunk(`progress:${text}`);
  active = null;
  send({ jsonrpc: "2.0", id: message.id, result: { stopReason } });
}

rl.on("line", (line) => {
  const message = JSON.parse(line);
  if (message.id !== undefined && !message.method) {
    pending.get(message.id)?.(message.result);
    pending.delete(message.id);
    return;
  }
  if (message.method === "initialize") {
    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: 1 } });
  } else if (message.method === "session/new") {
    sessionMcpServers = message.params?.mcpServers ?? [];
    const legacy = env.FIXTURE_LEGACY_MODELS ? { models: JSON.parse(env.FIXTURE_LEGACY_MODELS) } : {};
    send({ jsonrpc: "2.0", id: message.id, result: { sessionId, configOptions: options, ...legacy } });
  } else if (message.method === "session/set_config_option") {
    if (message.params.configId === env.FIXTURE_STALL_CONFIG) return;
    if (message.params.configId === "model" && message.params.value === env.FIXTURE_REJECT_MODEL) {
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: `Model ${message.params.value} is not available to this account` } });
      return;
    }
    const option = options.find((item) => item.id === message.params.configId);
    if (option && !(option.id === "model" && env.FIXTURE_STICKY_MODEL === "1")) option.currentValue = message.params.value;
    send({ jsonrpc: "2.0", id: message.id, result: { configOptions: options } });
  } else if (message.method === "session/prompt") {
    void handlePrompt(message);
  } else if (message.method === "session/cancel") {
    active?.cancel?.();
  }
});
