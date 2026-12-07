// Pi extension for the real-Pi lifecycle driver: a deterministic model and a /fx-reload command.
// The model runs the steps of the last user message "SCRIPT:<json>", one tool call per turn:
// [{ "tool": "dispatch", "args": {...} }, ...]. With every step done, or with no script, it replies
// without tools, so completion follow-ups are acknowledged and left unread.
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai";

const MARK = "SCRIPT:";

function textOf(message) {
  const content = message?.content;
  if (typeof content === "string") return content;
  return (content ?? []).map((c) => (c?.type === "text" ? c.text : "")).join("");
}

function respond(context) {
  const messages = context.messages ?? [];
  let start = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === "user" && textOf(messages[i]).startsWith(MARK)) {
      start = i;
      break;
    }
  }
  if (start < 0) return fauxAssistantMessage("ack");
  const steps = JSON.parse(textOf(messages[start]).slice(MARK.length));
  const done = messages.slice(start + 1).filter((m) => m.role === "assistant" && (m.content ?? []).some((c) => c.type === "toolCall")).length;
  if (done >= steps.length) return fauxAssistantMessage("SCRIPT_DONE");
  const step = steps[done];
  return fauxAssistantMessage([fauxToolCall(step.tool, step.args, { id: `fx-${start}-${done}` })], { stopReason: "toolUse" });
}

export default function (pi) {
  const faux = fauxProvider({ provider: "fixture", models: [{ id: "scripted", name: "Scripted" }], tokensPerSecond: 100000 });
  faux.setResponses(Array.from({ length: 2000 }, () => respond));
  pi.registerProvider(faux.provider);
  pi.registerCommand("fx-reload", {
    description: "Reload extensions (real-Pi lifecycle driver)",
    handler: async (_args, ctx) => {
      await ctx.reload();
    },
  });
}
