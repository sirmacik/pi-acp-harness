import assert from "node:assert/strict";
import test from "node:test";
import { stateHash, ThrashDetector } from "../src/core/anti-thrashing.js";

test("the state hash ignores order and distinguishes content and deletion", () => {
  const a = { path: "a.js", after: "h1" };
  const b = { path: "b.js", after: "h2" };
  assert.equal(stateHash([a, b]), stateHash([b, a]));
  assert.notEqual(stateHash([a, b]), stateHash([a, { ...b, after: "h3" }]));
  assert.notEqual(stateHash([a]), stateHash([{ path: "a.js", after: null }]));
  assert.notEqual(stateHash([a]), stateHash([{ path: "c.js", after: "h1" }]));
  assert.match(stateHash([]), /^[0-9a-f]{64}$/);
});

test("the detector reports repeated states as stalled or oscillation", () => {
  const detector = new ThrashDetector();
  assert.deepEqual(detector.observe("A", 1), { repeated: false });
  assert.deepEqual(detector.observe("B", 2), { repeated: false });
  assert.deepEqual(detector.observe("A", 3), { repeated: true, firstRound: 1, kind: "oscillation" });
  assert.deepEqual(detector.observe("B", 3), { repeated: true, firstRound: 2, kind: "stalled" });
  assert.equal(detector.size, 2);
});
