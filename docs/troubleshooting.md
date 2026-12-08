# Troubleshooting

Error messages and symptoms, with cause and fix. See the [Reference](reference.md) for full rules.

| Symptom | Cause and fix |
|---|---|
| `needs_clarification: no agent is bound to the 'reviewer' seat` | No UI and no seat binding. Name the agent in the request, or set `seatDefaults`. |
| `Unknown agent 'x' ... config.json was not loaded because this project is not trusted (...)` | Run `/trust` in Pi, or start Pi with `--approve`. The error also says if the config defines `x`. |
| `Unknown agent 'x' ... cwd <dir> is not Pi's working directory <pi-dir>` | Pi trust covers only Pi's own working directory. Start Pi in `<dir>` and trust it there, or omit `cwd`. |
| `Unknown agent 'x' ... No .pi-dispatch/config.json exists in <dir>` | The extension reads project agents only from `cwd`. Check the `cwd` value you passed. |
| `worktree requires a git repository` | `worktree: true` needs a Git repository with at least one commit. Omit `worktree`, or run in a repository. |
| `... cannot redefine the built-in agent 'claude'` | Rename the custom agent, for example `claude-local`. |
| `Refusing to use .../.pi-dispatch/...: ... is a symlink to ..., outside ...` | `.pi-dispatch` or `team.jsonl` is a symlink that leaves the project or fails to resolve. Replace it with a real directory or file. |
| `The team log ... could not be appended to (ELOOP)` in the run notes | `team.jsonl` is a symlink. The extension never writes through a symlink there, even inside the project. Replace it with a regular file. |
| `confinement_unavailable` (`confined writes need directory handles, which this platform lacks`) | The extension is on Windows, which it does not support. Run Pi on Linux or macOS, such as WSL 2. |
| `cwd_busy` or `worker_busy` | Another run owns the directory or agent. Check it with `dispatch_status`, do other work, or `cancel` it. |
| `unsafe_cwd` | The run targets the home directory or an ancestor. Set `cwd` to a project directory, not `~`. `dispatch`, `pair`, and `board` refuse before seat resolution and write nothing. |
| `ambiguous_run` | Several runs are live, and `cancel` or `steer` lacked `runId` or `agent`. Pass the `runId` from the error. |
| `env_changed` on `steer` | The `agy` `.envrc` or its direnv approval changed after the session opened, so the extension closed the session. Dispatch again; see [Agent environment and reviewer modes](reference.md#agent-environment-and-reviewer-modes). |
| `session_replaced` on `steer` | Another run replaced the pooled session (for example with other MCP servers or another `agy` environment). Dispatch again. |
| `Workspace snapshot exceeded ...`, `Baseline preparation exceeded ...`, or `Diff verification exceeded ...` | Your `snapshotTimeoutMs` expired. On `Diff verification exceeded ...`, reading changed files and baselines took longer than the limit, so the run fails or loses approval. Measure scan duration and raise the limit if needed; see [Timeout policy](reference.md#timeout-policy). |
| `The baseline copy of ... is missing or does not match its recorded hash` | A file under `.pi-dispatch/runs/<id>/baseline/objects/` changed or disappeared mid-run, so the run fails or loses approval and omits that diff. Find what writes there and run again. |
| `The run-start commit baseline for ... could not be verified` | An uncaptured file (over 1 MiB or past the 64 MiB baseline cap) failed verification against start `HEAD`, for example from uncommitted edits at start or corrupt Git metadata. Commit or stash changes, or fix Git metadata, and run again. |
| `File stability could not be confirmed ...` | The observation window ended before edits settled. The run uses the last complete snapshot with a warning. |
| `Agent 'vibe-acp' is no longer in ask mode (...); the review prompt was not sent` | Vibe left `ask` mode after opening, or stopped offering `ask` (`ask, no longer offered`). The extension closed the session and failed the run. Keep Vibe in `ask` mode and run again; see [Agent environment and reviewer modes](reference.md#agent-environment-and-reviewer-modes). |
| A pair run stops with `checks_failing` | The builder did not make checks pass within `maxRounds`. Read check output with `dispatch_status({ runId, fullOutput: true })`. |
| `Agent process exited` right after start | The CLI is missing, not signed in, or `agy` is older than 1.5.0. Run the command from the [installation table](../README.md#installation) in a terminal to see the error. |
| `The command '<command>' was not found` | `<command>` is missing from `PATH`. Install the package listed in the [installation table](../README.md#installation). A bare `spawn <command> ENOENT` error means the project directory does not exist. |
| A run fails with `model_unavailable` | The agent could not apply the requested model, so no prompt ran. Pass an advertised choice from the error, or omit the parameter; see [Explicit model selection](reference.md#explicit-model-selection). |
| A pair run stops with `handoff_incomplete` | The last builder reply lacked a valid artifact block. Check the `Handoff incomplete` line, then raise `maxBytes`, split the task, or adjust `requiredSections`; see [Research artifact review](reference.md#research-artifact-review). |
| Old warnings remain after `/reload` | Pi loaded an older package entry. Quit Pi after workers finish, resume with `pi --continue`, and check the revision with `/dispatch-revision`. |

## Reload behavior

After that one-time restart, `/reload` loads edits under `src/`. When `index.js` is imported as native ESM (dev/CI checkouts with `node_modules/typebox`), edits to `index.js` need a full Pi restart, and named exports from `index.js` stay bound to the first load.

Wait for live workers before `/reload` because reloading cancels them. Pending review todos from an earlier process remain visible until you call `dispatch_status({ runId })` with that run's id.
