# Changelog

Notable changes to this project live here. Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.2.1] - 2026-12-08

### Fixed

- Pass Pi's host-provided `typebox` module into the extension's reloadable `jiti` loader via `virtualModules` and keep `typebox` in `peerDependencies`, so `pi install` from GitHub or npm loads without duplicating `typebox` or triggering host-dependency warnings.
- Preserve the `/dispatch-revision` load counter across reloads in peer-less installs.

## [0.2.0] - 2026-12-08

First public npm release as `@sirmacik/pi-acp-harness`.

### Added

- Pi extension that coordinates ACP agents (`claude`, `codex`, `agy`, `vibe`, `pi`, and `goose`) through each installed CLI and sign-in, with zero runtime downloads.
- Tools `dispatch`, `pair`, `dispatch_status`, `steer`, `cancel`, and `board`. Runs start in the background, return a `runId`, and support `mode: "sync"`.
- Paired builder/reviewer loop with a frozen check gate, clean-room review packet (task, diff, `<pi-step>`, check results), and oscillation detection. Stop reasons: `approved`, `max_rounds`, `checks_failing`, `handoff_incomplete`, `oscillation_detected`, `cancelled`, and `error`.
- Opt-in research artifact review for `pair` through `artifact` (`name`, `requiredSections`, `maxBytes`).
- Explicit model selection (`model`, `builderModel`, `reviewerModel`) from ACP-advertised choices, failing with `model_unavailable` and no fallback.
- Seat resolution (`worker`, `builder`, `reviewer`) from the call, session binding, `seatDefaults`, or selection prompt, with cross-family reviewer sorting.
- Trust-gated `.pi-dispatch/config.json` for custom ACP agents and seat defaults, blocking built-in overrides.
- Reviewer `review` permission policy refusing write requests, with enforced `ask` mode for `vibe` and best-effort `plan` mode for `agy`.
- `agy` gateway variables from `.envrc` through direnv, scoped to `AGY_`, `GEMINI_`, `GOOGLE_GEMINI_`, and `CLOUD_CODE_`.
- Optional Git worktree isolation (`worktree: true`) with `.worktreeinclude` support.
- Run records in `.pi-dispatch/runs/<runId>/` and a team log in `.pi-dispatch/team.jsonl`, blocking symlink escapes.
- Completion wake-up messages, todo pins for finished runs, and `/reload` support for `src/`.
- Linux and macOS support on Node.js 22.19.0 or later.
- Documentation split into a concise [README](README.md) landing page, [reference](docs/reference.md), and [troubleshooting](docs/troubleshooting.md).

[0.2.1]: https://github.com/sirmacik/pi-acp-harness/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/sirmacik/pi-acp-harness/releases/tag/v0.2.0
