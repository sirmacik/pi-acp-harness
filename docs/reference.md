# Reference

Complete rules for tools, the paired loop, configuration, run records, and security. See the [README](../README.md) for installation and quick start, and [Troubleshooting](troubleshooting.md) for errors.

- [Tools](#tools)
- [Paired builder/reviewer loop](#paired-builderreviewer-loop)
- [Explicit model selection](#explicit-model-selection)
- [Research artifact review](#research-artifact-review)
- [Agents and seats](#agents-and-seats)
- [Configuration](#configuration)
- [Project trust](#project-trust)
- [Agent environment and reviewer modes](#agent-environment-and-reviewer-modes)
- [Worktree isolation](#worktree-isolation)
- [Run records](#run-records)
- [Following a run](#following-a-run)
- [Timeout policy](#timeout-policy)
- [Security model](#security-model)

## Tools

| Tool | Parameters | What it does |
|---|---|---|
| `dispatch` | `prompt`, `cwd?`, `agent?`, `seat?`, `model?`, `mcpServers?`, `snapshotTimeoutMs?`, `worktree?`, `mode?` | Run one task on one agent. `mcpServers` attaches MCP servers (preset names such as `playwright`, or ACP server objects) to this session only. `mode: "sync"` waits for completion. |
| `pair` | `task`, `cwd?`, `builder?`, `reviewer?`, `checks?`, `maxRounds?` (1-10, default 2), `builderModel?`, `reviewerModel?`, `mcpServers?`, `artifact?`, `snapshotTimeoutMs?`, `worktree?`, `mode?` | Run the builder/reviewer loop. `mcpServers` applies to the builder seat only. `artifact` enables [research artifact review](#research-artifact-review). |
| `dispatch_status` | `runId?`, `agent?`, `fullOutput?` | Show one run or all runs. |
| `steer` | `prompt`, `runId?`, `agent?` | Restart a live builder or worker turn with new guidance, queue it during a review, or add a turn to a finished single-agent run. |
| `cancel` | `runId?`, `agent?` | Ask the active turn to stop, then kill the process group if it does not. Dismiss a finished run and complete its review todo. |
| `board` | `action` (`read`, `claim`, `status`, `review`), `taskId?`, `title?`, `owner?`, `status?`, `note?`, `reviewText?` | Read or update the team log. |

Every run starts in the background and returns a `runId` immediately.

`steer` and `cancel` select a run in this order:
- With `runId`: use that run.
- With `agent`: use the newest live run for that agent. If none is live, `steer` picks its newest finished run, and `cancel` dismisses it (`Run <id> already <status>.`), stops nothing, and completes its review todo.
- With neither: use the only live run. If several runs are live, fail with `ambiguous_run` and list their ids. If none is live, `steer` picks the newest run and `cancel` dismisses it.

`dispatch_wait` is off and omitted from the tool list. Calls from older sessions fail immediately. Use async `dispatch` with `dispatch_status`, or pass `mode: "sync"` for non-interactive calls.

When a background run finishes without an earlier `dispatch_status` or `sync` reply, the extension wakes Pi with a follow-up message. Unless you cancelled the run, it also pins a review item in the `todo` tool ([`@juicesharp/rpiv-todo`](https://www.npmjs.com/package/@juicesharp/rpiv-todo)) if installed. `dispatch_status`, `steer`, or `cancel` marks that todo `completed`. While runs are live, the extension blocks `sleep` in bash.

## Paired builder/reviewer loop

Each round runs: builder turn, filesystem settle, snapshot and state hash, check gate, clean-room review packet, reviewer turn, and verdict.

- The check list freezes when the run starts. If a check fails, its output returns to the builder without calling the reviewer.
- If the changed file set and contents repeat an earlier round, the run stops with `oscillation_detected`.
- `stopReason` holds the final outcome (`approved`, `max_rounds`, `checks_failing`, `handoff_incomplete` for `artifact`, `oscillation_detected`, `cancelled`, or `error`). `verdict` keeps what the reviewer said.
- If files change after approval, or if the final scan or `final.diff` fails verification against the approved state, the extension withdraws approval. The run ends with `stopReason: "error"` (`The approval was withdrawn: ...`) and `approvalInvalidated: true` in `run.json` and `dispatch_status`, while `verdict` can still read `approve`.
- If `cancel` arrives while an approved run settles, the run finishes as `cancelled`. The `cancel` reply sets `cancelled: true` only when the saved `stopReason` is `cancelled` (even on repeated `cancel` calls). Otherwise it returns `cancelled: false` and the final `stopReason`.
- If you omit `builder` or `reviewer`, the extension resolves the seat ([Agents and seats](#agents-and-seats)) and lists cross-family agents first.

The reviewer sees only the task, cumulative diff, builder `<pi-step>` summary, check results, and optional [research artifact](#research-artifact-review). It never sees builder reasoning, intermediate messages, or tool output.

## Explicit model selection

`model`, `builderModel`, and `reviewerModel` pick a model the agent advertises over ACP. A value can match an advertised value, name, description, or full model id (for example, `claude-opus-5-5` selects the `opus` alias named "Opus 5.5"). If several choices match and one is current, that model stays selected.

An explicit request either applies or fails with `model_unavailable` before any prompt. It never falls back to a default model. A run fails with `model_unavailable` when:
- the value matches zero or multiple advertised choices
- the value matches only a legacy `session/new` `models` entry that is not current
- the session exposes no model option, rejects the change, or reports another model

The error lists advertised choices and the model the agent reports. The extension closes any session opened or touched by the request (both seats in `pair`) and prompts neither seat. Runs that stopped with `model_unavailable` cannot take `steer`.

When you steer a finished single-agent run that requested a model, the extension selects that model again. A later run might change the shared session. If selection fails, the run fails with `model_unavailable` without sending the steer. Runs without a model parameter keep the session's active model. The `Models:` line shows requested, current, and (when reported) last-turn models.

## Research artifact review

By default, a pair reviewer sees only the builder's `<pi-step>` summary. Pass `artifact` to review an in-memory document from the builder's reply.

```js
pair({
  task: "Compare the retry policies of services A and B. Cite the config file and line for every claim. Mark anything you could not confirm as unknown.",
  builder: "claude",
  reviewer: "codex",
  builderModel: "claude-opus-5-5",
  artifact: { name: "comparison report", requiredSections: ["Findings", "Sources", "Open questions"], maxBytes: 32768 },
})
```

| Field | Default | Meaning |
|---|---|---|
| `name` | `research artifact` | Artifact label for prompts, packet, and status. One line, max 120 characters. |
| `requiredSections` | none | Case-insensitive Markdown heading titles that must appear with non-blank bodies. Headings in fenced code do not count. Max 50. |
| `maxBytes` | `65536` | UTF-8 byte limit (1 to 262144). Oversized blocks return to the builder, never truncated. |

Artifact flow:

- Each builder round must end with the complete artifact inside the run's random delimiter tag (such as `<pi-artifact-1a2b3c4d5e6f>...</pi-artifact-1a2b3c4d5e6f>`) before `<pi-step>`. The artifact stays in memory with no file written.
- Only the last complete block reaches the reviewer. Earlier complete blocks count as drafts, and the rest of the reply, thoughts, and tool calls stay hidden.
- Before checks and review, the extension checks the handoff: one complete block exists, delimiters stay balanced and unnested, no block stays open, size fits `maxBytes`, and all required sections have content. Bad handoffs return to the builder without calling the reviewer, or stop the final round as `handoff_incomplete`.
- The review packet includes the artifact alongside task, `<pi-step>`, checks, and diff (the diff may be empty).
- The state hash covers both changed files and the artifact, so artifact-only edits do not trigger `oscillation_detected`.
- Status output and `run.json` record the contract, `handoff`, and `artifact` metadata (`name`, `round`, `size`, `sha256`). Full content lives in run output and `.pi-dispatch/runs/<runId>/` packets.

The handoff check is mechanical and does not judge facts or sources. Invalid contracts (unknown field, out-of-range value, duplicate section) fail with `invalid_artifact` before start.

## Agents and seats

A seat (`worker`, `builder`, `reviewer`) is a role, and an agent is the program that fills it. Built-in agents are `claude`, `codex`, `pi`, `goose`, `agy`, and `vibe` (see the [README installation table](../README.md#installation)).

Seat resolution order:
1. Agent named in the tool call.
2. Session binding from an earlier prompt. `/reload` or restart clears bindings (`seat_bound` events in the team log are historical only).
3. `seatDefaults` in `.pi-dispatch/config.json`.
4. Interactive prompt (`ctx.ui.select`).

Without a UI, missing bindings fail with `needs_clarification` and list options instead of guessing.

## Configuration

Optional project config lives in `.pi-dispatch/config.json` and loads only in trusted projects ([Project trust](#project-trust)).

```json
{
  "agents": {
    "opencode": { "command": "opencode", "args": ["acp"], "family": "opencode" },
    "agy-pinned": {
      "command": "/opt/agy/bin/agy",
      "args": ["acp"],
      "family": "google"
    }
  },
  "seatDefaults": { "builder": "claude", "reviewer": "codex" }
}
```

| Key | Type | Meaning |
|---|---|---|
| `agents` | object | Custom agents keyed by name (`^[A-Za-z0-9_.-]+$`). Cannot shadow built-in names. |
| `agents.<name>.command` | string, required | Command that speaks ACP over stdio. |
| `agents.<name>.args` | string array | Arguments for `command`. |
| `agents.<name>.env` | string map | Extra environment variables for this agent. |
| `agents.<name>.family` | string | Model family for cross-family reviewer sorting. Defaults to agent name. |
| `seatDefaults` | object | Default agent per seat when no call arg or binding exists. |

## Project trust

`dispatch` and `pair` accept an optional absolute `cwd` (default: Pi's working directory). Trust does not transfer across directories, so another `cwd` gets built-in agents only until trusted in its own Pi session.

Because `.pi-dispatch/config.json` defines commands to run, the extension loads it only when `ctx.isProjectTrusted()` returns `true`. Otherwise it ignores the whole file and `seatDefaults`. Pi versions without `ctx.isProjectTrusted()` count as untrusted.

Pi prompts for trust automatically only when `.pi/` holds protected files. For projects with only `.pi-dispatch/config.json`, run `/trust` in Pi or pass `--approve` for one run.

## Agent environment and reviewer modes

Agents inherit Pi's environment, with two controls for `agy` credentials and reviewer permissions.

For `agy`, the extension resolves gateway variables from `.envrc`:
- It walks up from the project directory (the real project directory for worktrees) to `/` for `.envrc`, then runs `direnv export json` with a 10-second timeout.
- It clears `AGY_*`, `GEMINI_*`, `GOOGLE_GEMINI_*`, and `CLOUD_CODE_*` values added by direnv in Pi's own shell, keeps globally exported values, and imports those prefixes from the project export.
- If direnv is missing, `.envrc` lacks `direnv allow`, or export fails, `agy` starts without `.envrc` variables and logs a note.
- `direnv allow` gates `.envrc`, not Pi trust. Allowed parent `.envrc` files (such as `~/.envrc`) apply to subdirectories.
- Pooled `agy` sessions track a variable fingerprint. Changes open a fresh session, and steering a finished run fails with `env_changed`.

Every `reviewer` session uses the `review` permission policy ([Security model](#security-model)), plus a read-only mode based on the agent's command:

| Agent | Reviewer mode | Enforcement |
|---|---|---|
| `claude`, `codex`, `pi`, `goose` | No mode switch | `review` policy refuses write requests. |
| `agy` | `plan` | Best effort. Failures add a note, and writes stay refused. |
| `vibe` | `ask` | Required. Forces `VIBE_DEFAULT_AGENT=ask` and verifies before every review prompt that `ask` stays offered and active, or closes the session without prompting. |

Builder and worker seats never set Vibe's auto-approve profile and keep inherited or default Vibe profiles. Vibe's `ask` mode honors `permission = "always"` overrides in user Vibe config, which bypass ACP prompts. In `pair`, the post-review mutation check catches those edits and withdraws approval.

## Worktree isolation

`worktree: true` (default `false`) runs `dispatch` or `pair` in a detached Git worktree outside the repo:
- Creates a `0700` directory `<tmpdir>/pi-dispatch-wt-<runId>-<random>`, runs `git worktree add --detach` at `HEAD` into `<parent>/wt`, and maps subdirectory `cwd` inside it. Real `cwd` stays untouched except for `.pi-dispatch/` run records. Non-Git directories or repos without commits fail with `bad_config`.
- If `<cwd>/.worktreeinclude` exists, untracked regular files that match its `.gitignore` patterns copy into the worktree. Patterns with `..`, `~`, or drive letters fail with a note. Symlinks, symlink escapes, and `.pi-dispatch/` never copy.
- At stop, Git checks the whole worktree for new commits, tracked edits, or new untracked or ignored files. Changed worktrees (or those where Git status fails) stay on disk (`Worktree: <path> (kept: ...)`). Inspect them with `git -C <path> status --ignored` and `git -C <path> diff`, then remove with `git worktree remove --force <path>`. The extension deletes unchanged worktrees and their Git metadata. Empty directories do not count.
- `final.diff` and changed files come from a final worktree scan scoped to `cwd`. It skips `node_modules` and `dist`, and adds a note if only skipped directories changed.

## Run records

Runs write baselines, per-round review packets, `final.diff`, and `run.json` to `.pi-dispatch/runs/<runId>/`. Team events (`claim`, `status`, `review`, `seat_bound`, `run_started`, `run_round`, `run_finished`) append to `.pi-dispatch/team.jsonl` (or root `team.jsonl` if it exists). The log opens with `O_NOFOLLOW`, so a symlinked `team.jsonl` fails with `ELOOP`, adds a note, and still completes the run.

The extension creates `.pi-dispatch/.gitignore` with `*` when it sets up `.pi-dispatch/` and keeps any existing `.gitignore`.

- Paired runs need exclusive directory ownership (by resolved path, with parent and child dirs). Overlapping runs fail with `cwd_busy`. Multiple single-agent runs can share a directory, and each sees the others' edits.
- Home directories and their ancestors fail with `unsafe_cwd`.
- Snapshots use async I/O and 64 KiB hash chunks without worker threads.
- Optional `snapshotTimeoutMs` (integer `1` to `2147483647`) bounds each snapshot, initial baseline prep, and read/hash time during diff verification (excluding diff rendering).
- `cancel` stops scans between filesystem ops or chunks and warns of incomplete results. Runs ending as `cancelled`, `error`, `approved`, or with an active `worktree` run a final scan (`snapshotTimeoutMs` or 30s default). Success replaces cancel warnings. Failures remove `final.diff` and warn.
- Quiesce defaults to `intervalMs: 200` and `maxMs: 5000`. The first complete snapshot uses only `snapshotTimeoutMs`, and `maxMs` bounds follow-up stability checks (`maxMs: 0` disables follow-ups). Timeout emits a warning and uses the last complete snapshot.
- Snapshots skip build, dependency, and cache directories (`node_modules`, `dist`, `build`, `out`, `target`, and similar).
- Executable-bit changes count as changes. Snapshots track symlinks by target path without following them.
- Git is optional. Baseline copies cap at 1 MiB per file and 64 MiB total, and diffs omit files over 16 MiB. In Git repos, uncaptured files compare against run-start `HEAD` and must match the recorded start hash. Mismatches or corrupt Git metadata fail the run or withdraw approval. Files absent from start `HEAD` report no diff.

## Following a run

- `dispatch_status({ runId })` shows seats, status, active step (`builder_turn`, `handoff`, `state`, `checks`, `reviewer_turn`, `verdict`), round, checks, models, warnings, and notes. Pass `fullOutput: true` for full output.
- Follow live JSON events with `tail -f .pi-dispatch/team.jsonl`, call `board({ action: "read" })`, or run `node src/board/cli.js --file .pi-dispatch/team.jsonl read` from a repo checkout.
- Read `.pi-dispatch/runs/<runId>/round-<n>-review-packet.md` before or during review, and `final.diff` / `run.json` after settlement.
- Redirect live runs with `steer` ([Tools](#tools)).

## Timeout policy

No single deadline fits every filesystem snapshot. Pick `snapshotTimeoutMs` from measured scan latency and acceptable false-timeout risk, as the [AWS Builders Library](https://aws.amazon.com/builders-library/timeouts-retries-and-backoff-with-jitter/) recommends for service calls.

The scanner uses built-in async I/O instead of worker threads, per [Node.js guidance](https://nodejs.org/docs/latest-v24.x/api/worker_threads.html). Timeouts cancel future work between calls but cannot abort an in-flight OS read, as [Node.js documents](https://nodejs.org/docs/latest-v24.x/api/fs.html#fspromisesreadfilepath-options).

The extension keeps its quiescence defaults (`200 ms` / `5000 ms`) rather than adopting [Chokidar's file-size defaults](https://github.com/paulmillr/chokidar#performance) (`2000 ms` / `100 ms`), which target a different workload.

## Security model

- Project trust gates `.pi-dispatch/config.json` ([Project trust](#project-trust)), and project config cannot redefine built-in agents.
- `.pi-dispatch/`, run directories, and `team.jsonl` never resolve through symlinks outside the project.
- Builder and worker sessions approve permissions automatically. Run untrusted code in a container, VM, or sandbox, and follow [Pi's security docs](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/security.md).
- Reviewers allow only `read`, `search`, `think`, `fetch`, and `execute` requests. The policy refuses other kinds (`edit`, `delete`, `move`, `other`, `switch_mode`), missing kinds, and disguised writes. The extension reports any file changed anyway. This is a soft refusal, not a sandbox.
- `checks` run as shell commands in `cwd` with Pi's environment.
- Agents inherit Pi's environment and credentials, except `agy`, which reads `.envrc` through direnv ([Agent environment and reviewer modes](#agent-environment-and-reviewer-modes)).

Report vulnerabilities under [SECURITY.md](../SECURITY.md).
