# pi-acp-harness

[![npm](https://img.shields.io/npm/v/@sirmacik/pi-acp-harness.svg)](https://www.npmjs.com/package/@sirmacik/pi-acp-harness)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/node/v/@sirmacik/pi-acp-harness.svg)](package.json)
[![CI](https://github.com/sirmacik/pi-acp-harness/actions/workflows/ci.yml/badge.svg)](https://github.com/sirmacik/pi-acp-harness/actions/workflows/ci.yml)

`pi-acp-harness` is a [Pi](https://github.com/earendil-works/pi) extension that coordinates coding agents over the [Agent Client Protocol](https://agentclientprotocol.com) (ACP). It supports Claude Code, Codex, Antigravity (`agy`), Mistral Vibe, Pi, and Goose, plus custom ACP agents in project config.

## Why pi-acp-harness?

One Pi session runs coding agents from different vendors. Each agent uses its own CLI and sign-in, so you do not manage separate API keys.

`pair` runs one agent as builder and another as reviewer on a clean-room packet, gated by checks such as your test suite. Runs start in the background, accept `steer` and `cancel`, and log events to `.pi-dispatch/team.jsonl`.

| | pi-acp-harness | Raw headless CLIs | Single-session subagents |
|---|---|---|---|
| Multi-vendor agents | Any ACP adapter | Custom script per CLI | Host-dependent |
| Agent interface | ACP sessions, permissions, model list | Per-CLI flags and output | Host-defined |
| Independent review | `pair` sends a clean-room packet, cross-family first | Custom build | Host-dependent |
| Check gate | Frozen `checks` run every round | Custom script | Host-dependent |
| Mid-run control | `steer` and `cancel` | Kill and restart | Host-dependent |
| Audit trail | `.pi-dispatch/runs/<runId>/` and `team.jsonl` | Custom logging | Host-dependent |

Check your host docs for the last column.

## How it works

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/architecture-dark.svg">
  <img alt="pi-acp-harness architecture: Pi delegates over ACP to claude, codex, agy, vibe, pi, and goose through a session pool, paired loop, and run logs." src="./assets/architecture-light.svg" width="100%">
</picture>

A seat (`worker`, `builder`, `reviewer`) is a role that an agent fills. The reviewer sees only the task, the diff, the builder's `<pi-step>` summary, and check results. It never sees builder reasoning, messages, or tool output. Pair runs can also review one [research artifact](docs/reference.md#research-artifact-review).

[![pi-acp-harness in Pi TUI: non-blocking pair(claude -> codex) launch, completion wake-up, npm test gate, and approval](./assets/demo-overview.png)](./assets/demo.mp4)

*[Watch the 51-second walkthrough (MP4)](./assets/demo.mp4).* The video runs in Pi's TUI with real `claude` and `codex` adapters on a synthetic fixture. It shows a background `pair` launch, `dispatch_status` and `board` updates, the `[pi-dispatch]` wake-up, `npm test` pass, and an `approve` verdict.

## Installation

`pi-acp-harness` runs on Linux and macOS. Windows fails during setup with `confinement_unavailable` because it lacks POSIX directory handles.

1. Install Node.js 22.19.0 or later and [Pi](https://github.com/earendil-works/pi).
2. Install and sign in to each CLI you use, then put its ACP adapter on `PATH`:

   | Agent | Program started | Provided by | Sign in with |
   |---|---|---|---|
   | `claude` | `claude-agent-acp` | `@agentclientprotocol/claude-agent-acp` | Claude Code |
   | `codex` | `codex-acp` | `@agentclientprotocol/codex-acp` | Codex CLI |
   | `agy` | `agy acp` | `agy` 1.5.0 or later | Antigravity `agy` CLI |
   | `vibe` | `vibe-acp` | `vibe-acp` on `PATH` (Mistral Vibe) | Mistral Vibe |
   | `pi` | `pi-acp` | `pi-acp` | Pi |
   | `goose` | `goose acp` | Goose CLI | Goose |

   For example, run `npm install -g @agentclientprotocol/claude-agent-acp @agentclientprotocol/codex-acp`. The extension downloads nothing at launch. If a command is missing, startup fails and names the package. `agy` and `vibe` have extra [environment and mode rules](docs/reference.md#agent-environment-and-reviewer-modes).

3. Install the extension:

   ```bash
   pi install npm:@sirmacik/pi-acp-harness
   ```

   Pass `-l` to write it to `.pi/settings.json` instead of personal settings. Run `pi -e npm:@sirmacik/pi-acp-harness` to try it for one session.

4. Start Pi in your project and ask it to dispatch work.

Check each provider's terms for third-party CLI use. The extension starts the vendor command and never reads your credentials.

## Quick start

Every run starts in the background and returns a `runId`.

Dispatch one task to one agent:

```bash
pi "Dispatch to codex: add input validation to src/api/users.js and cover it with tests. Run asynchronously and report completion."
```

```js
dispatch({ agent: "codex", prompt: "Add input validation to src/api/users.js and cover it with tests." })
// -> Dispatch to codex started as run-20261022101500-a1b2c3 in the background.
steer({ runId: "run-20261022101500-a1b2c3", prompt: "Use the existing zod schemas instead of hand-written checks." })
dispatch_status({ runId: "run-20261022101500-a1b2c3", fullOutput: true })
// -> Run run-20261022101500-a1b2c3 (solo; worker=codex): FINISHED / end_turn after 94s
```

Pair a builder and a reviewer, gated on checks:

```bash
pi "Pair claude as builder and codex as reviewer: replace the hand-rolled retry loop in src/http.js with exponential backoff and jitter. Gate every review on 'npm test' and 'npm run lint'. Stop after 4 rounds."
```

```js
pair({
  task: "Replace the hand-rolled retry loop in src/http.js with exponential backoff and jitter.",
  builder: "claude",
  reviewer: "codex",
  checks: ["npm test", { name: "lint", command: "npm run lint", timeoutMs: 120000 }],
  maxRounds: 4,
})
// Run run-20261022103000-d4e5f6 (pair; builder=claude, reviewer=codex): FINISHED / approved after 412s
// Verdict: approve - backoff is bounded and tested
// Checks: PASS npm test; PASS npm run lint
```

Each round runs: builder turn, filesystem settle, snapshot and hash, check gate, clean-room packet, reviewer turn, and verdict. A run stops with `approved`, `max_rounds`, `checks_failing`, `handoff_incomplete`, `oscillation_detected`, `cancelled`, or `error`.

For non-interactive runs, pass `--print`. If the project defines custom agents, add `--approve`. See the [paired loop reference](docs/reference.md#paired-builderreviewer-loop) for approval withdrawal and cancel rules.

## Tools

| Tool | What it does |
|---|---|
| `dispatch` | Run one task on one agent (`model`, `mcpServers`, `worktree`, `snapshotTimeoutMs`, `mode: "sync"`). |
| `pair` | Run a builder/reviewer loop (`checks`, `maxRounds` 1-10 default 2, `builderModel`, `reviewerModel`, `artifact`). |
| `dispatch_status` | Show one run or all runs. |
| `steer` | Redirect a live run, or add a turn to a finished single-agent run. |
| `cancel` | Stop a live run, or dismiss a finished one. |
| `board` | Read or update `.pi-dispatch/team.jsonl` (`read`, `claim`, `status`, `review`). |

An explicit model request either applies or fails with `model_unavailable` before any prompt. It never falls back to another model. See the [tool reference](docs/reference.md#tools) for all parameters and wake-up rules.

## Following a run

`dispatch_status` shows the active step, round, checks, models, warnings, and notes. To watch live events in a side terminal, run `tail -f .pi-dispatch/team.jsonl`.

The extension writes each review packet to `.pi-dispatch/runs/<runId>/round-<n>-review-packet.md` before the reviewer runs. When a run settles, it writes `final.diff` and `run.json`. Use `steer` to redirect a live run without restarting. See [Following a run](docs/reference.md#following-a-run) and [Run records](docs/reference.md#run-records).

## Configuration, trust, and security

- Put custom ACP agents and `seatDefaults` in `.pi-dispatch/config.json`. Pi loads this file only for trusted projects (`/trust` or `--approve`), and config cannot redefine built-in agents ([Configuration](docs/reference.md#configuration), [Project trust](docs/reference.md#project-trust)).
- Builder and worker sessions approve tool permissions automatically. Isolate untrusted code in a container, VM, or sandbox.
- Reviewers run under the `review` policy, which refuses writes. `vibe` enforces `ask` mode, and `agy` tries `plan` mode. This is a soft refusal, not a sandbox.
- `agy` reads gateway variables from `.envrc` through direnv, outside Pi trust.
- Pass `worktree: true` to isolate edits in a detached Git worktree.
- Writes never follow a symlink outside the project.

See the [security model](docs/reference.md#security-model), [Troubleshooting](docs/troubleshooting.md), and [SECURITY.md](SECURITY.md).

## Development

```bash
npm ci
npm test
```

The suite uses `test/fixture-agent.js`, so it makes no model calls and needs no key. Run `npm run test:real-pi` for installed-Pi lifecycle and reload tests with scripted fixtures. See [CONTRIBUTING.md](CONTRIBUTING.md) and the [documentation index](docs/README.md).

## License

Copyright 2026 Marcin Karpezo.

Licensed under the [Apache License, Version 2.0](LICENSE).
