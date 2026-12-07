# Security policy

## Supported versions

Only the latest published release of `@sirmacik/pi-acp-harness` receives security fixes.

## Report a vulnerability

Report security issues privately through [GitHub private vulnerability reporting](https://github.com/sirmacik/pi-acp-harness/security/advisories/new) or email wioo@wioo.waw.pl. Do not open a public issue.

Include:

- the affected version
- steps or a minimal project that reproduces the problem
- what an attacker can do and what they must control

After we release a fix, the advisory credits you unless you ask to stay anonymous.

## What is in scope

Reports that break any of these guarantees are in scope:

- **Project trust.** `.pi-dispatch/config.json` loads only when Pi reports the project as trusted (`ctx.isProjectTrusted()` returns `true`). Untrusted projects get built-in agents only.
- **Built-in agent names.** No project config can redefine `claude`, `codex`, `pi`, `goose`, `agy`, or `vibe`.
- **State confinement.** Writes never escape the project directory through a symlinked `.pi-dispatch/`, run directory, or `team.jsonl`.
- **Clean-room review.** The reviewer sees only the task, diff, `<pi-step>` summary, and check results, plus the one `<pi-artifact-…>` block when `artifact` is set. Builder thoughts and tool output stay hidden.
- **Explicit model selection.** If an agent cannot apply a requested model, the run fails with `model_unavailable` before any prompt. It never falls back to another model.

## What is out of scope

- Actions by an agent you started. Builder and worker sessions approve tool permissions automatically, so isolate untrusted projects.
- Gateway variables that an allowed `.envrc` passes to `agy` through direnv. `direnv allow` gates `.envrc`, not Pi trust.
- Files a reviewer modifies despite refused permission requests. The `review` policy is a soft refusal, not a sandbox, and the extension reports those edits.
- Commands passed in `checks`. They run as shell commands with Pi's permissions.
- Prompt injection from project files, task text, or agent output.
- Vulnerabilities in Pi, an ACP adapter, or a vendor CLI. Report those to their maintainers.
- Account actions a provider takes for how you use its CLI or subscription.

See [docs/reference.md](docs/reference.md#security-model) for the full security model and [Pi's security docs](https://github.com/earendil-works/pi/blob/main/packages/coding-agent/docs/security.md) for Pi itself.
