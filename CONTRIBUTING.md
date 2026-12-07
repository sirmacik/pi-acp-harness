# Contributing to pi-acp-harness

This guide covers local setup, required checks, and commit rules.

## Setup

You need Node.js 22.19.0 or later.

```bash
git clone https://github.com/sirmacik/pi-acp-harness.git
cd pi-acp-harness
npm ci
npm test
```

The test suite uses `test/fixture-agent.js`, so it makes no model calls and needs no subscription or API key.

To test a local checkout in Pi, run `pi --extension ./index.js` from the repository or install it with `pi install ./path/to/pi-acp-harness`.

After you edit files under `src/`, run `/reload` in Pi. `index.js` re-imports `src/` from disk on each reload, and `/dispatch-revision` shows the active source revision and load number. Edits to `index.js` still require a full Pi restart because Pi caches that entry file for the process lifetime.

`npm run test:real-pi` tests the installed Pi CLI against a copy of the package. `test/real-pi/hot-reload-driver.mjs` edits that copy while Pi runs and confirms that `/reload` picks up the change.

## Project layout

| Path | Contents |
|---|---|
| `index.js` | Pi entry point. Reloads `src/` from disk on every extension load. |
| `src/extension/` | Pi extension shim: tool definitions, seat resolution, completion messages. |
| `src/core/` | Registry, ACP session pool, change tracker, checks, paired loop, run manager, team log. No Pi imports. |
| `src/board/cli.js` | CLI access to `.pi-dispatch/team.jsonl`. |
| `src/collaboration.js` | Canonical lists of tools, seats, board commands, and stop reasons. |
| `test/` | `node:test` suites and `fixture-agent.js`. |
| `docs/` | User reference and troubleshooting. |
| `assets/` | README diagram and walkthrough media. |

## Make a change

1. Open an issue before you add a feature or change behavior.
2. Keep each pull request to one concern.
3. Add or update tests for every behavior change. Start bug fixes with a failing test.
4. Run `npm test` (CI runs Node 22.19.0, 22, and 24 on Linux and macOS).
5. Sign off every commit with `git commit -s`, and disclose LLM help with `Assisted-by: LLM`. Read [Sign-off and AI assistance](#sign-off-and-ai-assistance).
6. Update [docs/reference.md](docs/reference.md) and [README.md](README.md) when you change a tool, parameter, stop reason, config format, or security rule. Add new errors to [docs/troubleshooting.md](docs/troubleshooting.md).
7. Keep README media on relative `./assets/...` paths so GitHub renders them. Because `assets/` is outside the npm tarball, npmjs.com resolves those paths (plus `pi.image` and `pi.video` in `package.json`) against `raw.githubusercontent.com`, which works only when the GitHub repository is public.

Do not regress these rules:

- Reviewers see only the clean-room packet: task, diff, `<pi-step>` summary, and check results, plus the one `<pi-artifact-…>` block when `artifact` is set.
- If an agent cannot apply an explicit model request, the run fails with `model_unavailable` before any prompt and never falls back.
- Project config loads only when `ctx.isProjectTrusted()` returns `true`, and it never redefines a built-in agent.
- Writes never follow a symlink out of the project directory.

## Commit messages

Use [Conventional Commits](https://www.conventionalcommits.org): `type(scope): summary`, such as `fix(run-manager): resolve '..' after a symlink with realpath`. Common types are `feat`, `fix`, `docs`, `test`, `refactor`, and `chore`. Use the imperative mood in the summary and keep it to 72 characters or fewer. Explain why in the body.

End the message with trailers in this order:

```text
Assisted-by: LLM
Signed-off-by: Your Name <you@example.com>
```

Add `Assisted-by: LLM` only when an LLM helped with the change. `Signed-off-by:` is always the last line.

## Sign-off and AI assistance

This project follows the human-accountability rules of the Linux kernel and GCC.

- A human is responsible for every commit. You must understand each line you submit, run the checks yourself, and answer review questions about the change.
- `Signed-off-by:` certifies the [Developer Certificate of Origin](https://developercertificate.org/). Use your real name and an email address you control. Only a human adds it, or explicitly directs an agent in the session to apply it after reviewing the exact change.
- If an LLM generated or materially changed code, tests, docs, or diagrams, add `Assisted-by: LLM` above `Signed-off-by:`. Do not add a vendor, product, or model name. You may list non-LLM analysis tools after `LLM`, such as `Assisted-by: LLM eslint`.
- In the commit body or pull request, state plainly what you designed, changed, and verified versus what the LLM drafted. Name only checks you actually ran on that change.
- Never use `Co-authored-by:` for an AI tool, agent, or model. Use `Co-authored-by:` only for human co-authors.
- AI agents do not commit, amend, or push on their own. An agent may create a commit only when the maintainer explicitly asks in that session, and only after the maintainer reviews or approves the change and sign-off.

CI does not enforce these trailers; maintainers check them before merge.

## License

Contributions fall under the Apache License, Version 2.0 (`Apache-2.0`), the project license.

## Security issues

Report vulnerabilities privately under [SECURITY.md](SECURITY.md), not in public issues.
