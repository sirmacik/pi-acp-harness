import { BUILTIN_AGENTS } from "./core/registry.js";

export { advertisedValues, optionByCategory } from "./core/session-pool.js";

export const tools = ["dispatch", "pair", "dispatch_status", "steer", "cancel", "board"];

export const seats = ["worker", "builder", "reviewer"];

export const boardCommands = ["claim", "status", "review", "read"];

export const stopReasons = ["approved", "max_rounds", "checks_failing", "handoff_incomplete", "oscillation_detected", "cancelled"];

export function collaboration() {
  return {
    orchestrator: "pi",
    livePipe: "acp-session",
    record: "team-jsonl",
    tools,
    agents: Object.keys(BUILTIN_AGENTS),
    seats,
    boardCommands,
    stopReasons,
  };
}
