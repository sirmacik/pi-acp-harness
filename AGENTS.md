# AGENTS.md: pi-acp-harness

A Pi extension that runs ACP agents (Claude Code, Codex, Antigravity, Mistral Vibe, Pi, Goose) and paired builder/reviewer loops. Plain ES modules, Node.js 22.19.0 or later, no build step. Docs: `README.md` (landing page), `docs/reference.md` and `docs/troubleshooting.md` (full reference), and `CONTRIBUTING.md` (contribution rules).

## Layout

| Path | What it is |
|---|---|
| `index.js` | Entry point Pi loads. Re-imports `src/` from disk on `/reload`. Pi caches `index.js` until Pi restarts. |
| `src/extension/` | Pi shim: tool definitions, seat resolution, completion messages. |
| `src/core/` | Registry, ACP session pool, change tracker, checks, paired loop, run manager, team log. No Pi imports here. |
| `src/board/cli.js` | Command-line access to the team log. |
| `src/collaboration.js` | Canonical lists of tools, seats, board commands, and stop reasons. |
| `test/*.test.js` | `node:test` suites. `test/fixture-agent.js` is a scripted ACP agent: no model calls, no keys. |
| `test/real-pi/` | Opt-in drivers that run an installed Pi CLI against a copy of the package. |
| `assets/` | README media: `architecture.excalidraw`, `architecture-light.svg`, `architecture-dark.svg`, `demo-overview.png`, `demo.mp4` (also `pi.image`/`pi.video` in `package.json`), and `social-preview.png`. README links use relative `./assets/...` paths for GitHub. Because `assets/` is outside the npm tarball, npmjs.com and `pi.image`/`pi.video` load them from `raw.githubusercontent.com`, which needs a public repo. Never change repo visibility without maintainer authorization. |
| `docs/` | `reference.md`, `troubleshooting.md`, and `README.md`. |

## Commands

```bash
npm ci                     # install exactly from package-lock.json
npm test                   # node --test "test/*.test.js"; must pass before every commit
npm run test:real-pi       # lifecycle + hot-reload drivers against the installed Pi CLI
```

`test:real-pi` needs `pi` on `PATH` (or `--pi PI_BIN`), and the lifecycle driver expects `@juicesharp/rpiv-todo` under `~/.pi/agent/npm/node_modules/`. In a silo image, pass `/opt/pi-agent/npm` directly:

```bash
node test/real-pi/lifecycle-driver.mjs --rpiv-todo /opt/pi-agent/npm/node_modules/@juicesharp/rpiv-todo
node test/real-pi/hot-reload-driver.mjs
```

CI runs `node --test --test-timeout=120000 "test/*.test.js"` on Node 22.19.0, 22, and 24 (Linux and macOS). It then packs the tarball and checks that it registers `dispatch`, `pair`, `dispatch_status`, `steer`, `cancel`, and `board`. Update that check in `.github/workflows/ci.yml` when you add or rename a tool.

## Rules that must not regress

- The reviewer sees only the clean-room packet (task, diff, `<pi-step>` summary, check results), plus the one `<pi-artifact-…>` block when `artifact` is set.
- An explicit model request that the agent cannot apply fails with `model_unavailable` before any prompt. Never fall back to another model.
- Project configuration loads only when `ctx.isProjectTrusted()` returns `true` and never redefines a built-in agent.
- Writes never escape the project directory through a symlink.
- Bug fixes start with a test that fails without the fix. Update `docs/reference.md` and `README.md` when a tool, parameter, stop reason, config format, or security property changes. Add new error messages to `docs/troubleshooting.md`.
- Commits use Conventional Commits (`fix(run-manager): …`), imperative summary of 72 characters or fewer, with why in the body. Follow [Commits and AI attribution](#commits-and-ai-attribution).
- This repository is public. Never commit secrets, personal host paths, usernames, or private repository names in code, tests, docs, fixtures, or diagrams.

## Commits and AI attribution

A human maintainer is accountable for every commit. Full rules: [CONTRIBUTING.md](CONTRIBUTING.md#sign-off-and-ai-assistance).

- Do not create commits, amend them, or push unless the maintainer explicitly asks you to in this session. A request to write code is not a request to commit.
- Never add `Signed-off-by:` or run `git commit -s`, `git commit --signoff`, or `git rebase --signoff` unless the maintainer explicitly directs you to sign off that reviewed change in this session.
- Never add `Co-authored-by:` for an AI tool, agent, or model.
- When drafting a commit message or PR with LLM help, put `Assisted-by: LLM` above any `Signed-off-by:` line, with no vendor or model name.
- State the human-vs-LLM boundary plainly in the body (first person `I` when drafting on the maintainer's behalf) and cite only checks actually run on that snapshot.
- Never put host paths, usernames, session IDs, transcript filenames, or private repository names in commit messages or PR text.

## Silo container workflow

Maintainers run agents on this repository in rootless siloai containers (`silo`). The image is built outside this repo and already includes Node.js, agent CLIs, headless Chromium, `@excalidraw/cli`, PlantUML, and Graphviz. Do not install system packages inside the container. Run from the repository root:

```bash
silo s                      # interactive shell
silo s -- -c 'npm test'     # one command, then exit
silo c                      # Claude Code;  silo cx = Codex;  silo pi = Pi
silo p c -- "prompt"        # print mode: one non-interactive answer, then exit
```

## Diagrams

Keep editable sources next to exports in `assets/` and commit both. Render locally with no API key or login.

Excalidraw (`@excalidraw/cli`, uses the image's Chromium):

```bash
excalidraw render assets/architecture.excalidraw --out assets/architecture-light.svg --theme light
excalidraw render assets/architecture.excalidraw --out assets/architecture-dark.svg --theme dark
excalidraw render assets/architecture.excalidraw --out /tmp/preview.png --scale 2    # quick visual check
excalidraw mermaid flow.mmd --out assets/flow.excalidraw    # Mermaid -> editable scene, then render as above
```

The committed SVGs carry hand-tuned colors (dark uses `#0d1117`). Diff re-exports against them and check both README themes before you replace them.

PlantUML (uses Graphviz `dot`):

```bash
plantuml -tsvg docs/sequence.puml     # writes docs/sequence.svg next to the source
plantuml -tpng docs/sequence.puml     # writes docs/sequence.png
```

Use SVG for README embeds. Use PNG only where SVG fails to render.
