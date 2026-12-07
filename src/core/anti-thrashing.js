import { createHash } from "node:crypto";

export const DELETED = "<deleted>";

// sha256 over the sorted (path, contentHash) manifest of files changed since baseline. In a run with
// a research artifact, `artifact` (the artifact's sha256) is part of the state, so a round that
// changes only the artifact is progress. A NUL-prefixed entry cannot collide with a path.
export function stateHash(changes, { artifact } = {}) {
  const manifest = changes.map((c) => [c.path, c.after ?? DELETED]).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const hash = createHash("sha256");
  for (const [path, contentHash] of manifest) hash.update(`${path}\0${contentHash}\n`);
  if (artifact) hash.update(`\0artifact\0${artifact}\n`);
  return hash.digest("hex");
}

// Remembers every state a run has reached; a repeat means the loop is going in circles.
export class ThrashDetector {
  #seen = new Map(); // hash -> first round

  observe(hash, round) {
    const firstRound = this.#seen.get(hash);
    if (firstRound !== undefined) {
      return { repeated: true, firstRound, kind: firstRound === round - 1 ? "stalled" : "oscillation" };
    }
    this.#seen.set(hash, round);
    return { repeated: false };
  }

  get size() {
    return this.#seen.size;
  }
}
