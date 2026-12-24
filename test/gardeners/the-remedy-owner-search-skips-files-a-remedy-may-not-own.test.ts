// W1-T17830 — the owner search stopped at the first term with any hit, then a separate rule refused the file it had chosen.
// A cause priced at 38.64 PR-hours paged a person that way: its reason matched no source text, the search fell back to the
// owner's name, `fix-lane`, and the top hit was a data file where that word is a folder name.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import type { OwnerSearch } from "#src/lib/ci-friction-remedy.js";
import { FIX_LANE_LADDER } from "#src/lib/fix-lane-gardener.js";
import { draftShard, type FlowAction, ladderGardenSpec, type LadderKind } from "#src/lib/flow-remedy-gardener.js";
import { loadPlanFromYaml } from "#src/lib/plan.js";
import { RMD_TMP_PREFIX } from "#src/lib/tmp.js";

const REASON = "fix-lane:rule-checks-failed-on-ci-log-fix-strike";
const CAUSE = `own-red:${REASON}`;
const FOLDERS = "scripts/test-placement/test-folders.tsv";
const OWN = "src/lib/fix-lane-gardener.ts";
const SWEEP = "src/lib/sweep.ts";
type Hits = Record<string, Array<{ file: string; hits: number }>>;

const actionOf = (over: Partial<FlowAction> = {}, owners = ["fix-lane"]): FlowAction => ({
  class: "draft", target: `fix-lane:${CAUSE}`, origin: `fix-lane:${CAUSE}`, rung: 1, population: [38.64],
  charges: owners.map((owner, i) => ({ pr: 100 + i, key: CAUSE, start: 0, end: 1, hours: 1, reason: REASON, owner })),
  price: { key: CAUSE, hours: 38.64, prs: 1, owners }, reason: `Observed cause: ${CAUSE}`, ...over,
});

const searchOf = (hits: Hits): OwnerSearch & { calls: string[] } => {
  const calls: string[] = [];
  return { calls, filesContaining: (term) => { calls.push(term); return hits[term] ?? []; }, fileExists: () => true };
};

const drafted = (search: OwnerSearch, action = actionOf(), kind: LadderKind = FIX_LANE_LADDER): string | undefined =>
  loadPlanFromYaml(draftShard(action, "W1-T96789", search, kind), "fixture:W1-T96789").tasks[0]!.files![0];

/** The garden's own apply over one action: what it escalated, and whether it filed. */
function applied(search: OwnerSearch, action: FlowAction): { filed: string[]; escalations: string[] } {
  const root = mkdtempSync(join(tmpdir(), `${RMD_TMP_PREFIX}t17830-`));
  try {
    const escalations: string[] = [];
    const spec = ladderGardenSpec({ repoRoot: root, stateDir: root, log: () => {}, openWorkspace: () => { throw new Error("unexpected workspace"); } }, {
      kind: FIX_LANE_LADDER, inventory: () => { throw new Error("already inventoried"); },
      sources: { mintTaskId: () => "W1-T96789", ownerSearch: search, escalate: (e) => { escalations.push(e.detail); return "https://example.test/issue/1"; } },
    });
    const ws = { root, branch: "fixture", land: () => { throw new Error("no publication"); }, dispose: () => {} };
    const landing = spec.apply(ws, { actions: [action], acting: ["draft" as const] }, {}, ["W1-T96789"]);
    assert.equal(existsSync(join(root, "plan/tasks.d")), landing !== undefined, "a refused remedy writes nothing");
    return { filed: landing?.paths ?? [], escalations };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("W1-T17830 the owner search passes over files a remedy may not own", () => {
  // The best file of a term that also finds a data file and the ladder's own module, which both hit more often.
  const mixed = searchOf({ [REASON]: [{ file: FOLDERS, hits: 111 }, { file: OWN, hits: 40 }, { file: "src/lib/fix.ts", hits: 2 }, { file: SWEEP, hits: 9 }] });
  assert.equal(drafted(mixed), SWEEP);
  assert.deepEqual(mixed.calls, [REASON], "a term with an ownable file ends the search");
  // A term that finds only files a remedy may not own does not end it: the next term is asked.
  const later = searchOf({ [REASON]: [{ file: FOLDERS, hits: 111 }, { file: OWN, hits: 40 }], "own-red": [{ file: SWEEP, hits: 3 }] });
  assert.equal(drafted(later), SWEEP);
  assert.equal(applied(later, actionOf()).filed.length, 1);
});

test("W1-T17830 the owner search does not match on the owner's name", () => {
  // The live cause: only the owner's name and the blocker match anything, and the name's own hit is a file a remedy could own.
  const hits: Hits = { "fix-lane": [{ file: "src/lib/unrelated.ts", hits: 111 }], "own-red": [{ file: SWEEP, hits: 3 }] };
  const byName = searchOf(hits);
  assert.equal(drafted(byName), SWEEP);
  assert.ok(!byName.calls.includes("fix-lane"), JSON.stringify(byName.calls));
  // A name that only a charge carries is an owner's name too.
  const byCharge = searchOf(hits);
  const action = actionOf();
  assert.equal(drafted(byCharge, { ...action, price: { ...action.price, owners: [] } }), SWEEP);
  assert.ok(!byCharge.calls.includes("fix-lane"), JSON.stringify(byCharge.calls));
  // Control: the same word is searched when it is no owner of the cause, so the skip is what changed the answer.
  const control = searchOf(hits);
  assert.equal(drafted(control, actionOf({}, ["review"])), "src/lib/unrelated.ts");
});

test("W1-T17830 a cause with no file a remedy may own is still refused", () => {
  // Two terms each find an unownable file; the first term's file is the one named, as before.
  const search = searchOf({ [REASON]: [{ file: FOLDERS, hits: 111 }], "own-red": [{ file: OWN, hits: 40 }] });
  const { filed, escalations } = applied(search, actionOf());
  assert.deepEqual(filed, []);
  assert.equal(escalations.length, 1);
  assert.match(escalations[0]!, /the owner file scripts\/test-placement\/test-folders\.tsv is not a source module/);
});

test("W1-T17830 a file the failed prior remedy used is still refused", () => {
  const prior = { task: { id: "W1-T1", files: [SWEEP], origin: "x" } as never, effect: { reason: "did not fall" } as never };
  const search = searchOf({ [REASON]: [{ file: SWEEP, hits: 9 }, { file: "src/lib/fix.ts", hits: 2 }], "own-red": [{ file: "src/lib/other.ts", hits: 3 }] });
  const { filed, escalations } = applied(search, actionOf({ prior }));
  assert.deepEqual(filed, []);
  assert.match(escalations[0]!, /the owner file src\/lib\/sweep\.ts is the file previous remedy W1-T1 already used/);
});
