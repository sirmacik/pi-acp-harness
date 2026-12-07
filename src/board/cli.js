import { parseArgs } from "node:util";
import { claim, load, read, review, save, status } from "../core/team-store.js";

const USAGE = `Usage: node src/board/cli.js --file <team.jsonl> <command> [options]

Commands:
  read                                         print the board
  claim  --id <task> --owner <who> [--title <title>]
  status --id <task> --status <status> [--note <note>]
  review --id <task> --text <text> [--author <who>]
`;

const OPTIONS = Object.fromEntries(["file", "id", "title", "owner", "status", "note", "author", "text"].map((name) => [name, { type: "string" }]));

function fail(message) {
  process.stderr.write(`Error: ${message}\n\n${USAGE}`);
  process.exit(2);
}

let values, positionals;
try {
  ({ values, positionals } = parseArgs({ args: process.argv.slice(2), options: OPTIONS, strict: true, allowPositionals: true }));
} catch (err) {
  fail(err.message);
}
const [command, ...extra] = positionals;
if (!values.file) fail("--file is required");
if (!command) fail("a command is required");
if (extra.length) fail(`unexpected arguments: ${extra.join(" ")}`);

try {
  let doc = load(values.file);
  if (command === "claim") doc = claim(doc, { id: values.id, title: values.title, owner: values.owner });
  else if (command === "status") doc = status(doc, { id: values.id, status: values.status, note: values.note });
  else if (command === "review") doc = review(doc, { id: values.id, author: values.author, text: values.text });
  else if (command !== "read") fail(`unknown command: ${command}`);
  save(values.file, doc);
  process.stdout.write(`${JSON.stringify(read(doc))}\n`);
} catch (err) {
  fail(err.message);
}
