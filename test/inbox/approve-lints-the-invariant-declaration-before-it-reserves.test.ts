/**
 * W1-T14316 — `rmd approve` lints a draft for its design-invariant declaration BEFORE it reserves an id.
 *
 * The push floor asks a new task for `INVARIANT <slug>:` or `NO-INVARIANTS:` (design-invariant-proof). Approve asked
 * too, but only in the relint that follows `materializeDraftTaskIds`, so a bare draft had already minted and reserved
 * its ids when the refusal came. Here one draft is replayed through the push floor's options and through the
 * materializer: the suite fails when approve accepts what the push floor blocks, or reserves before it refuses.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  materializeDraftTaskIds,
  relintRatificationFragment,
  substitutePlaceholderIds,
  writeRatificationShards,
  type DraftTaskIdMintDeps,
} from "#src/lib/inbox.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { lintTask } from "#src/lib/task-linter.js";

const BARE = "";
const INVARIANT = [
  "    INVARIANT keeps-the-reader: the reader still returns the same rows for a legacy receipt.",
].join("\n");
const NO_INVARIANTS = "    NO-INVARIANTS: the fixture drafts one new task only; no prior behavior changes.";

/** One drafted implement task whose design holds `declaration` (or no design line at all when empty). */
function draft(declaration: string, slug = "keeps-the-reader"): string {
  const proof = declaration.includes("INVARIANT ")
    ? [`    - claim: "invariant:${slug} the reader still returns the same rows"`, '      proof: "unit test: the reader still returns the same rows"', "      kind: guard"]
    : [];
  return [
    "- id: NEW-1",
    '  title: "Read the receipt rows through one reader"',
    "  repo: remudero",
    "  depends_on: []",
    "  type: implement",
    "  verify: auto",
    "  risk: medium",
    "  status: queued",
    "  attempts: 0",
    "  origin: \"architect\"",
    "  files:",
    "    - src/lib/inbox.ts",
    "  design: |",
    "    Read the rows through the one reader.",
    ...(declaration ? [declaration] : []),
    "  acceptance:",
    '    - claim: "the receipt rows are read through one reader"',
    '      proof: "unit test: the receipt rows are read through one reader"',
    ...proof,
    "",
  ].join("\n");
}

/** Mint and reserve deps that record every call, so a refusal can be shown to have reserved nothing. */
function recordingDeps(): DraftTaskIdMintDeps & { minted: number; reserved: Array<[number, number]> } {
  const deps = {
    minted: 0,
    reserved: [] as Array<[number, number]>,
    mint() {
      deps.minted += 1;
      return { n: 500, degraded: [] };
    },
    reserveBlock(startId: number, count: number) {
      deps.reserved.push([startId, count]);
      return { ids: Array.from({ length: count }, (_, i) => startId + i) };
    },
  };
  return deps;
}

/** The push floor's own verdict on the draft: the design-invariant-proof blocks `lintTask` raises with the declaration required. */
function pushFloorBlocksInvariant(fragmentYaml: string): boolean {
  return parseTasksFromYaml(fragmentYaml, "push floor").some((task) =>
    lintTask(task, { requireDesignInvariantDeclaration: true }).violations
      .some((v) => v.check === "design-invariant-proof" && v.severity === "block"));
}

const STAMP = "- P-invariants (plan) — RATIFIED 2026-12-19 -> NEW-1.";

test("W1-T14316 criterion 1: a draft declaring neither INVARIANT nor NO-INVARIANTS is refused naming design-invariant-proof before any id is reserved or shard written", () => {
  const deps = recordingDeps();
  const result = materializeDraftTaskIds({ fragmentYaml: draft(BARE), stampLine: STAMP }, deps);

  assert.equal(result.ok, false, "approve must refuse what the push floor blocks");
  if (result.ok) return;
  assert.match(result.reason, /\[design-invariant-proof\]/, `the refusal names the check: ${result.reason}`);
  assert.match(result.reason, /NEW-1|neither `INVARIANT <slug>: <statement>` nor `NO-INVARIANTS: <reason>`/);
  assert.equal(deps.minted, 0, "nothing is minted for a refused draft");
  assert.deepEqual(deps.reserved, [], "nothing is reserved for a refused draft");

  // The same bare draft written through the shard writer files nothing.
  const writes: string[] = [];
  assert.throws(
    () => writeRatificationShards(
      "/nowhere", draft(BARE).replace("NEW-1", "W1-T501"), "P-invariants",
      { mkdirSync: (dir) => void writes.push(dir), writeFileSync: (path) => void writes.push(path) },
      (...parts) => parts.join("/"),
    ),
    /design-invariant-proof/,
  );
  assert.deepEqual(writes, [], "no shard directory or file is written for a refused draft");

  // Replay: approve accepts a draft exactly when the push floor does not block it.
  for (const [name, fragment] of [["bare", draft(BARE)], ["INVARIANT", draft(INVARIANT)], ["NO-INVARIANTS", draft(NO_INVARIANTS)]] as const) {
    const replay = materializeDraftTaskIds({ fragmentYaml: fragment, stampLine: STAMP }, recordingDeps());
    assert.equal(replay.ok, !pushFloorBlocksInvariant(fragment), `${name}: approve and the push floor must agree`);
  }
});

test("W1-T14316 criterion 2: invariant lint-never-invents-a-declaration — a draft declaring either form files byte for byte as before, and none is added to one that declares neither", () => {
  for (const fragment of [draft(INVARIANT), draft(NO_INVARIANTS)]) {
    const deps = recordingDeps();
    const result = materializeDraftTaskIds({ fragmentYaml: fragment, stampLine: STAMP }, deps);
    assert.equal(result.ok, true, JSON.stringify(result));
    if (!result.ok) return;
    assert.deepEqual(deps.reserved, [[500, 1]], "a declared draft is minted and reserved as it always was");
    assert.equal(
      result.fragmentYaml,
      substitutePlaceholderIds(fragment, new Map([["NEW-1", "W1-T500"]])),
      "the only bytes that move are the placeholder ids",
    );
    const relinted = relintRatificationFragment(result.fragmentYaml, "P-invariants");
    assert.equal(relinted.ok, true, JSON.stringify(relinted));
  }

  const bare = draft(BARE);
  const deps = recordingDeps();
  const refused = materializeDraftTaskIds({ fragmentYaml: bare, stampLine: STAMP }, deps);
  assert.equal(refused.ok, false);
  assert.equal("fragmentYaml" in refused, false, "a refused draft returns no fragment, so no declaration was written into one");
  assert.deepEqual(deps.reserved, [], "and nothing was reserved for it");
  const relinted = relintRatificationFragment(bare.replace("NEW-1", "W1-T501"), "P-invariants");
  assert.equal(relinted.ok, false, "the relint refuses the bare draft rather than repairing it");
  if (relinted.ok) return;
  assert.match(relinted.reason, /\[design-invariant-proof\]/);
  assert.doesNotMatch(relinted.reason, /INVARIANT [a-z]/, "the refusal does not carry a declaration it invented");
});
