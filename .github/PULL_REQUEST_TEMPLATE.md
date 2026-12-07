## Summary

<!-- Describe what this change does and why. Link the issue if one exists, e.g. "Closes #123". -->

## AI assistance

<!-- If an LLM helped, state plainly what you designed, changed, and verified versus what the LLM drafted. Write "None" if no LLM helped. Do not name a vendor or model. -->

## Checklist

- [ ] Keeps one concern per PR, and new features or behavior changes had a prior issue discussion.
- [ ] Adds or updates tests for changed behavior (bug fixes start with a failing test).
- [ ] Passes `npm test` (CI runs Node 22.19.0, 22, and 24 on Linux and macOS).
- [ ] Updates [docs/reference.md](../docs/reference.md) (and [README.md](../README.md) if affected) when you change a tool, parameter, stop reason, config format, or security property.
- [ ] Preserves the rules in [CONTRIBUTING.md](../CONTRIBUTING.md): clean-room packet, no model fallback, trust-gated config, no symlink escapes.
- [ ] Uses [Conventional Commits](https://www.conventionalcommits.org) with a summary of 72 characters or fewer and why in the body.
- [ ] Every commit ends with a human `Signed-off-by:` certifying the [Developer Certificate of Origin](https://developercertificate.org/) (`git commit -s`).
- [ ] Every commit with LLM-assisted code, tests, docs, or diagrams places `Assisted-by: LLM` above `Signed-off-by:`, with no AI `Co-authored-by:`.
- [ ] I understand every line in this PR and can answer review questions about it.
