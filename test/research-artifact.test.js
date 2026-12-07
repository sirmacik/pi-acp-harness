import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Value } from "typebox/value";
import { stateHash } from "../src/core/anti-thrashing.js";
import { ChangeTracker } from "../src/core/change-tracker.js";
import { ARTIFACT_LIMITS, artifactTag, buildReviewPacket, extractArtifact, normalizeArtifactContract, RunController, runPair, STOP } from "../src/core/pair-loop.js";
import { fakePi, fixtureProject, settle } from "./helpers.js";

const quiesce = { intervalMs: 5, maxMs: 200 };
const contract = (input = {}) => normalizeArtifactContract(input);

function setup(files = {}) {
  const cwd = realpathSync(mkdtempSync(join(tmpdir(), "pi-research-")));
  for (const [path, content] of Object.entries(files)) writeFileSync(join(cwd, path), content);
  return { cwd, tracker: new ChangeTracker({ cwd, runDir: join(cwd, ".pi-dispatch", "runs", "r1") }) };
}

// A scripted session: step n handles prompt n; the last step repeats.
function fake(steps) {
  let started;
  const firstPrompt = new Promise((resolve) => { started = resolve; });
  const session = {
    firstPrompt,
    prompts: [],
    cancelHook: null,
    async prompt(text) {
      session.prompts.push(text);
      started();
      const step = steps[Math.min(session.prompts.length, steps.length) - 1];
      return { stopReason: "end_turn", thoughts: "", ...(await step(text, session)) };
    },
    async cancelTurn() {
      session.cancelHook?.();
    },
  };
  return session;
}

const report = (findings, { sources = "- https://example.test/source", extra = "" } = {}) =>
  `## Findings\n${findings}\n\n## Sources\n${sources}\n${extra}`;
// The run's delimiter, as the builder learns it from its prompt.
const tagOf = (prompt) => /<(pi-artifact-[0-9a-f]{12})>/.exec(prompt)?.[1];
const T = "pi-artifact-0123456789ab";
const wrap = (body, tag = T) => `<${tag}>\n${body}\n</${tag}>`;
// A builder reply: private narration around one designated artifact block and a step summary.
const reply = (artifactBody, step = "updated the report") => (prompt) => ({
  text: `MONOLOGUE private narration\n${wrap(artifactBody, tagOf(prompt))}\nMORE-CHATTER\n<pi-step>${step}</pi-step>`,
  thoughts: "SECRET-THOUGHT",
});
// A raw builder reply; a function gets the run's tag.
const raw = (text) => (prompt) => ({ text: typeof text === "function" ? text(tagOf(prompt)) : text, thoughts: "SECRET-THOUGHT" });
const verdict = (v) => () => ({ text: `<pi-verdict>${JSON.stringify({ verdict: v, summary: v, findings: [] })}</pi-verdict>` });
const RESEARCH = { name: "research report", requiredSections: ["Findings", "Sources"] };

test("the artifact contract is opt-in, defaulted, and strictly validated", () => {
  assert.equal(normalizeArtifactContract(undefined), null);
  assert.equal(normalizeArtifactContract(null), null);
  assert.deepEqual({ ...contract() }, { name: "research artifact", maxBytes: 65_536, requiredSections: [] });
  assert.deepEqual([...contract({ requiredSections: [" Findings "] }).requiredSections], ["Findings"]);
  for (const [input, pattern] of [
    [[], /must be an object/],
    ["report", /must be an object/],
    [{ extra: 1 }, /artifact.extra is not a supported field/],
    [{ maxBytes: 0 }, /maxBytes must be an integer/],
    [{ maxBytes: 1.5 }, /maxBytes must be an integer/],
    [{ maxBytes: ARTIFACT_LIMITS.maxBytes + 1 }, /maxBytes must be an integer from 1 to 262144/],
    [{ name: "" }, /artifact.name must be a non-empty single-line string/],
    [{ name: "a\nb" }, /single-line/],
    [{ requiredSections: "Findings" }, /must be an array/],
    [{ requiredSections: ["Findings", "findings"] }, /lists 'findings' twice/],
    [{ requiredSections: Array.from({ length: 51 }, (_, i) => `s${i}`) }, /at most 50/],
  ]) {
    assert.throws(() => normalizeArtifactContract(input), pattern, JSON.stringify(input));
  }
});

test("extractArtifact accepts only a closed, unambiguous, non-empty, bounded block with every required section", () => {
  const c = contract(RESEARCH);
  const ok = extractArtifact(`noise ${wrap(report("F1"))} tail`, c, T);
  assert.equal(ok.status, "complete");
  assert.equal(ok.content, report("F1").trimEnd());
  assert.match(ok.sha256, /^[0-9a-f]{64}$/);

  const problems = (text, cc = c) => extractArtifact(text, cc, T).problems?.join(" | ") ?? "";
  assert.match(problems("no block here"), /no <pi-artifact-0123456789ab> block/);
  assert.match(problems(`<${T}>\n${report("F1")}`), /not closed .* looks truncated/);
  // A closed block followed by a new unclosed one is a truncated second attempt, not the first block.
  assert.match(problems(`${wrap(report("old"))} <${T}>${report("new")}`), /not closed/);
  assert.match(problems(wrap("  "), contract()), /block is empty/);
  assert.match(problems(wrap("## Findings\nF")), /required section 'Sources' is missing/);
  assert.match(problems(wrap("## Findings\n\n## Sources\n- s")), /required section 'Findings' is empty/);
  // A heading inside a fenced code block is not a section.
  assert.match(problems(wrap("## Findings\nF\n```\n## Sources\n```")), /'Sources' is missing/);
  // Headings match case-insensitively, with closing #s, and the last of several blocks wins.
  assert.equal(extractArtifact(`${wrap("draft")}${wrap("# findings #\nF\n### SOURCES\ns")}`, c, T).status, "complete");
  // The run's own delimiter nested, or a stray closing one, is ambiguous: nothing is guessed.
  assert.match(problems(wrap(`${report("F")}\n${wrap("inner")}`)), /opens again before the open block is closed; the delimiters are ambiguous/);
  assert.match(problems(`</${T}> ${wrap(report("F"))}`), /appears without a matching/);
  // Another run's tag is just text.
  assert.equal(extractArtifact(wrap(report("F")), c, "pi-artifact-ffffffffffff").status, "incomplete");

  const small = contract({ maxBytes: 10 });
  const big = extractArtifact(wrap("ąąąąąąąąąą"), small, T);
  assert.equal(big.status, "incomplete");
  assert.equal(big.bytes, 20);
  assert.match(big.problems[0], /20 bytes, over the 10-byte limit; it was neither truncated nor forwarded/);
  assert.equal(big.content, undefined);
});

test("a document that quotes literal <pi-artifact> delimiters is forwarded whole", () => {
  const body = [
    "## Findings",
    "The old protocol framed artifacts like this:",
    "```xml",
    "<pi-artifact>example</pi-artifact>",
    "```",
    "Inline too: </pi-artifact> and <pi-artifact>.",
    "",
    "## Sources",
    "- TRAILING-SOURCE",
  ].join("\n");
  const found = extractArtifact(`MONOLOGUE ${wrap(body)} <pi-step>s</pi-step>`, contract(RESEARCH), T);
  assert.equal(found.status, "complete");
  assert.equal(found.content, body);
  assert.match(found.content, /TRAILING-SOURCE$/);
});

test("each run gets its own random delimiter", () => {
  const tags = new Set(Array.from({ length: 20 }, () => artifactTag()));
  assert.equal(tags.size, 20);
  for (const tag of tags) assert.match(tag, /^pi-artifact-[0-9a-f]{12}$/);
});

test("a state hash with an artifact differs from the file-only hash, which is unchanged without one", () => {
  const changes = [{ path: "a", after: "h" }];
  assert.equal(stateHash(changes), stateHash(changes, {}));
  assert.notEqual(stateHash(changes, { artifact: "1" }), stateHash(changes));
  assert.notEqual(stateHash([], { artifact: "1" }), stateHash([], { artifact: "2" }));
});

test("research rounds with new artifacts and no file changes are progress, and the packet carries only the artifact", async () => {
  const { tracker } = setup({ "keep.txt": "same\n" });
  const builder = fake([reply(report("FIRST-DRAFT"), "draft"), reply(report("SECOND-DRAFT"), "revised")]);
  const reviewer = fake([verdict("request_changes"), verdict("approve")]);
  const events = [];
  const result = await runPair({ task: "Research X. Constraint: cite sources.", builder, reviewer, tracker, quiesce, artifact: RESEARCH, onEvent: (e) => events.push(e) });
  assert.equal(result.stopReason, STOP.APPROVED);
  assert.equal(result.rounds.length, 2);
  assert.equal(result.oscillation, undefined);
  assert.deepEqual(result.changes, []);
  assert.equal(result.handoff.status, "complete");
  assert.equal(result.artifact.round, 2);
  assert.match(result.artifact.content, /SECOND-DRAFT/);
  assert.deepEqual(events.filter((e) => e.type === "handoff").map((e) => e.status), ["complete", "complete"]);

  const packet = reviewer.prompts[1];
  for (const expected of ["Research X. Constraint: cite sources.", "SECOND-DRAFT", "## Sources", "revised", "(empty diff)", "- (no files changed)", "research report (complete,", "did not check facts"]) {
    assert.ok(packet.includes(expected), expected);
  }
  for (const leaked of ["FIRST-DRAFT", "MONOLOGUE", "MORE-CHATTER", "SECRET-THOUGHT", tagOf(builder.prompts[0])]) assert.equal(packet.includes(leaked), false, leaked);
  const tag = tagOf(builder.prompts[0]);
  assert.ok(tag);
  assert.match(builder.prompts[0], new RegExp(`between the delimiters <${tag}> and </${tag}>[\\s\\S]*"Findings", "Sources"`));
  assert.equal(tagOf(builder.prompts[1]), tag, "the delimiter stays the same for the whole run");
  assert.match(builder.prompts[1], /Reviewer requested changes/);
});

test("an unchanged artifact with unchanged files is still detected as stalled", async () => {
  const { tracker } = setup({});
  const builder = fake([reply(report("SAME"))]);
  const reviewer = fake([verdict("request_changes")]);
  const result = await runPair({ task: "t", builder, reviewer, tracker, quiesce, artifact: RESEARCH, maxRounds: 4 });
  assert.equal(result.stopReason, STOP.OSCILLATION);
  assert.deepEqual(result.oscillation, { round: 2, firstRound: 1, kind: "stalled" });
  assert.equal(reviewer.prompts.length, 1);
});

test("an incomplete handoff skips checks and review and goes back to the builder", async () => {
  const { cwd, tracker } = setup({});
  writeFileSync(join(cwd, "check.js"), "require('fs').appendFileSync('.checks-ran','x')");
  const builder = fake([raw("MONOLOGUE no block <pi-step>forgot</pi-step>"), reply(report("DONE"))]);
  const reviewer = fake([verdict("approve")]);
  const result = await runPair({
    task: "t", builder, reviewer, tracker, quiesce, artifact: RESEARCH,
    checks: [{ name: "count", command: `${JSON.stringify(process.execPath)} check.js`, timeoutMs: 10_000 }],
  });
  assert.equal(result.stopReason, STOP.APPROVED);
  assert.equal(reviewer.prompts.length, 1);
  assert.match(result.rounds[0].handoff.problems.join(), /^the reply has no <pi-artifact-[0-9a-f]{12}> block with the research report$/);
  assert.equal(result.rounds[0].checksPassed, undefined, "checks did not run on the incomplete round");
  assert.equal(result.rounds[0].stateHash, undefined, "an incomplete round records no state");
  assert.equal(result.rounds[1].checksPassed, true);
  assert.match(builder.prompts[1], /research report handoff is incomplete, so the reviewer was not called:\n- the reply has no <pi-artifact-[0-9a-f]{12}> block/);
  assert.doesNotMatch(reviewer.prompts[0], /forgot|MONOLOGUE/);
});

test("an incomplete handoff on the last round stops with handoff_incomplete and never reaches the reviewer", async () => {
  for (const [builderReply, pattern] of [
    [raw((tag) => `<${tag}>\n${report("CUT-OFF")}`), /not closed/],
    [raw((tag) => `<${tag}>\n${report("OUTER")}\n<${tag}>inner</${tag}>\n</${tag}>`), /ambiguous/],
    [reply("x".repeat(70_000)), /70000 bytes, over the 65536-byte limit/],
    [reply("## Findings\nF\n"), /'Sources' is missing/],
  ]) {
    const { tracker } = setup({});
    const reviewer = fake([verdict("approve")]);
    const result = await runPair({ task: "t", builder: fake([builderReply]), reviewer, tracker, quiesce, artifact: RESEARCH, maxRounds: 1 });
    assert.equal(result.stopReason, STOP.HANDOFF_INCOMPLETE);
    assert.equal(reviewer.prompts.length, 0);
    assert.equal(result.handoff.status, "incomplete");
    assert.match(result.handoff.problems.join(" "), pattern);
    assert.equal(result.artifact, undefined);
  }
});

test("steering in research mode restarts the builder with the artifact contract", async () => {
  const { tracker } = setup({});
  const controller = new RunController();
  const builder = fake([
    (_text, session) => new Promise((resolve) => { session.cancelHook = () => resolve({ text: "", stopReason: "cancelled" }); }),
    reply(report("STEERED")),
  ]);
  const running = runPair({ task: "t", builder, reviewer: fake([verdict("approve")]), tracker, quiesce, controller, artifact: RESEARCH });
  await builder.firstPrompt;
  await controller.steer("add a caveat");
  const result = await running;
  assert.equal(result.stopReason, STOP.APPROVED);
  assert.match(builder.prompts[1], /Operator steering:\nadd a caveat[\s\S]*between the delimiters <pi-artifact-[0-9a-f]{12}>/);
});

test("without the opt-in a <pi-artifact> in the builder reply never reaches the reviewer", async () => {
  const { cwd, tracker } = setup({ "a.txt": "v0\n" });
  const builder = fake([() => {
    writeFileSync(join(cwd, "a.txt"), "v1\n");
    return { text: `<pi-artifact>\nPRIVATE-REPORT\n</pi-artifact><pi-step>step</pi-step>` };
  }]);
  const reviewer = fake([verdict("approve")]);
  const result = await runPair({ task: "t", builder, reviewer, tracker, quiesce });
  assert.equal(result.stopReason, STOP.APPROVED);
  assert.equal(reviewer.prompts[0].includes("PRIVATE-REPORT"), false);
  assert.equal("handoff" in result, false);
  assert.equal("artifact" in result, false);
  assert.doesNotMatch(builder.prompts[0], /pi-artifact/);
});

test("buildReviewPacket ignores an artifact without a contract", () => {
  const base = { task: "t", round: 1, step: null, changes: [], diff: "", checkReport: { results: [], mutatedFiles: [] } };
  assert.equal(buildReviewPacket({ ...base, artifact: { content: "X", bytes: 1 } }), buildReviewPacket(base));
});

test("the pair tool runs a research review end to end through ACP and reports the artifact without its content", async () => {
  const cwd = fixtureProject();
  const h = fakePi({ cwd });
  try {
    const res = await h.call("pair", {
      task: "Research topic. artifact:FIRST|SECOND review:request_changes,approve",
      builder: "fx-a",
      reviewer: "fx-b",
      artifact: { name: "research report", requiredSections: ["Findings", "Sources"], maxBytes: 4096 },
      mode: "sync",
    });
    const run = h.manager.list()[0];
    assert.equal(run.stopReason, "approved", run.error ?? "");
    assert.equal(res.details.handoff.status, "complete");
    assert.deepEqual(Object.keys(res.details.artifact).sort(), ["bytes", "name", "round", "sha256"]);
    assert.equal(res.details.artifact.round, 2);
    assert.deepEqual(res.details.artifactContract, { name: "research report", maxBytes: 4096, requiredSections: ["Findings", "Sources"] });
    assert.match(res.content[0].text, /Artifact: research report from round 2, \d+ bytes, sha256 [0-9a-f]{12}/);
    assert.match(run.result.artifact.content, /SECOND/);
    // The fixture reviewer reports whether builder narration or thoughts reached it.
    assert.match(run.output, /reviewing round 2; leaked=false/);
    assert.doesNotMatch(run.output, /leaked=true/);
  } finally {
    h.manager.closeAll();
  }
});

test("the pair tool reports handoff_incomplete, and rejects a bad contract before starting a run", async () => {
  const cwd = fixtureProject();
  const h = fakePi({ cwd });
  try {
    const bad = await h.call("pair", { task: "t", builder: "fx-a", reviewer: "fx-b", artifact: { maxBytes: 999_999_999 } });
    assert.equal(bad.isError, true);
    assert.equal(bad.details.error, "invalid_artifact");
    assert.equal(h.manager.list().length, 0);

    const res = await h.call("pair", { task: "artifact:MISSING|OPEN", builder: "fx-a", reviewer: "fx-b", artifact: {}, maxRounds: 2, mode: "sync" });
    assert.equal(res.details.stopReason, "handoff_incomplete");
    assert.match(res.content[0].text, /Handoff incomplete \(round 2\): a <pi-artifact-[0-9a-f]{12}> block is not closed/);
    assert.doesNotMatch(h.manager.list()[0].output, /reviewing round/);
    await settle(h.manager);
  } finally {
    h.manager.closeAll();
  }
});

test("the pair tool schema accepts the artifact contract and rejects values outside its bounds", () => {
  const h = fakePi({ cwd: fixtureProject() });
  const schema = h.tools.get("pair").parameters;
  const ok = { task: "t", artifact: { name: "report", requiredSections: ["Findings"], maxBytes: 1024 } };
  assert.equal(Value.Check(schema, ok), true);
  assert.equal(Value.Check(schema, { task: "t" }), true);
  for (const artifact of [{ maxBytes: 0 }, { maxBytes: ARTIFACT_LIMITS.maxBytes + 1 }, { name: "" }, { requiredSections: [""] }, { other: true }]) {
    assert.equal(Value.Check(schema, { task: "t", artifact }), false, JSON.stringify(artifact));
  }
});

test("through ACP, a quoted literal delimiter reaches the reviewer whole, and nested run delimiters stop the run", async (t) => {
  const cwd = fixtureProject();
  const h = fakePi({ cwd });
  t.after(() => h.manager.closeAll());
  const quoted = await h.call("pair", { task: "artifact:QUOTE", builder: "fx-a", reviewer: "fx-b", artifact: RESEARCH, mode: "sync" });
  assert.equal(quoted.details.stopReason, "approved", quoted.content[0].text);
  const run = h.manager.get(quoted.details.id);
  const packet = readFileSync(join(run.runDir, "round-1-review-packet.md"), "utf8");
  assert.match(packet, /QUOTED-EXAMPLE\n```xml\n<pi-artifact>example<\/pi-artifact>\n```\n\n## Sources\n- fixture source after the quote/);
  assert.match(run.result.artifact.content, /fixture source after the quote$/);

  const nested = await h.call("pair", { task: "artifact:NEST", builder: "fx-a", reviewer: "fx-b", artifact: {}, maxRounds: 1, mode: "sync" });
  assert.equal(nested.details.stopReason, "handoff_incomplete");
  assert.match(nested.content[0].text, /opens again before the open block is closed; the delimiters are ambiguous/);
  await settle(h.manager);
});

test("packet construction handles an artifact at the byte limit made of many backtick runs", () => {
  const c = contract({ maxBytes: ARTIFACT_LIMITS.maxBytes });
  const body = "`x".repeat(ARTIFACT_LIMITS.maxBytes / 2);
  const found = extractArtifact(wrap(body), c, T);
  assert.equal(found.status, "complete");
  assert.equal(found.bytes, ARTIFACT_LIMITS.maxBytes);
  const base = { task: "t", round: 1, step: null, changes: [], checkReport: { results: [], mutatedFiles: [] } };
  const packet = buildReviewPacket({ ...base, diff: "", artifact: found, contract: c });
  assert.ok(packet.includes(`\`\`\`markdown\n${body}\n\`\`\``));
  // The diff goes through the same fence, up to the tracker's 200000-character cap.
  assert.doesNotThrow(() => buildReviewPacket({ ...base, diff: "+`".repeat(100_000) }));
  // The fence still outgrows the longest run.
  assert.match(buildReviewPacket({ ...base, diff: "+``````````\n" }), /```````````diff\n\+``````````\n```````````/);
});

test("a heading ending in # keeps it, and only a bare fence closes a code block", () => {
  const sharp = contract({ requiredSections: ["C#", "F#"] });
  assert.equal(extractArtifact(wrap("## C#\nnotes\n## F# ##\nmore"), sharp, T).status, "complete");
  assert.equal(extractArtifact(wrap("## C#\r\nnotes\r\n## F# ##\r\nmore"), sharp, T).status, "complete");
  const sources = contract({ requiredSections: ["Sources"] });
  const problems = (text) => extractArtifact(text, sources, T).problems?.join(" | ") ?? "";
  // Text after closing markers makes the line code, so the heading after it is still in the fence.
  assert.match(problems(wrap("~~~\n~~~ still code\n## Sources\ns\n~~~")), /'Sources' is missing/);
  assert.match(problems(wrap("~~~\r\n## Sources\r\ns\r\n~~~\r\n")), /'Sources' is missing/);
  assert.match(problems(wrap("~~~\n> ~~~\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("- ~~~\n~~~\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("- ~~~\nx\n  ~~~\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("1.\t~~~\n   ~~~\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("- a\nb\n  ~~~\n~~~\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("-\n  ~~~\n~~~\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("-  \n  ~~~\n~~~\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("a\n-\n  ~~~\n- b\n  ## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("a\n2. x\n   ~~~\n2. y\n   ## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("- item\n  \t~~~\n  ## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("````js\n```` x\n## Sources\ns\n````")), /'Sources' is missing/);
  assert.match(problems(wrap("1. a\n2.  b\n    ~~~\n   ~~~\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("> a\n-\n  ~~~\n~~~\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("+ a\n10.  \n   ~~~~\n\t~~~\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("- a\n1.\n   ~~~\n  ~~~\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("100. a\n2. b\n   ~~~\n~~~\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("- a\n  ===\nb\n  ~~~\n    ~~~\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("- a\n  =\nb\n  ~~~\n    ~~~\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("- a\n  ***\nb\n  ~~~\n    ~~~\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("- a\n\u00a0\nlazy\n  ~~~\n~~~\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("~~~ title\u2028text\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("<!--\n## Sources\ns\n-->")), /'Sources' is missing/);
  assert.match(problems(wrap("<div>\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("</pre>\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("- a\n</pre>\n***\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("- \u00a0\n  ~~~\n~~~\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("- a\nuses C# code\n  ~~~\n~~~\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("<pi-verdict>\n~~~\n\n~~~\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("<!-->\n~~~\n\n~~~\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("<!-- note -->\n~~~\n-->\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("p\n*     code\nlazy\n  ~~~\n    ~~~\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("<script/>\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("- 100. b\n  \t~~~~\n   ## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("- a\n  \t---\nlazy\n  ~~~\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("- a\n  \t===\nlazy\n  ~~~\n## Sources\ns")), /'Sources' is missing/);
  assert.match(problems(wrap("10.   a\n    # h\n      ~~~\n      ## Sources\ns")), /'Sources' is missing/);
  assert.equal(extractArtifact(wrap("- a\n  \t> ~~~"), contract(), T).status, "incomplete");
  assert.equal(extractArtifact(wrap("-     code\n  \t* * *\n```a`\n   ## Sources\ns"), sources, T).status, "complete");
  assert.equal(extractArtifact(wrap("- > ---\n  ===\n</pre>\n## Sources\ns"), sources, T).status, "incomplete");
  assert.equal(extractArtifact(wrap("b c\n\t---\n-\n  ~~~\n## Sources\ns"), sources, T).status, "incomplete");
  assert.equal(extractArtifact(wrap("- a\n***\n  ~~~\n## Sources\ns"), sources, T).status, "incomplete");
  for (const body of [
    "> ~~~\n~~~\n\n## Sources\ns",
    "> <div>\n~~~\n\n## Sources\ns",
    ">\n~~~\n\n## Sources\ns",
    ">\n \n~~~\n\n## Sources\ns",
    "- a\n  > ~~~\n\n  ~~~\n~~~\n## Sources\ns",
  ]) {
    assert.equal(extractArtifact(wrap(body), sources, T).status, "incomplete", body);
  }
  for (const body of ["> ```\n\n> ```", "> <pre>\n\n> ~~~", "> ~~~\n\n> ~~~", "> <!--\n\n> ~~~"]) {
    assert.equal(extractArtifact(wrap(body), contract(), T).status, "incomplete", body);
  }
  const largeSources = contract({ requiredSections: ["Sources"], maxBytes: 262_144 });
  const deepQuote = `${"> ".repeat(32000)}text\n${"x\n".repeat(32000)}\n## Sources\ns`;
  const deepStart = performance.now();
  assert.equal(extractArtifact(wrap(deepQuote), largeSources, T).status, "complete");
  assert.equal(extractArtifact(wrap(`${"- ".repeat(32000)}a\n\n## Sources\ns`), largeSources, T).status, "complete");
  assert.ok(performance.now() - deepStart < 2000);
  assert.equal(extractArtifact(wrap("10.   a\n    # h\n      ~~~"), contract(), T).status, "incomplete");
  assert.equal(extractArtifact(wrap("  ## Sources\ns"), sources, T).status, "complete");
  assert.equal(extractArtifact(wrap("~~~ text\ncode\n~~~  \t\n## Sources\ns"), sources, T).status, "complete");
  assert.equal(extractArtifact(wrap("- ~~~\n  \t~~~\n## Sources\ns"), sources, T).status, "complete");
  // Trimming leading framing newlines + trailing whitespace handles large interior whitespace linearly.
  const spaceStart = performance.now();
  const spaced = extractArtifact(wrap(`a${" ".repeat(32_768)}b`), contract(), T);
  assert.equal(spaced.status, "complete");
  assert.equal(spaced.bytes, 32_770);
  assert.ok(performance.now() - spaceStart < 100);
  // A list-item fence closed at its content column lets following sections parse cleanly.
  assert.equal(extractArtifact(wrap("  - ```js\n    code\n    ```\n## Sources\ns"), sources, T).status, "complete");
  assert.equal(extractArtifact(wrap("10. ```js\n    code\n    ```\n## Sources\ns"), sources, T).status, "complete");
  // Framing line breaks (LF, CRLF, bare CR) are all stripped symmetrically before counting bytes.
  const two = contract({ maxBytes: 2 });
  for (const eol of ["\n", "\r\n", "\r"]) {
    const framed = extractArtifact(`<${T}>${eol}ab${eol}</${T}>`, two, T);
    assert.equal(framed.status, "complete", JSON.stringify(eol));
    assert.equal(framed.content, "ab");
    assert.equal(framed.bytes, 2);
    // An unclosed code fence fails closed even after valid required sections or with no sections.
    assert.match(problems(`<${T}>${eol}## Sources${eol}s${eol}\`\`\`diff${eol}+x${eol}</${T}>`), /unclosed code fence/);
    assert.equal(extractArtifact(`<${T}>${eol}body${eol}~~~text${eol}</${T}>`, contract(), T).status, "incomplete");
  }
});

test("a handoff_incomplete stop does not report an earlier round's checks", async () => {
  const { tracker } = setup({});
  const builder = fake([reply(report("F1")), raw("no block <pi-step>forgot</pi-step>")]);
  const reviewer = fake([verdict("request_changes")]);
  const result = await runPair({
    task: "t", builder, reviewer, tracker, quiesce, artifact: RESEARCH, maxRounds: 2,
    checks: [{ name: "ok", command: `${JSON.stringify(process.execPath)} -e 0`, timeoutMs: 10_000 }],
  });
  assert.equal(result.stopReason, STOP.HANDOFF_INCOMPLETE);
  assert.equal(result.rounds[0].checksPassed, true);
  assert.equal(result.checks, null);
});
