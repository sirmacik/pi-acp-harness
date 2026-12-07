import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const cli = join(import.meta.dirname, "..", "src", "board", "cli.js");

function board(file, args) {
  const run = spawnSync(process.execPath, [cli, ...args, "--file", file], { encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  return JSON.parse(run.stdout);
}

test("the board CLI writes claims and reviews as readable JSON lines", () => {
  const file = join(mkdtempSync(join(tmpdir(), "pi-board-")), "team.jsonl");
  board(file, ["claim", "--id", "T1", "--title", "Implement", "--owner", "claude"]);
  board(file, ["status", "--id", "T1", "--status", "ready_for_review", "--note", "diff attached"]);
  const seen = board(file, ["review", "--id", "T1", "--author", "codex", "--text", "Ship it"]);
  assert.equal(seen.tasks[0].id, "T1");
  assert.equal(seen.tasks[0].owner, "claude");
  assert.equal(seen.tasks[0].status, "ready_for_review");
  assert.equal(seen.reviews[0].text, "Ship it");
  assert.deepEqual(board(file, ["read"]), seen);
  const lines = readFileSync(file, "utf8").trim().split("\n");
  assert.equal(lines.length, 3);
  assert.match(lines[2], /^\{"ts":"[^"]+","type":"review","taskId":"T1","author":"codex","text":"Ship it"\}$/);
});

test("the board CLI reads --file before the command and rejects bad arguments with usage and exit 2", () => {
  const file = join(mkdtempSync(join(tmpdir(), "pi-board-")), "team.jsonl");
  const cli2 = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
  const claimed = cli2("--file", file, "claim", "--id", "T1", "--owner", "me");
  assert.equal(claimed.status, 0, claimed.stderr);
  const read = cli2("--file", file, "read");
  assert.equal(read.status, 0, read.stderr);
  assert.equal(JSON.parse(read.stdout).tasks[0].id, "T1");
  for (const [args, message] of [
    [["--file", file, "claim", "--id"], /--id/],
    [["--file", file, "claim", "--id", "--title", "X"], /'--id' argument is ambiguous/],
    [["--file", file, "frob"], /unknown command: frob/],
    [["--file", file, "read", "extra"], /unexpected arguments: extra/],
    [["--file", file, "read", "--bogus", "1"], /bogus/],
    [["read"], /--file is required/],
    [["--file", file], /a command is required/],
    [["--file", file, "claim", "--id", "T2"], /claim needs owner/],
  ]) {
    const run = cli2(...args);
    assert.equal(run.status, 2, `${args.join(" ")}: ${run.stderr}`);
    assert.match(run.stderr, message);
    assert.match(run.stderr, /Usage: node src\/board\/cli\.js/);
    assert.doesNotMatch(run.stderr, /\n\s+at /, "no stack trace");
  }
  assert.equal(readFileSync(file, "utf8").trim().split("\n").length, 1);
});
