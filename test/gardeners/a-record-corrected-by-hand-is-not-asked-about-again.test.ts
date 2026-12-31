import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { fixedClock } from "#src/lib/clock.js";
import type { GardenerDeps } from "#src/lib/gardener.js";
import { parseTasksFromYaml } from "#src/lib/plan.js";
import { buildRedesignSources, redesignCandidates } from "#src/lib/redesign-gardener.js";
import { holdTaskForRefusal } from "#src/lib/refusal-amendment.js";
import { gitRepo } from "#test/helpers/git-repo.js";

// W1-T19612 was refused, corrected by hand in ops #9403 and released to build. 24 minutes later the redesign step reported
// it as held again: the edited hold line had changed the comment's text, so it signed as a refusal nobody had answered.

const ID = "W1-T100";
const SHARD = "plan/tasks.d/corrected.yaml";
const HELD = "this task is held from dispatch until its record changes; an Architect must make the change above";
const BY_HAND = "this task's record changed on 2026-12-29 by a session for the operator; the refusal above no longer holds it";

const record = (opts: { line?: string; files?: readonly string[] } = {}) => [
  `- id: ${ID}`, "  title: cover the entry point", "  repo: remudero", "  type: implement",
  "  verify: auto", "  risk: low", "  depends_on: []",
  `  # refusal-amendment (${ID}, run run-example, 2026-12-28T20:08:40.256Z): the worker refused criterion 1 [outside-declared-files]`,
  "  #   worker evidence: the cause is outside the declared files.",
  `  #   ${opts.line ?? HELD}`,
  "  status: queued", "  files:", ...(opts.files ?? ["src/example.ts"]).map((f) => `    - ${f}`),
  "  acceptance:", "    - claim: the entry point works", '      proof: "grep: entry in src/example.ts"', "",
].join("\n");

const corrected = record({ line: BY_HAND, files: ["src/example.ts", "src/cause.ts"] });

/** Which tasks the redesign step would ask the Architect about, read through its real sources. */
function fixture(t: TestContext) {
  const { dir: root } = gitRepo({ scope: t, kind: "redesign-corrected" });
  const stateDir = join(root, "state");
  for (const dir of ["plan/tasks.d", "src", "state"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "plan/tasks.yaml"), "[]\n");
  const deps: GardenerDeps = {
    repoRoot: root, stateDir, clock: fixedClock(Date.parse("2026-12-29T16:26:00Z")), seed: 1, log: () => {},
    mergedPlanLint: () => undefined, openWorkspace: () => { throw new Error("no workspace in this test"); },
  };
  return {
    /** The hold the sweep writes when a worker refuses `text`. */
    hold: (text: string) => holdTaskForRefusal(stateDir, parseTasksFromYaml(text, SHARD)[0]!,
      [{ criterion: 1, refusalClass: "outside-declared-files", detail: "the cause is outside the declared files" }], "run-example"),
    asked: (text: string) => {
      writeFileSync(join(root, SHARD), text);
      return redesignCandidates(buildRedesignSources(deps, { ledger: () => [] })).map((c) => c.id);
    },
  };
}

test("a record corrected by hand after its refusal is not asked about again", (t) => {
  const w = fixture(t);
  w.hold(record());
  assert.deepEqual(w.asked(record()), [ID], "control: the refused record is the Architect's");
  assert.deepEqual(w.asked(corrected), []);
});

test("a refusal whose hold still covers the record reaches the Architect", (t) => {
  const reworded = fixture(t);
  reworded.hold(record());
  assert.deepEqual(reworded.asked(record({ line: BY_HAND })), [ID], "an edited comment on an unchanged record releases nothing");

  const again = fixture(t);
  again.hold(corrected);
  assert.deepEqual(again.asked(corrected), [ID], "the corrected record was refused in its turn");

  const lineStands = fixture(t);
  lineStands.hold(record());
  assert.deepEqual(lineStands.asked(record({ files: ["src/example.ts", "src/cause.ts"] })), [ID], "the hold line was left standing");

  const unrecorded = fixture(t);
  assert.deepEqual(unrecorded.asked(corrected), [ID], "with no hold on record the comment is the only evidence");
});
